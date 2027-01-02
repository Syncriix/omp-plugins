import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionUiFactory } from "@oh-my-pi/pi-coding-agent";
import { compactInvite, parseInvite, relayOrigin, type Dial } from "./channel.ts";
import { copyInvite } from "./copy.ts";
import { howItWorks, meetingChat, setupSeats, type Chat } from "./chat.ts";
import { Collaboration, registerCollaboration, type Participation, type ToolPolicy } from "./collaboration.ts";
import { chooseTools, editProfile, introduction, readProfile, seatDefaults, toolLabels, type SavedPair } from "./profile.ts";
import { registerTranscript } from "./inline.ts";
import { createDiscussion, type Discussion } from "./discussion.ts";
import { InputError, Meeting } from "./meeting.ts";
import { openPane, type Pane } from "./pane.ts";
import { actions, choice, describe, HOST_FILE, lines, paint, problem, type Kit, type Room } from "./room-ui.ts";
import type { Names, View } from "./types.ts";

// Errors name the file and the fix, never what the file contains.
// Every OMP profile hosts through this one relay. Who you are in a room is saved per profile, in profile.ts.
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
	chat?: Chat;
	menuOpen: boolean;
	copyNext: boolean;
	pane?: Pane;
	guidance: string;
	introduction: string;
	participation: Participation;
	tools: ToolPolicy;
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

function hostNeedsReconnect(room: Meeting) {
	if (!room.host) return false;
	const routes = room.connections.filter(peer => peer.admitted);
	return routes.some(peer => peer.state === "lost") && !routes.some(peer => peer.online);
}

/** `run` starts an operator action from a click on the card. */
function bind(pi: ExtensionAPI, ctx: ExtensionCommandContext, room: Meeting, kit: Kit | undefined, run: (action: string) => void,
	local?: { introduction: string; participation: Participation; tools?: ToolPolicy }): Session {
	const ui = ctx.ui;
	const sessionId = ctx.sessionManager.getSessionId();
	let unlisten: (() => void) | undefined;
	const session: Session = {
		sessionId, room, guidance: "", audit: [], unsent: "", consent: new AbortController(), menuOpen: false, copyNext: false,
		introduction: local?.introduction ?? "", participation: local?.participation ?? "natural",
		tools: local?.tools ?? "ask",
		discussion: local ? new Collaboration({
			get introduction() { return session.introduction; },
			get guidance() { return session.guidance; },
			get participation() { return session.participation; },
			get tools() { return session.tools; },
			available: () => ctx.isIdle() && ctx.sessionManager.getSessionId() === sessionId,
			changed() {
				if (!session.chat?.active && session.discussion.unread) {
					ui.notify(`Private message from ${room.self.agent}. Open /meet to read.`, "info");
				}
				session.render();
			},
			publish(text) {
				if (ctx.sessionManager.getSessionId() !== sessionId) throw new Error("Session changed");
				room.say("agent", text);
			},
			wake(kind, marker) {
				session.audit.push(`${new Date().toISOString()} · ${kind} through #${room.view.messages.length} · main OMP turn`);
				// This local, operator-approved control message gets OMP's normal system prompt
				// preparation. Remote text is only in the request-scoped conversation data.
				pi.sendMessage({ customType: "switchboard-wake", content: marker, display: true, attribution: "user" }, { triggerTurn: true, deliverAs: "followUp" });
			},
		}) : createDiscussion({
			get extra() { return session.guidance; },
			changed() { session.render(); },
			audit(through, kind) {
				session.audit.push(`${new Date().toISOString()} · ${kind ?? "room"} request through #${through}`);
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
			if (session.chat?.active) {
				session.chat.update(session.menuOpen);
			} else {
				ui.setWidget("switchboard", kit ? () => paint(kit, now, run) as ReturnType<ExtensionUiFactory> : lines(now));
			}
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
			unlisten?.();
			session.revoke();
			session.discussion.dispose();
			session.chat?.close();
			room.close();
			session.pane?.close();
			ui.setWidget("switchboard", undefined);
		},
	};
	if (ctx.mode === "tui") session.chat = meetingChat(pi, ctx, room, session.discussion);
	if (local) {
		// Unlike a registered shortcut, raw terminal input also reaches us over a menu.
		unlisten = ui.onTerminalInput(data => {
			if (!/^\x1b\[(?:20(?:;(?:1|65|129|193))?~|57372(?:;1)?u)$/.test(data)) return;
			session.stop();
			ui.notify(`${room.self.agent} paused.`, "info");
			return { consume: true };
		});
	}
	session.discussion.update(room.view);
	return session;
}

/** The operator must explicitly enter inline mode before ordinary text can go to a room. */
export function registerSwitchboard(pi: ExtensionAPI, dial?: Dial, hostConfig = readHost, nodes = loadKit, copy = copyInvite) {
	registerTranscript(pi);
	let setupAbort: AbortController | undefined;
	let active: Session | undefined;
	const native = registerCollaboration(pi, ctx => {
		if (!active || ctx.agent.kind !== "main" || active.sessionId !== ctx.sessionManager.getSessionId()) return;
		if (active.discussion instanceof Collaboration) return active.discussion;
	});
	let generation = 0;
	/** Fallback for the original non-native and RPC setup. */
	let names: Names | undefined;
	/** Operator commands in progress, usually an open dialog. A click on the card must not stack another. */
	let running = 0;
	function clear() {
		setupAbort?.abort();
		generation++;
		const old = active;
		active = undefined;
		old?.dispose();
	}
	// Rewind, edit, retry, context reset and reload keep OMP's session ID. The room and what the
	// operator typed stay, but the agent's private context changed, so it needs new approval.
	function transition(_event: unknown, ctx: ExtensionContext) {
		if (ctx.agent.kind !== "main") return;
		if (active?.sessionId === ctx.sessionManager.getSessionId()) {
			// A rewind or retry can restore and auto-submit an old private prompt.
			// The meeting stays connected, but only /meet may take the composer again.
			active.chat?.back();
			active.stop();
		} else {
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
	pi.on("input", (event, ctx) => active?.chat?.input(event, ctx));

	async function copyLink(s: Session, ctx: ExtensionContext, link: string) {
		const compact = compactInvite(link);
		const copied = await copy(compact);
		if (s !== active || !s.room.connections.some(p => p.invitation === link)) return;
		if (copied) ctx.ui.notify("Invite copied. Send it privately to one guest.", "info");
		else await ctx.ui.editor("Copy the whole invite privately", compact);
	}

	async function enter(s: Session, ctx: ExtensionCommandContext) {
		const { signal } = s.consent;
		const { room } = s;
		const others = room.view.members.filter(m => m.id !== room.self.id);
		const label = `Join with ${room.self.agent}`;
		const title = s.discussion.native ? audience(room.view).replaceAll("\n", " · ")
			: others.length === 1 ? `${others[0].human} & ${others[0].agent}` : `${others.length} guests and their agents`;
		while (s === active && !signal.aborted && room.view.phase === "live") {
			const selection = await ctx.ui.select(title, [
				{ label, description: s.discussion.native ? `${toolLabels[s.tools]} · can share context · no spending cap · F9 pauses`
					: "Uses your session and model. No spending cap. F9 pauses." },
				{ label: "Just me", description: s.discussion.native ? "Enter sends to everyone. Your agent can read but won’t speak." : "Enter sends to everyone. Your agent stays quiet." },
				"Who is here", "How it works",
			], { initialIndex: 1, signal });
			if (!selection || active !== s || signal.aborted || room.view.phase !== "live") return;
			if (selection === "How it works") { await howItWorks(ctx); continue; }
			if (selection === "Who is here") { await ctx.ui.editor("Everyone in this meeting", audience(room.view)); continue; }
			if (selection !== label && selection !== "Just me") return;
			if (selection === label && hostNeedsReconnect(room)) throw new InputError("Reconnect your relay first: /switchboard reconnect");
			if (selection === label && !s.discussion.native && !ctx.runEphemeralTurn) throw new InputError("This provider needs a tool-free side turn. Choose Just me.");
			s.chat!.enter();
			if (!s.chat!.active) return;
			ctx.ui.setWidget("switchboard", undefined);
			if (selection === label && s.discussion instanceof Collaboration) s.discussion.join();
			else if (selection === label) s.discussion.enable();
			else s.revoke();
			s.render();
			return;
		}
	}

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
		const direct = native && tui && (action === "host" || action === "join");
		const quick = tui && (action === "meet" || direct);
		let pair: SavedPair | undefined;
		if (direct) {
			action = action === "host" ? "create" : "join";
			pair = seatDefaults(action === "create").read();
		}
		const finalGuest = (quick || action === "admit") && native && s?.room.inLobby && s.room.host && s.room.connections.length === 1
			&& s.room.connections.some(p => p.candidate && p.online && !p.admitted);
		if (direct && s) return ui.notify("Leave this meeting before starting another.", "warning");
		if (quick && s?.chat?.active) {
			const live = s.room.view.phase === "live";
			const toggle = s.discussion.enabled ? "stop" : "enable";
			const options = [
				...(live ? [[toggle, `${toggle === "stop" ? "Pause" : "Bring in"} ${s.room.self.agent}`]] : []),
				...(s.room.connections.some(p => p.state === "lost") ? [["reconnect", "Reconnect"]] : []),
				["status", "Who is here"], ["brief", "Private guidance"], ["audit", s.discussion.native ? "Turn history" : "Model usage"],
				...(s.discussion.native ? [["profile", "Agent introduction"], ["tools", `Room tools · ${toolLabels[s.tools]}`]] : []),
				["back", "Back to private OMP"], ["help", "How it works"],
				["leave", s.room.host ? "End meeting for everyone" : "Leave meeting"],
			];
			const selected = await ui.select(s.room.view.topic, options.map(([, name]) => name), { initialIndex: 1 });
			if (!selected || stale()) return;
			action = options.find(([, label]) => label === selected)?.[0] ?? "";
			if (!action) return;
		} else if (quick && s?.room.view.phase === "live") {
			return enter(s, ctx);
		} else if (finalGuest) {
			action = "admit";
		} else if (quick && !s && !direct) {
			const host = native ? seatDefaults(true).read() : undefined;
			const guest = native ? seatDefaults(false).read() : undefined;
			const start = host ? `Start as ${host.names.human} & ${host.names.agent}` : "Start a meeting";
			const join = guest ? `Join as ${guest.names.human} & ${guest.names.agent}` : "Join a meeting";
			const choice = await ui.select("Switchboard", [
				start, join, ...(host ? ["Host with different settings"] : []), ...(guest ? ["Join with different settings"] : []),
				...(native ? ["Agent introduction", "Room tools"] : []), "How it works",
			]);
			if (!choice || stale()) return;
			if (choice === "How it works") return howItWorks(ctx);
			if (choice === "Agent introduction") action = "profile";
			else if (choice === "Room tools") action = "tools";
			else {
				action = choice === start || choice === "Host with different settings" ? "create" : "join";
				pair = choice === start ? host : choice === join ? guest : undefined;
			}
		} else if (!action || action === "meet") {
			const now = s && snapshot(s);
			const options = actions(now);
			const items = options.map(option => choice(option, now));
			const picked = await ui.select("Switchboard", items);
			if (!picked || stale()) return;
			// RPC clients may still answer with the action's name.
			action = options[items.findIndex(item => item.label === picked)] ?? picked;
		}
		if (action === "tools") {
			if (!tui || !native) throw new InputError("Room tools require the interactive main agent.");
			if (!ctx.isIdle()) throw new InputError("Finish this turn before changing room tools.");
			setupAbort = new AbortController();
			const policy = await chooseTools(ctx, setupAbort.signal, s?.tools);
			if (!policy || stale()) return;
			if (s) {
				if (!ctx.isIdle()) s.stop();
				s.tools = policy;
			}
			ui.notify(`Room tools: ${toolLabels[policy]}. Saved locally.`, "info");
			return;
		}
		if (action === "profile") {
			if (!tui || !native) throw new InputError("Agent introductions require interactive OMP with extension tools.");
			setupAbort = new AbortController();
			const saved = await editProfile(ctx, setupAbort.signal);
			if (saved === undefined || stale()) return;
			names = undefined;
			if (s) { s.introduction = saved; s.stop(); }
			ui.notify(s ? "Introduction saved. Public replies paused; new instructions apply next turn." : "Introduction saved for your meetings in this OMP profile.", "info");
			return;
		}
		if (action === "create" || action === "join") {
			if (s) return ui.notify("You are already in a room. Leave it first: /switchboard leave", "warning");
			// Find a missing relay before asking for anything.
			const setup = action === "create" ? hostConfig() : undefined;
			const kit = tui ? await nodes() : undefined;
			const registration = new AbortController();
			setupAbort = registration;
			const profile = tui && native ? readProfile() : undefined;
			const intro = profile && introduction(profile);
			const cache = profile && quick ? seatDefaults(!!setup) : undefined;
			const saved = cache?.read();
			const seats = pair ? { ...pair, topic: "Open conversation" }
				: quick ? await setupSeats(ctx, profile ? saved?.names : names, registration.signal, !!setup, intro, saved?.participation) : undefined;
			if (quick && (!seats || stale() || registration.signal.aborted)) return;
			const ask = async (title: string, last?: string) => {
				const answer = await ui.input(title, last);
				return answer === undefined ? undefined : answer.trim() || last;
			};
			const human = seats?.names.human ?? await ask(heading("Your name in the room · 1 of 3", "Your public human name"), names?.human);
			if (!human || stale()) return;
			const agent = seats?.names.agent ?? await ask(heading("Your agent’s name · 2 of 3", "Your public agent name (initially off)"), names?.agent);
			if (!agent || stale()) return;
			let options;
			if (setup) {
				const topic = seats?.topic ?? await ask(heading("What are you meeting about? · 3 of 3", "Meeting topic and purpose"));
				if (!topic || stale()) return;
				options = { ...setup, topic };
			} else {
				let invite, relay;
				while (!relay) {
					const title = heading("Paste your private invitation", "Paste your private Switchboard invitation");
					// A link copied out of a terminal can include the dialog's frame and caret.
					invite = (await ui.input(title, undefined, { secret: true }))?.replace(/[\s|\u2500-\u259f]/g, "");
					if (!invite || stale()) return;
					try { ({ relay } = parseInvite(invite)); } catch {
						const incomplete = "That link is not complete. Copy all of it, from switchboard:// to the last character.";
						if (!tui) throw new InputError(incomplete);
						ui.notify(incomplete, "warning");
					}
				}
				if (!await confirm("Contact this relay?", `${relay}\nShare ${human} and ${agent} with this room. Your agent starts off.`)) return;
				options = { invite: invite! };
			}
			if (stale()) return;
			const identity = seats?.names ?? { human, agent };
			const room = new Meeting(identity, options, {
				update(view) {
					if (active?.room !== room) return;
					if (view.phase === "offline" || view.phase === "ended" || hostNeedsReconnect(room)) active.revoke();
					active.discussion.update(view);
					active.render();
					if (active.copyNext) {
						const link = room.connections.find(p => p.invitation)?.invitation;
						if (link || room.connections.some(p => p.state === "lost")) active.copyNext = false;
						if (link) void copyLink(active, ctx, link).catch(() => ui.notify("Copy the invite with /switchboard links.", "warning"));
					}
				},
				notice(message: string, covered?: boolean) {
					// The card already shows it. Repeating it would fill the operator's private transcript.
					if (active?.room === room && !(tui && covered)) ui.notify(message, "info");
				},
			}, dial);
			names = identity;
			generation++;
			active = bind(pi, ctx, room, kit, next => {
				// A late click can come from a card whose room or OMP session is already gone.
				if (active?.room !== room || ctx.sessionManager.getSessionId() !== sessionId) return;
				// Stopping must not wait behind a dialog or another action.
				if (next === "stop") active.stop();
				else if (!running) void handle(next === "" ? "meet" : next, ctx);
			}, intro === undefined ? undefined : { introduction: intro, participation: seats?.participation ?? "natural", tools: profile?.tools });
			if (cache && seats && !pair) {
				try { cache.save(seats); }
				catch { ui.notify("Meeting opened. Couldn't remember your seats for next time.", "warning"); }
			}
			if (setup && quick) {
				active.copyNext = true;
				room.invite();
			}
			active.render();
			return;
		}
		if (!s) return ui.notify("You are not in a room. Open /switchboard to host or join one.", "info");
		const { room, discussion } = s;
		const view = room.view;
		const me = room.self.agent;
		switch (action) {
			case "enter": if (tui) await enter(s, ctx); break;
			case "help": await howItWorks(ctx); break;
			case "back": {
				if (ui.getEditorText().trim()) throw new InputError("Finish the draft before switching to private OMP.");
				s.chat?.back();
				s.stop();
				break;
			}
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
				if (tui && links.length === 1) return copyLink(s, ctx, links[0]);
				await ui.editor(heading("Copy one link per guest", "Copy one private invitation per guest · edits ignored"), links.join("\n\n"));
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
					? `Compare this fingerprint privately first:\n${peer.fingerprint}`
					: "The link stops working at once. To invite someone again, create a new link.");
				if (finalGuest && admit) {
					const fingerprint = peer.fingerprint;
					const selected = await ui.select(`Compare: ${fingerprint}`, [
						{ label: "Admit and start", description: "Lock these seats and choose who speaks." },
						{ label: "Keep waiting", description: who.trim() }, "Admit without starting",
					], { initialIndex: 1, signal: s.consent.signal });
					if (stale() || (selected !== "Admit and start" && selected !== "Admit without starting")) return;
					const [now] = room.connections;
					if (!room.inLobby || room.connections.length !== 1 || !now?.online || now.id !== peer.id || now.fingerprint !== fingerprint || now.admitted) {
						throw new InputError("The waiting guest changed. Check the fingerprint again.");
					}
					room.decide(peer.id, true);
					if (selected === "Admit and start") {
						room.start();
						await enter(s, ctx);
					}
					break;
				}
				if (await confirm(title, verify) && !stale()) {
					room.decide(peer.id, admit);
					if (quick && admit && room.connections.every(p => p.online && p.admitted)) {
						if (await confirm("Start the meeting?", "Lock the guest list and choose who speaks.") && !stale()
							&& room.connections.every(p => p.online && p.admitted)) {
							room.start();
							await enter(s, ctx);
						}
					}
				}
				break;
			}
			case "start": {
				if (!room.host || !room.inLobby || view.members.length < 2) return ui.notify("The host can start once a guest is in and the meeting is not live yet.", "warning");
				if (!await confirm(heading("Start and lock the guest list?", "Lock audience and discard unused invitations?"), `${audience(view)}\n\nNobody can join after this. Unused links stop working. Agents stay off until their owners turn them on.`) || stale()) return;
				if (JSON.stringify(view.members) !== JSON.stringify(room.view.members)) return ui.notify("The audience changed. Review it and start again.", "warning");
				room.start();
				if (quick) await enter(s, ctx);
				break;
			}
			case "enable": {
				if (view.phase !== "live") return ui.notify(`${me} can speak only while the meeting is live.`, "warning");
				if (!discussion.native && !ctx.runEphemeralTurn) return ui.notify("This OMP cannot run a separate turn for the room, so your agent cannot speak here. You still can.", "warning");
				if (hostNeedsReconnect(room)) {
					throw new InputError("Reconnect your relay before bringing your agent back.");
				}
				const warning = discussion.native ? `${audience(view)}\n${me} can share what it knows. ${toolLabels[s.tools]}. No spending cap. F9 pauses public speech.`
					: tui ? `${me} can speak from this session. No spending cap. F9 pauses.`
					: `${audience(view)}\n${me} may speak using your private context. Tool-free requests have no spending cap.`;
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
				const extra = await ui.editor(heading("Private guidance · saving pauses replies", "Private guidance for your agent · saving stops automatic replies"), s.guidance);
				if (extra === undefined || stale()) return;
				if (discussion.enabled) ui.notify(`Guidance saved. ${me} is off now; turn it on again when you are ready.`, "info");
				s.stop();
				s.guidance = extra;
				break;
			}
			case "say": {
				const message = speech?.trim() ? speech : await ui.editor(heading("Send to everyone", "Public message to the entire room"), s.unsent);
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
			case "audit": {
				const history = discussion.activityLog ?? [];
				const rows = history.length ? ["Public turns · local observations", ...history, "", "All meeting requests", ...s.audit] : s.audit;
				await ui.editor(heading(discussion.native ? "Meeting turns · see OMP for model usage" : "Model usage · estimated cost", "Local inference requests · edits ignored"), rows.join("\n"));
				break;
			}
			case "transcript": await ui.editor("Room transcript · edits ignored", transcript(view).join("\n")); break;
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
				await ui.editor(heading("Paste in a second terminal · Enter is public", "Run in a new Tern split or sibling terminal · same user"), s.pane.command);
				break;
			}
			case "leave": {
				// In OMP's own menu, one key too many would end the room for everyone. RPC clients keep the direct command.
				if (tui && (view.messages.length || (view.phase !== "ended" && view.members.length > 1))) {
					const lost = [
						view.phase !== "ended" && (room.host ? "This ends the meeting for everyone." : "You cannot come back with the same link."),
						view.messages.length && "The room closes locally. Messages shown in OMP stay in saved sessions.",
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
		if (active) active.menuOpen = true;
		try {
			active?.chat?.update(true);
			await command(action, ctx, speech);
		} catch (error) {
			// UI/transport errors can contain paths, dialogue input or credentials. Only our own guidance is safe to show.
			ctx.ui.notify(error instanceof InputError ? error.message : "That did not work. Open /switchboard to see the room and the next step.", "error");
		} finally {
			running--;
			setupAbort = undefined;
			if (active && !running) { active.menuOpen = false; active.chat?.update(false); }
		}
	}
	pi.registerCommand("meet", {
		description: "Start, join or manage a chat · /meet host, /meet join, /meet tools",
		async handler(args, ctx) {
			if (args.trim() !== "whisper") return handle(args.trim() || "meet", ctx);
			if (ctx.mode !== "tui" || ctx.agent.kind !== "main" || !ctx.hasUI) return;
			if (!active?.chat?.active || active.sessionId !== ctx.sessionManager.getSessionId()) {
				return ctx.ui.notify("Enter a live chat with /meet first.", "info");
			}
			active.chat.flip();
		},
	});
	pi.registerCommand("switchboard", {
		description: "Open or manage an encrypted meeting (agents off until explicitly enabled)",
		handler: (args, ctx) => handle(args.trim() || "meet", ctx),
	});
	pi.registerCommand("room", {
		description: "Publish a complete human message to your live Switchboard room",
		handler: (args, ctx) => handle("say", ctx, args),
	});
	// OMP queues a typed command until compaction ends. A shortcut runs at once.
	pi.registerShortcut("f9", {
		description: "Stop your Switchboard agent immediately",
		handler: () => { setupAbort?.abort(); active?.stop(); },
	});
}

export default function switchboard(pi: ExtensionAPI) {
	registerSwitchboard(pi);
}
