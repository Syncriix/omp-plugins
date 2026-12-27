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

// Everyone in the locked audience, connected or not: a disconnected guest still
// receives what it missed when it returns.
function audience(view: View) {
	return [JSON.stringify(view.topic), ...view.members.map(m =>
		`${JSON.stringify(m.human)} with ${JSON.stringify(m.agent)}${view.offline?.includes(m.id) ? " · disconnected" : ""}`)].join("\n");
}
function transcript(view: View) {
	const names = new Map(view.members.map(m => [m.id, m]));
	return view.messages.map(m => `#${m.seq} ${names.get(m.author)![m.kind]} (${m.kind}): ${JSON.stringify(m.text)}`);
}

type Session = {
	/** OMP session that owns the room and the agent's permission. */
	sessionId: string;
	room: Meeting;
	discussion: Discussion;
	pane?: Pane;
	guidance: string;
	audit: string[];
	/** The operator's last message that did not go out. Offered again, never sent on its own. */
	unsent: string;
	/** Aborted when the agent loses permission, so an approval still on screen cannot restore it. */
	consent: AbortController;
	revoke(): void;
	render(): void;
	stop(): void;
	dispose(): void;
};

function bind(ctx: ExtensionCommandContext, room: Meeting): Session {
	const ui = ctx.ui;
	const sessionId = ctx.sessionManager.getSessionId();
	const session: Session = {
		sessionId, room, guidance: "", audit: [], unsent: "", consent: new AbortController(),
		discussion: createDiscussion({
			get extra() { return session.guidance; },
			audit(through) {
				session.audit.push(`${new Date().toISOString()} · request through #${through}`);
				session.render();
			},
			run(options) {
				if (ctx.sessionManager.getSessionId() !== sessionId || !ctx.runEphemeralTurn) throw new Error("Session unavailable");
				// OMP otherwise journals side replies, including cancelled drafts, in
				// the private session's model_usage entries. Keep only local figures.
				const index = session.audit.length - 1;
				return ctx.runEphemeralTurn({
					...options,
					onUsage({ usage }) {
						const tokens = usage.tokensMissing ? "unknown tokens" : `${usage.totalTokens} tokens`;
						const cost = usage.cost.total > 0 ? ` · est. $${usage.cost.total.toFixed(5)}` : "";
						session.audit[index] += ` · ${tokens}${cost}`;
					},
				});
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
			const away = view.members.filter(m => view.offline?.includes(m.id));
			if (away.length) lines.push(`Disconnected: ${away.map(m => `${m.human} + ${m.agent}`).join(", ")}`);
			if (last) lines.push(`#${last.seq} ${view.members.find(m => m.id === last.author)![last.kind]}: ${JSON.stringify(last.text).slice(0, 160)}`);
			if (view.typing.length) lines.push(`Typing: ${view.typing.join(", ")}`);
			ui.setWidget("switchboard", lines);
			session.pane?.update(view);
		},
		revoke() {
			session.consent.abort();
			session.consent = new AbortController();
			session.discussion.stop();
		},
		stop() {
			session.revoke();
			session.render();
		},
		dispose() {
			session.revoke();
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
	// Rewind, edit, retry, context reset and reload keep OMP's session ID. The room and what the
	// operator typed stay, but the agent's private context changed, so it needs new approval.
	function transition(_event: unknown, ctx: ExtensionContext) {
		if (ctx.agent.kind !== "main") return;
		if (active?.sessionId === ctx.sessionManager.getSessionId()) active.stop();
		else clear();
	}
	pi.on("session_switch", transition);
	pi.on("session_branch", transition);
	pi.on("session_tree", transition);
	pi.on("session_clear", transition);
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.agent.kind === "main") clear();
	});

	async function command(action: string, ctx: ExtensionCommandContext, speech?: string) {
		if (!ctx.hasUI || ctx.agent.kind !== "main") return;
		const { ui } = ctx;
		const sessionId = ctx.sessionManager.getSessionId();
		const ticket = generation;
		// Only another meeting or OMP session makes the operator's own action stale.
		// Stopping the agent or losing the relay must not discard what they typed or chose.
		const stale = () => {
			if (ticket === generation && sessionId === ctx.sessionManager.getSessionId()) return false;
			ui.notify("The meeting or OMP session changed. Nothing was sent or changed.", "warning");
			return true;
		};
		// OMP opens a confirmation on "Yes", and long details can scroll. A repeated Enter must not approve it.
		const confirm = (title: string, message: string, signal?: AbortSignal) => ui.confirm(title, message, { initialIndex: 1, signal });
		const s = active;
		if (!action) {
			const options = !s ? ["create", "join"] : [
				"status", "pane", "say", "transcript", "enable", "stop", "brief", "audit", "reconnect",
				...(s.room.host ? ["invite", "links", "admit", "revoke", "start"] : []), "leave",
			];
			action = await ui.select("Switchboard", options) ?? "";
			if (!action || stale()) return;
		}
		if (action === "create" || action === "join") {
			if (s) return ui.notify("Leave the current meeting first.", "warning");
			const human = (await ui.input("Your public human name"))?.trim();
			if (!human || stale()) return;
			const agent = (await ui.input("Your public agent name (initially off)"))?.trim();
			if (!agent || stale()) return;
			let options;
			if (action === "create") {
				const topic = (await ui.input("Meeting topic and purpose"))?.trim();
				if (!topic || stale()) return;
				try { options = { ...hostConfig(), topic }; } catch {
					return ui.notify("Check ~/.config/omp-switchboard/host.json, its owner and mode 0600.", "error");
				}
			} else {
				// Copied out of a terminal, a long link carries line breaks and the dialog's frame and caret.
				const invite = (await ui.input("Paste your private Switchboard invitation", undefined, { secret: true }))?.replace(/[\s|\u2500-\u259f]/g, "");
				if (!invite || stale()) return;
				const { relay } = parseInvite(invite);
				if (!await confirm("Contact this relay?", `${relay}\nShare ${JSON.stringify([human, agent])} with the host and, if admitted, other participants. Your agent stays off.`)) return;
				options = { invite };
			}
			if (stale()) return;
			const room = new Meeting({ human, agent }, options, {
				update(view) {
					if (active?.room !== room) return;
					if (view.phase === "offline" || view.phase === "ended") active.revoke();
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
				const links = room.connections.map(p => `${p.candidate?.human ?? "Peer"} · ${p.state === "lost" ? "lost here, use /switchboard reconnect" : p.state} · ${p.fingerprint || "not paired"}`);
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
				if (!selected || stale()) return;
				const peer = peers[labels.indexOf(selected)];
				const verify = admit ? `Compare this fingerprint privately first:\n${peer.fingerprint}` : "Invalidate this link and remove its guest?";
				if (await confirm(selected, verify) && !stale()) room.decide(peer.id, admit);
				break;
			}
			case "start": {
				if (!room.host || !room.inLobby || view.members.length < 2) return ui.notify("Admit a guest to your lobby first.", "warning");
				if (!await confirm("Lock audience and discard unused invitations?", audience(view)) || stale()) return;
				if (JSON.stringify(view.members) !== JSON.stringify(room.view.members)) return ui.notify("The audience changed. Review it and start again.", "warning");
				room.start();
				break;
			}
			case "enable": {
				if (view.phase !== "live" || !ctx.runEphemeralTurn) return ui.notify("Requires a live meeting and OMP side turns.", "warning");
				const warning = `${audience(view)}\n\nAllow ${room.self.agent} to speak freely to this audience? The provider gets your existing private context. The agent may disclose it. Tool-free requests have no spending cap. F9 in OMP's composer or Ctrl-G in the pane revokes permission at once. /switchboard stop also does, but waits if OMP is compacting.`;
				const { signal } = s.consent;
				const approved = await confirm("Enable autonomous speech for this meeting?", warning, signal);
				if (signal.aborted) return ui.notify("Approval withdrawn: your agent was stopped, or the meeting or OMP session changed. The agent is off.", "warning");
				if (approved && !stale()) {
					discussion.enable();
					s.render();
				}
				break;
			}
			case "brief": {
				const extra = await ui.editor("Private guidance for your agent · saving stops automatic replies", s.guidance);
				if (extra === undefined || stale()) return;
				s.stop();
				s.guidance = extra;
				break;
			}
			case "say": {
				const message = speech?.trim() || await ui.editor(`Public message to the entire room · ${view.phase}`, s.unsent);
				if (!message?.trim() || stale()) return;
				try { room.say("human", message); } catch {
					s.unsent = message;
					const { phase } = room.view;
					return ui.notify(`Not sent: ${phase === "live" ? "use printable text, up to 12,000 characters" : `the room is ${phase}`}. /switchboard say reopens your text.`, "warning");
				}
				if (!speech?.trim()) s.unsent = "";
				break;
			}
			case "stop": s.stop(); break;
			case "reconnect": {
				room.reconnect();
				const states = room.connections.map(p => p.state);
				if (states.includes("connecting")) ui.notify("Reconnecting. Check /switchboard status.", "info");
				else if (!states.includes("lost")) ui.notify("This side is connected. A disconnected guest must use /switchboard reconnect.", "info");
				break;
			}
			case "audit": await ui.editor("Local inference requests · edits ignored", s.audit.join("\n")); break;
			case "transcript": await ui.editor("Room transcript · edits ignored", transcript(view).join("\n")); break;
			case "pane": {
				if (!s.pane) {
					const pane = await openPane({
						say: message => room.say("human", message),
						typing: value => room.setTyping("human", value),
						stop: () => s.stop(),
					}, view);
					if (s.pane || stale()) return pane.close();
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
	// OMP queues a typed command until compaction ends. A shortcut runs at once.
	pi.registerShortcut("f9", {
		description: "Stop your Switchboard agent immediately",
		handler: () => active?.stop(),
	});
}

export default function switchboard(pi: ExtensionAPI) {
	registerSwitchboard(pi);
}
