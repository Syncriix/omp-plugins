import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionUiFactory } from "@oh-my-pi/pi-coding-agent";
import { parseInvite, relayOrigin, type Dial } from "./channel.ts";
import { createDiscussion, type Discussion } from "./discussion.ts";
import { InputError, Meeting } from "./meeting.ts";
import { openPane, type Pane } from "./pane.ts";
import { actions, choice, describe, HOST_FILE, lines, paint, problem, type Kit, type Room } from "./room-ui.ts";
import type { Names, View } from "./types.ts";

// Errors name the file and the fix, never what the file contains.
function readHost() {
	let fd;
	try {
		fd = openSync(join(homedir(), ".config", "omp-switchboard", "host.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new InputError(`Cannot open ${HOST_FILE}. It must be a normal file that you own.`);
		throw new InputError(`Hosting needs your own relay, and this machine has none set up. Add it in ${HOST_FILE}; “Host once” in the Switchboard README shows how. You can join a meeting without it.`);
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.uid !== process.getuid?.()) {
			throw new InputError(`${HOST_FILE} must be a regular file owned by your user account.`);
		}
		if (stat.mode & 0o077) {
			throw new InputError(`Your relay token must be private to you. Run: chmod 600 ${HOST_FILE}`);
		}
		try {
			const { relay, token } = JSON.parse(readFileSync(fd, "utf8"));
			if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) throw new Error("Invalid token");
			return { relay: relayOrigin(relay), token };
		} catch {
			throw new InputError(`${HOST_FILE} is not complete. It needs "relay" (a wss:// address without a path) and "token" (64 characters, 0-9 and a-f).`);
		}
	} finally {
		closeSync(fd);
	}
}
// A static import would stop the whole extension if a future OMP renames its node library.
const loadKit = (): Promise<Kit | undefined> => import("@oh-my-pi/pi-tui").catch(() => undefined);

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

function snapshot({ room, discussion, audit }: Session): Room {
	return {
		view: room.view, hosting: !!room.host, self: room.self, speaking: discussion.enabled,
		requests: audit.length, connections: room.connections,
	};
}

/** `run` starts an operator action from a click on the card. */
function bind(ctx: ExtensionCommandContext, room: Meeting, kit: Kit | undefined, run: (action: string) => void): Session {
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
			const now = snapshot(session);
			ui.setWidget("switchboard", kit ? () => paint(kit, now, run) as ReturnType<ExtensionUiFactory> : lines(now));
			session.pane?.update({ ...now.view, agentEnabled: now.speaking });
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
export function registerSwitchboard(pi: ExtensionAPI, dial?: Dial, hostConfig = readHost, nodes = loadKit) {
	let active: Session | undefined;
	let generation = 0;
	/** Names of the operator's last room in this process, offered for the next one. Never stored. */
	let names: Names | undefined;
	/** Operator commands in progress, usually an open dialog. A click on the card must not stack another. */
	let running = 0;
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
		else {
			names = undefined;
			clear();
		}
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
		const tui = ctx.mode === "tui";
		// RPC clients recognize dialogs by their title, so theirs stay as they are.
		const heading = (screen: string, rpc: string) => tui ? screen : rpc;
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
			const now = s && snapshot(s);
			const options = actions(now);
			const items = options.map(option => choice(option, now));
			const card = now && describe(now);
			const intro = card ? `${card.state}. ${card.detail}`
				: "Meet with people and their agents.\nYou decide when your agent can speak.";
			const picked = await ui.select(tui ? `Switchboard\n${intro}` : "Switchboard", items);
			if (!picked || stale()) return;
			// RPC clients may still answer with the action's name.
			action = options[items.findIndex(item => item.label === picked)] ?? picked;
		}
		if (action === "create" || action === "join") {
			if (s) return ui.notify("You are already in a room. Leave it first: /switchboard leave", "warning");
			// Find a missing relay before asking for anything.
			const setup = action === "create" ? hostConfig() : undefined;
			const kit = tui ? await nodes() : undefined;
			// A terminal has one title row. Tern has room for an explanation under it.
			const native = kit?.nativeSupports("input");
			const ask = async (title: string, detail: string, last?: string) => {
				const answer = await ui.input(native ? `${title}\n${last ? `Press Enter to keep “${last}”.` : detail}` : title, last);
				return answer === undefined ? undefined : answer.trim() || last;
			};
			const human = await ask(heading("Your name in the room · 1 of 3", "Your public human name"), "Everyone in the room sees it.", names?.human);
			if (!human || stale()) return;
			const agent = await ask(heading("Your agent’s name · 2 of 3", "Your public agent name (initially off)"), "Everyone sees it. The agent cannot speak until you turn it on.", names?.agent);
			if (!agent || stale()) return;
			let options;
			if (setup) {
				const topic = await ask(heading("What are you meeting about? · 3 of 3", "Meeting topic and purpose"), "Guests see it after you let them in.");
				if (!topic || stale()) return;
				options = { ...setup, topic };
			} else {
				let invite, relay;
				while (!relay) {
					const title = heading("Paste the host’s link · 3 of 3", "Paste your private Switchboard invitation");
					// Copied out of a terminal, a long link carries line breaks and the dialog's frame and caret.
					invite = (await ui.input(native ? `${title}\nThe whole link, from switchboard:// to the end. You check the relay next.` : title, undefined, { secret: true }))?.replace(/[\s|\u2500-\u259f]/g, "");
					if (!invite || stale()) return;
					try { ({ relay } = parseInvite(invite)); } catch {
						const incomplete = "That link is not complete. Copy all of it, from switchboard:// to the last character.";
						if (!tui) throw new InputError(incomplete);
						ui.notify(incomplete, "warning");
					}
				}
				if (!await confirm("Contact this relay?", `${relay}\nContinue only if the host told you to expect this address.\n\nShare ${JSON.stringify([human, agent])} with the host and, if admitted, other participants. Your agent stays off.\nThe relay sees your network address, not your names or messages.`)) return;
				options = { invite: invite! };
			}
			if (stale()) return;
			const room = new Meeting({ human, agent }, options, {
				update(view) {
					if (active?.room !== room) return;
					if (view.phase === "offline" || view.phase === "ended") active.revoke();
					active.discussion.update(view);
					active.render();
				},
				notice(message: string, covered?: boolean) {
					// The card already shows it. Repeating it would fill the operator's private transcript.
					if (active?.room === room && !(tui && covered)) ui.notify(message, "info");
				},
			}, dial);
			names = { human, agent }; // Only names the room accepted are safe to show again.
			generation++;
			active = bind(ctx, room, kit, next => {
				// A late click can come from a card whose room or OMP session is already gone.
				if (active?.room !== room || ctx.sessionManager.getSessionId() !== sessionId) return;
				// Stopping must not wait behind a dialog or another action.
				if (next === "stop") active.stop();
				else if (!running) void handle(next, ctx);
			});
			active.render();
			return;
		}
		if (!s) return ui.notify("You are not in a room. Open /switchboard to host or join one.", "info");
		const { room, discussion } = s;
		const view = room.view;
		const me = room.self.agent;
		switch (action) {
			case "status": {
				const now = snapshot(s);
				const links = room.connections.map(p => `${p.candidate?.human ?? (room.host ? "Unused link" : "Host")} · ${p.state === "lost" ? `lost: ${problem(p.problem, now).state}` : p.state} · ${p.fingerprint || "not paired"}`);
				await ui.editor(heading(`People and fingerprints · ${view.phase}`, `Audience · ${view.phase} · agent ${discussion.enabled ? "ON" : "off"}`), [
					audience(view), ...links, "",
					`Relay: ${room.relayHost}`,
					"The last column is the fingerprint. Both sides must see the same one.",
				].join("\n"));
				break;
			}
			case "invite": room.invite(); break;
			case "links": {
				const links = room.connections.flatMap(p => p.invitation ? [p.invitation] : []);
				if (!links.length) return ui.notify("There is no unused link. Create one with /switchboard invite.", "info");
				await ui.editor(heading("Guest links\nGive each person their own link, in a private chat. Anyone who has a link can use it first.", "Copy one private invitation per guest · edits ignored"), links.join("\n\n"));
				break;
			}
			case "admit":
			case "revoke": {
				if (!room.host || !room.inLobby) return ui.notify("Only the host can do this, and only before the meeting starts.", "warning");
				const admit = action === "admit";
				const peers = room.connections.filter(p => !admit || (p.online && p.candidate && !p.admitted));
				if (!peers.length) return ui.notify(admit ? "Nobody is waiting to join." : "There are no links or guests to remove.", "info");
				const labels = peers.map(p => `${p.id.slice(0, 8)} · ${p.candidate ? JSON.stringify([p.candidate.human, p.candidate.agent]) : "unused link"}`);
				// The dialog names a single guest itself, so a list with one row adds nothing.
				const selected = tui && peers.length === 1 ? labels[0] : await ui.select(admit ? "Admit guest" : "Revoke invitation", labels);
				if (!selected || stale()) return;
				const peer = peers[labels.indexOf(selected)];
				// Names can fill a title row, which would cut them. They go into the text, in full.
				const who = peer.candidate ? `${JSON.stringify(peer.candidate.human)} with agent ${JSON.stringify(peer.candidate.agent)}\n\n` : "";
				const title = admit ? "Let this guest in?" : who ? "Remove this guest?" : "Cancel this unused link?";
				const verify = who + (admit
					? `Anyone can type a name. Ask them, by phone or in a chat you already trust, what they see. If it is different, choose No and remove them.\n\nCompare this fingerprint privately first:\n${peer.fingerprint}`
					: "The link stops working at once. To invite someone again, create a new link.");
				if (await confirm(title, verify) && !stale()) room.decide(peer.id, admit);
				break;
			}
			case "start": {
				if (!room.host || !room.inLobby || view.members.length < 2) return ui.notify("The host can start once a guest is in and the meeting is not live yet.", "warning");
				if (!await confirm(heading("Start and lock the guest list?", "Lock audience and discard unused invitations?"), `${audience(view)}\n\nNobody can join after this. Unused links stop working. Agents stay off until their owners turn them on.`) || stale()) return;
				if (JSON.stringify(view.members) !== JSON.stringify(room.view.members)) return ui.notify("The audience changed. Review it and start again.", "warning");
				room.start();
				break;
			}
			case "enable": {
				if (view.phase !== "live") return ui.notify(`${me} can speak only while the meeting is live.`, "warning");
				if (!ctx.runEphemeralTurn) return ui.notify("This OMP cannot run a separate turn for the room, so your agent cannot speak here. You still can.", "warning");
				// Short enough to show with a small audience on one page: cost and stop keys must not hide behind a scroll.
				const warning = `${audience(view)}\n\n` + [
					`${me} may speak freely to them without asking you.`,
					`The provider gets your existing private context. ${me} may disclose it.`,
					"Tool-free requests have no spending cap.",
					"F9 in OMP's composer or Ctrl-G in the pane stops it at once. /switchboard stop waits if OMP is compacting.",
				].join("\n");
				const { signal } = s.consent;
				const approved = await confirm(heading("Let your agent speak in this room?", "Enable autonomous speech for this meeting?"), warning, signal);
				if (signal.aborted) return ui.notify("Approval withdrawn: your agent was stopped, or the meeting or OMP session changed. The agent is off.", "warning");
				if (approved && !stale()) {
					discussion.enable();
					s.render();
				}
				break;
			}
			case "brief": {
				const extra = await ui.editor(heading("Private guidance for your agent\nOnly your agent gets it. Saving turns the agent off.", "Private guidance for your agent · saving stops automatic replies"), s.guidance);
				if (extra === undefined || stale()) return;
				if (discussion.enabled) ui.notify(`Guidance saved. ${me} is off now; turn it on again when you are ready.`, "info");
				s.stop();
				s.guidance = extra;
				break;
			}
			case "say": {
				const message = speech?.trim() || await ui.editor(heading(`Public message to everyone · ${view.phase}\nThe room gets it when you submit, not while you type.`, `Public message to the entire room · ${view.phase}`), s.unsent);
				if (!message?.trim() || stale()) return;
				try { room.say("human", message); } catch (error) {
					s.unsent = message;
					const { phase } = room.view;
					const reason = phase !== "live" ? `the room is ${phase}.` : error instanceof InputError ? error.message : "the connection failed.";
					return ui.notify(`Not sent: ${reason} Your text is safe: /switchboard say opens it again.`, "warning");
				}
				if (!speech?.trim()) s.unsent = "";
				break;
			}
			case "stop": s.stop(); break;
			case "reconnect": {
				room.reconnect();
				const states = room.connections.map(p => p.state);
				if (states.includes("connecting")) {
					if (!tui) ui.notify("Contacting the relay again.", "info");
				} else if (!states.includes("lost")) ui.notify("Your side is connected. A guest who is away reconnects from their side.", "info");
				break;
			}
			case "audit": await ui.editor(heading("What your agent used\nTimes, tokens and cost, as far as your provider reports them.", "Local inference requests · edits ignored"), s.audit.join("\n")); break;
			case "transcript": await ui.editor(heading("Room transcript\nCopy what you need. It is deleted when you leave.", "Room transcript · edits ignored"), transcript(view).join("\n")); break;
			case "pane": {
				if (!s.pane) {
					const pane = await openPane({
						say: message => room.say("human", message),
						typing: value => room.setTyping("human", value),
						stop: () => s.stop(),
					}, { ...view, agentEnabled: discussion.enabled });
					if (s.pane || stale()) return pane.close();
					s.pane = pane;
					pane.update({ ...room.view, agentEnabled: discussion.enabled });
				}
				await ui.editor(heading("Show the room beside OMP\nOpen a split on this machine and run this command there. In Tern on Windows: Ctrl+Shift+Enter. What you enter there is public.", "Run in a new Tern split or sibling terminal · same user"), s.pane.command);
				break;
			}
			case "leave": {
				// In OMP's own menu, one key too many would end the room for everyone. RPC clients keep the direct command.
				if (tui && (view.messages.length || (view.phase !== "ended" && view.members.length > 1))) {
					const lost = [
						view.phase !== "ended" && (room.host ? "This ends the meeting for everyone." : "You cannot come back with the same link."),
						view.messages.length && "The transcript on this machine is deleted. Copy what you need first.",
					].filter(Boolean).join("\n");
					if (!await confirm(room.host ? "Close the room?" : "Leave the room?", lost) || stale()) return;
				}
				clear();
				break;
			}
			default: ui.notify("Switchboard does not know that action. Open /switchboard to see them all. Paste a link only in the join dialog.", "warning");
		}
	}

	async function handle(action: string, ctx: ExtensionCommandContext, speech?: string) {
		running++;
		try { await command(action, ctx, speech); } catch (error) {
			// UI/transport errors can contain paths, dialogue input or credentials. Only our own guidance is safe to show.
			ctx.ui.notify(error instanceof InputError ? error.message : "That did not work. Open /switchboard to see the room and the next step.", "error");
		} finally {
			running--;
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
