import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { parseInvite, relayOrigin, type Dial } from "./channel.ts";
import { createDiscussion, type Discussion } from "./discussion.ts";
import { Meeting } from "./meeting.ts";
import { openPane, type Pane } from "./pane.ts";
import type { View } from "./types.ts";

function readHost() {
	const file = join(homedir(), ".config", "omp-switchboard", "host.json");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Private file required");
		const { relay, token } = JSON.parse(readFileSync(fd, "utf8"));
		if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) throw new Error("Invalid token");
		return { relay: relayOrigin(relay), token };
	} finally {
		closeSync(fd);
	}
}

function audience(view: View) {
	return [JSON.stringify(view.topic), ...view.members.map(m => `${JSON.stringify(m.human)} with ${JSON.stringify(m.agent)}`)].join("\n");
}
function transcript(view: View) {
	const names = new Map(view.members.map(m => [m.id, m]));
	return view.messages.map(m => `#${m.seq} ${names.get(m.author)![m.kind]} (${m.kind}): ${JSON.stringify(m.text)}`);
}

type Session = {
	room: Meeting;
	discussion: Discussion;
	pane?: Pane;
	guidance: string;
	audit: string[];
	render(): void;
	stop(): void;
	dispose(): void;
};

function bind(ctx: ExtensionCommandContext, room: Meeting): Session {
	const ui = ctx.ui;
	const sessionId = ctx.sessionManager.getSessionId();
	const session: Session = {
		room, guidance: "", audit: [],
		discussion: createDiscussion({
			get extra() { return session.guidance; },
			audit(through) {
				session.audit.push(`${new Date().toISOString()} · request through #${through}`);
				session.render();
			},
			run(options) {
				if (ctx.sessionManager.getSessionId() !== sessionId || !ctx.runEphemeralTurn) throw new Error("Session unavailable");
				return ctx.runEphemeralTurn(options);
			},
			publish(message) {
				if (ctx.sessionManager.getSessionId() !== sessionId) throw new Error("Session changed");
				room.say("agent", message);
			},
			typing: active => room.setTyping("agent", active),
			error(message) {
				ui.notify(message, "warning");
				session.render();
			},
		}),
		render() {
			const view = room.view;
			const last = view.messages.at(-1);
			const lines = [`Switchboard · ${view.phase} · ${room.self.agent} ${session.discussion.enabled ? "ON" : "off"} · ${session.audit.length} requests · /switchboard`];
			if (last) lines.push(`#${last.seq} ${view.members.find(m => m.id === last.author)![last.kind]}: ${JSON.stringify(last.text).slice(0, 160)}`);
			if (view.typing.length) lines.push(`Typing: ${view.typing.join(", ")}`);
			ui.setWidget("switchboard", lines);
			session.pane?.update(view);
		},
		stop() {
			session.discussion.stop();
			session.render();
		},
		dispose() {
			session.discussion.stop();
			room.close();
			session.pane?.close();
			ui.setWidget("switchboard", undefined);
		},
	};
	session.discussion.update(room.view);
	return session;
}

/** Operator-only entry points. No model tools, chat input hooks or transcript writes. */
export function registerSwitchboard(pi: ExtensionAPI, dial?: Dial, hostConfig = readHost) {
	let active: Session | undefined;
	let generation = 0;
	function clear() {
		generation++;
		const old = active;
		active = undefined;
		old?.dispose();
	}
	function teardown(_event: unknown, ctx: ExtensionContext) {
		if (ctx.agent.kind === "main") clear();
	}
	pi.on("session_switch", teardown);
	pi.on("session_branch", teardown);
	pi.on("session_tree", teardown);
	pi.on("session_clear", teardown);
	pi.on("session_shutdown", teardown);

	async function command(action: string, ctx: ExtensionCommandContext, speech?: string) {
		if (!ctx.hasUI || ctx.agent.kind !== "main") return;
		const { ui } = ctx;
		const sessionId = ctx.sessionManager.getSessionId();
		const ticket = generation;
		const current = () => ticket === generation && sessionId === ctx.sessionManager.getSessionId();
		const s = active;
		if (!action) {
			const options = !s ? ["create", "join"] : [
				"status", "pane", "say", "transcript", "enable", "stop", "brief", "audit", "reconnect",
				...(s.room.host ? ["invite", "links", "admit", "revoke", "start"] : []), "leave",
			];
			action = await ui.select("Switchboard", options) ?? "";
			if (!action || !current()) return;
		}
		if (action === "create" || action === "join") {
			if (s) return ui.notify("Leave the current meeting first.", "warning");
			const human = (await ui.input("Your public human name"))?.trim();
			if (!human || !current()) return;
			const agent = (await ui.input("Your public agent name (initially off)"))?.trim();
			if (!agent || !current()) return;
			let options;
			if (action === "create") {
				const topic = (await ui.input("Meeting topic and purpose"))?.trim();
				if (!topic || !current()) return;
				try { options = { ...hostConfig(), topic }; } catch {
					return ui.notify("Check ~/.config/omp-switchboard/host.json, its owner and mode 0600.", "error");
				}
			} else {
				const invite = (await ui.input("Paste your private Switchboard invitation", undefined, { secret: true }))?.trim();
				if (!invite || !current()) return;
				const { relay } = parseInvite(invite);
				if (!await ui.confirm("Contact this relay?", `${relay}\nShare ${JSON.stringify([human, agent])} with the host and, if admitted, other participants. Your agent stays off.`)) return;
				options = { invite };
			}
			if (!current()) return;
			const room = new Meeting({ human, agent }, options, {
				update(view) {
					if (active?.room !== room) return;
					if (view.phase === "offline" || view.phase === "ended") generation++;
					active.discussion.update(view);
					active.render();
				},
				notice(message) { if (active?.room === room) ui.notify(message, "info"); },
			}, dial);
			generation++;
			active = bind(ctx, room);
			active.render();
			if (room.host) ui.notify("Lobby created. Use /switchboard invite for each guest.", "info");
			return;
		}
		if (!s) return ui.notify("Use /switchboard create or /switchboard join first.", "info");
		const { room, discussion } = s;
		const view = room.view;
		switch (action) {
			case "status": {
				const links = room.connections.map(p => `${p.candidate?.human ?? "Peer"} · ${p.online ? "connected" : "waiting"} · ${p.fingerprint || "not paired"}`);
				await ui.editor(`Audience · ${view.phase} · agent ${discussion.enabled ? "ON" : "off"}`, [audience(view), ...links].join("\n"));
				break;
			}
			case "invite": room.invite(); break;
			case "links": {
				const links = room.connections.flatMap(p => p.invitation ? [p.invitation] : []);
				if (!links.length) return ui.notify("No unused links ready.", "info");
				await ui.editor("Copy one private invitation per guest · edits ignored", links.join("\n\n"));
				break;
			}
			case "admit":
			case "revoke": {
				if (!room.host || !room.inLobby) return ui.notify("Host lobby only.", "warning");
				const admit = action === "admit";
				const peers = room.connections.filter(p => !admit || (p.online && p.candidate && !p.admitted));
				if (!peers.length) return ui.notify("No matching invitations.", "info");
				const labels = peers.map(p => `${p.id.slice(0, 8)} · ${p.candidate ? JSON.stringify([p.candidate.human, p.candidate.agent]) : "unused"}`);
				const selected = await ui.select(admit ? "Admit guest" : "Revoke invitation", labels);
				if (!selected || !current()) return;
				const peer = peers[labels.indexOf(selected)];
				const verify = admit ? `Compare this fingerprint privately first:\n${peer.fingerprint}` : "Invalidate this link and remove its guest?";
				if (await ui.confirm(selected, verify) && current()) room.decide(peer.id, admit);
				break;
			}
			case "start": {
				if (!room.host || !room.inLobby || view.members.length < 2) return ui.notify("Admit a guest to your lobby first.", "warning");
				if (await ui.confirm("Lock audience and discard unused invitations?", audience(view)) && current() && view.members === room.view.members) room.start();
				break;
			}
			case "enable": {
				if (view.phase !== "live" || !ctx.runEphemeralTurn) return ui.notify("Requires a live meeting and OMP side turns.", "warning");
				const warning = `${audience(view)}\n\nAllow ${room.self.agent} to speak freely to this audience? The provider gets your existing private context. The agent may disclose it. Tool-free requests have no spending cap. /switchboard stop revokes permission.`;
				if (await ui.confirm("Enable autonomous speech for this meeting?", warning) && current()) {
					discussion.enable();
					s.render();
				}
				break;
			}
			case "brief": {
				const extra = await ui.editor("Private guidance for your agent · saving stops automatic replies", s.guidance);
				if (extra !== undefined && current()) {
					s.stop();
					s.guidance = extra;
				}
				break;
			}
			case "say": {
				const message = speech || await ui.editor("Public message to the entire room");
				if (message?.trim() && current()) room.say("human", message);
				break;
			}
			case "stop": generation++; s.stop(); break;
			case "reconnect": room.reconnect(); break;
			case "audit": await ui.editor("Local inference requests · edits ignored", s.audit.join("\n")); break;
			case "transcript": await ui.editor("Room transcript · edits ignored", transcript(view).join("\n")); break;
			case "pane": {
				if (!s.pane) {
					const pane = await openPane({
						say: message => room.say("human", message),
						typing: value => room.setTyping("human", value),
						stop() { generation++; s.stop(); },
					}, view);
					if (!current() || s.pane) return pane.close();
					s.pane = pane;
					pane.update(room.view);
				}
				await ui.editor("Run in a new Tern split or sibling terminal · same user", s.pane.command);
				break;
			}
			case "leave": clear(); break;
			default: ui.notify("Use /switchboard for actions. Paste invitations only in the join dialog.", "warning");
		}
	}

	async function handle(action: string, ctx: ExtensionCommandContext, speech?: string) {
		try { await command(action, ctx, speech); } catch {
			// UI/transport errors can contain paths, dialogue input or credentials.
			ctx.ui.notify("Switchboard could not complete that action. Check the input, audience and /switchboard status.", "error");
		}
	}
	pi.registerCommand("switchboard", {
		description: "Open or manage an encrypted meeting (agents off until explicitly enabled)",
		handler: (args, ctx) => handle(args.trim(), ctx),
	});
	pi.registerCommand("room", {
		description: "Publish a complete human message to your live Switchboard room",
		handler: (args, ctx) => handle("say", ctx, args),
	});
}

export default function switchboard(pi: ExtensionAPI) {
	registerSwitchboard(pi);
}
