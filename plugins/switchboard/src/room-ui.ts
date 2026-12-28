import type { LinkProblem } from "./channel.ts";
import type { Meeting } from "./meeting.ts";
import type { Names, View } from "./types.ts";

export const HOST_FILE = "~/.config/omp-switchboard/host.json";

/** Everything the operator's own screen may show. The invitation never leaves the links dialog. */
export type Room = {
	view: View;
	hosting: boolean;
	self: Names;
	/** The operator's agent has permission to speak. */
	speaking: boolean;
	/** Inference requests made in this meeting. */
	requests: number;
	connections: Meeting["connections"];
};

export type Action = "create" | "join" | "invite" | "links" | "admit" | "revoke" | "start" | "say" | "enable" | "stop" | "enter" |
	"pane" | "status" | "transcript" | "brief" | "audit" | "reconnect" | "leave";

/** live: people can talk · go: ready for you · wait: nothing to do · act: needs your judgment · fail: broken */
type Mood = "live" | "go" | "wait" | "act" | "fail";
export type Card = {
	mood: Mood;
	/** The state in words. Marks and colors only repeat it. */
	state: string;
	topic: string;
	/** Latest message of a live room, also while a link is down. */
	speech: string;
	detail: string;
	facts: string[];
	next?: Action;
};

const names = new Intl.ListFormat("en");
function shorten(text: string, size: number) {
	const characters = [...text];
	return characters.length > size ? `${characters.slice(0, size - 1).join("")}…` : text;
}

export function problem(kind: LinkProblem | undefined, { hosting, view }: Room): { state: string; detail: string } {
	const admitted = !hosting && view.members.length > 1;
	switch (kind) {
		case "dns": return {
			state: "Relay address not found",
			detail: "Check your connection. A new address can take time to reach your network.",
		};
		case "unavailable": return {
			state: "Can’t reach the relay",
			detail: "Check your connection, then try again.",
		};
		case "refused": return {
			state: "Relay refused the connection",
			detail: hosting ? `Check the host token in ${HOST_FILE} against your relay, then open a new room.`
				: "Ask the host to check their relay.",
		};
		case "missing": return hosting ? {
			state: "No Switchboard relay at this address",
			detail: `Check "relay" in ${HOST_FILE}, then open a new room.`,
		} : {
			state: "The host is not on this link",
			detail: admitted ? "They may still be reconnecting. Try again in a moment."
				: "It was used or cancelled, or the host is offline. Ask them before you try again.",
		};
		case "busy": return {
			state: "This link is in use",
			detail: hosting ? "An older connection is still closing. Try again in a moment."
				: admitted ? "Your old connection is still closing. Try again in a moment."
				: "Someone is already connected with it. If that is not you, tell the host now.",
		};
		case "invalid": return {
			state: "Security check failed",
			detail: hosting ? "The data did not match this link, so it was refused. If this repeats, remove the link and create a new one."
				: "The data did not match this link, so it was refused. If this repeats, ask the host for a new link.",
		};
		case "send": return {
			state: "Connection lost while sending",
			detail: "Reconnect, then check the transcript before you send anything again.",
		};
		default: return { state: "Connection lost", detail: "Reconnect to continue in the same room." };
	}
}

/** One state and at most one next step, most urgent first. */
export function describe(room: Room): Card {
	const { view, hosting, self, connections } = room;
	const away = view.members.filter(m => view.offline?.includes(m.id)).map(m => m.human);
	const last = view.phase === "live" ? view.messages.at(-1) : undefined;
	const card = (mood: Mood, state: string, detail: string, next?: Action): Card => ({
		mood, state, detail, next,
		// A guest has only a placeholder topic until the host lets them in.
		topic: hosting || view.members.length > 1 ? shorten(view.topic, 60) : "",
		// Quoted on one line: message text cannot imitate another speaker or a status.
		speech: last ? `${view.members.find(m => m.id === last.author)![last.kind]}: ${JSON.stringify(shorten(last.text, 160))}` : "",
		facts: view.phase === "ended" ? [] : [
			`Your agent: ${self.agent} ${room.speaking ? "ON · F9 stops" : "off"}`,
			...(away.length ? [`${names.format(away)} ${away.length > 1 ? "are" : "is"} away`] : []),
			...view.typing.filter(name => name !== self.human).map(name => `${name} is typing`),
		],
	});
	if (view.phase === "ended") {
		if (!hosting && view.members.length < 2) {
			return card("wait", "The host closed this link", "You did not enter the meeting. Ask the host if you expected to join.", "leave");
		}
		return view.messages.length
			? card("wait", "Meeting ended", "The transcript stays here until you leave.", "transcript")
			: card("wait", "Meeting ended", "Nobody can speak here any more.", "leave");
	}
	const pending = connections.find(c => c.online && c.candidate && !c.admitted);
	if (hosting && pending) {
		return card("act", "Someone wants to join", `Compare fingerprints with ${JSON.stringify(pending.candidate!.human)} before you let them in.`, "admit");
	}
	const lost = connections.find(c => c.state === "lost");
	if (lost) {
		const { state, detail } = problem(lost.problem, room);
		return card("fail", state, detail, "reconnect");
	}
	if (connections.some(c => c.state === "connecting")) {
		return card("wait", hosting ? "Contacting your relay" : "Contacting the relay", "This usually takes a few seconds.");
	}
	if (view.phase === "live") {
		return card("live", "Live", "Use /meet to enter the conversation. Your composer is still private.", "enter");
	}
	if (!hosting) {
		if (view.phase === "offline") return card("wait", "Catching up", "Getting the messages you missed.");
		return view.members.length > 1
			? card("go", "You are in", "Waiting for the host to start the meeting.", "status")
			: card("wait", "Waiting for the host", `Compare this fingerprint in a trusted chat or call: ${connections[0].fingerprint}`, "status");
	}
	const gone = connections.find(c => c.state === "waiting" && c.candidate);
	if (gone) {
		return card("wait", "Waiting for a guest to return", `${JSON.stringify(gone.candidate!.human)} can reconnect from their side. You can also remove them from the guest list.`, "status");
	}
	const ready = connections.filter(c => c.invitation).length;
	if (ready) {
		const detail = view.members.length > 1 ? "Send each link privately. Starting now cancels unused links."
			: ready === 1 ? "Send it privately to one person. It works once." : "Send each guest a different link in private.";
		return card("go", ready === 1 ? "Guest link ready" : `${ready} guest links ready`, detail, "links");
	}
	if (view.members.length > 1) {
		return card("go", "Ready to start", `${names.format(view.members.filter(m => m.id !== view.self).map(m => m.human))} joined. Starting locks the guest list.`, "start");
	}
	return card("wait", "Private lobby", "Only you are here. Create a link for each guest.", "invite");
}

/** Label and plain consequence of an action, for the menu and the card's buttons. */
export function choice(action: Action, room?: Room): { label: string; description: string } {
	const agent = room?.self.agent ?? "your agent";
	const [label, description] = ({
		create: ["Host a meeting", "Open a private lobby. Requires a relay."],
		join: ["Join a meeting", "Use a link from the host. No account needed."],
		invite: ["Create a guest link", "Connect to the relay for one guest."],
		links: ["Copy guest link", "Send one link per person in a private chat."],
		admit: ["Check who wants to join", "Compare fingerprints, then decide."],
		revoke: ["Remove a guest or link", "Takes effect at once. Possible until the meeting starts."],
		start: ["Start the meeting", "Locks the guest list and cancels unused links. Agents stay off."],
		enter: ["Enter chat", "Choose whether to bring your agent. Enter sends to the room."],
		say: ["Speak to everyone", "Write one public message. Nothing goes out while you type."],
		enable: [`Let ${agent} speak`, "First shows who hears it, what it may reveal and what it costs."],
		stop: [`Stop ${agent}`, "Takes effect at once. F9 does the same."],
		pane: ["Open the room beside OMP", "Gives you a command for a second terminal with the live conversation."],
		status: [room?.view.phase === "live" ? "Who is here" : "People and fingerprints", "Names, connections and the fingerprints to compare."],
		transcript: ["Room transcript", "Copy the shared messages."],
		brief: [`Brief ${agent}`, "Private guidance for this meeting. Saving turns the agent off."],
		audit: [`What ${agent} used`, "Each request with its time, tokens and estimated cost."],
		reconnect: ["Try again", "Reconnect without creating another link."],
		leave: [room?.hosting ? "End meeting for everyone" : "Leave meeting", "Disconnect from the relay."],
	} satisfies Record<Action, [string, string]>)[action];
	return { label, description };
}

/** The shortest way to type an action. */
export function typed(action: Action) {
	return action === "enter" ? "/meet" : action === "say" ? "/room <text>" : `/switchboard ${action}`;
}

/** What makes sense now, the next step first and leaving last. Every slash command still works. */
export function actions(room?: Room): Action[] {
	if (!room) return ["create", "join"];
	const { view, connections } = room;
	const open = view.phase !== "ended";
	const live = view.phase === "live";
	const lobby = room.hosting && view.phase === "lobby";
	const { next } = describe(room);
	const useful: [Action, boolean][] = [
		["admit", lobby && connections.some(c => c.online && c.candidate && !c.admitted)],
		["reconnect", connections.some(c => c.state === "lost")],
		["say", live],
		["stop", room.speaking],
		["enable", live && !room.speaking],
		["start", lobby && view.members.length > 1 && !connections.some(c => c.admitted && !c.online)],
		["links", lobby && connections.some(c => c.invitation)],
		["invite", lobby],
		["pane", open && view.members.length > 1],
		["status", open],
		["transcript", view.messages.length > 0],
		["brief", open],
		["audit", room.requests > 0],
		["revoke", lobby && connections.length > 0],
	];
	const rest = useful.filter(([action, show]) => show && action !== next).map(([action]) => action);
	return [...new Set<Action>([...(next ? [next] : []), ...rest, "leave"])];
}

/** Plain words for RPC hosts and for an OMP without the node kit. */
export function lines(room: Room): string[] {
	const { mood, state, topic, speech, detail, facts, next } = describe(room);
	const { phase } = room.view;
	return [
		["Switchboard", phase, topic].filter(Boolean).join(" · "),
		mood === "live" ? "" : `${state}. ${detail}`,
		speech,
		facts.join(" · "),
		next ? `Next: ${choice(next, room).label} (${typed(next)})` : "",
	].filter(Boolean);
}

/** The part of OMP's node library the card needs. */
export type Kit = {
	jsx(type: string, props: Record<string, unknown>, key?: string): unknown;
	nativeSupports(kind: string): boolean;
};

const LOOK: Record<Mood, { mark: string; ink: string; tone?: string }> = {
	live: { mark: "●", ink: "success" },
	go: { mark: "●", ink: "accent" },
	wait: { mark: "○", ink: "muted" },
	act: { mark: "▲", ink: "warning", tone: "warning" },
	fail: { mark: "✕", ink: "error", tone: "error" },
};

/** The same words as a card. Tern draws line widgets without color and can click buttons, so it gets both here. */
export function paint({ jsx, nativeSupports }: Kit, room: Room, run: (action: string) => void): unknown {
	const { mood, state, topic, speech, detail, facts, next } = describe(room);
	const { mark, ink, tone } = LOOK[mood];
	const text = (key: string, spans: { t: string; s?: string }[], lines?: number) => jsx("text", { spans, wrap: "word", lines }, key);
	const button = (action: Action | "", label: string, title: string, variant?: string) =>
		jsx("button", { text: label, title, variant, actions: { click: action || "menu" } }, action || "menu");
	const toggle = room.speaking ? "stop" : room.view.phase === "live" ? "enable" : undefined;
	const [agent, ...others] = facts;
	return jsx("card", {
		tone,
		head: [{ t: `${mark} `, s: ink }, { t: state, s: "strong" }, ...(topic ? [{ t: `  ${topic}`, s: "muted" }] : [])],
		onAction: (action: string) => run(action === "menu" ? "" : action),
		children: [
			detail && text("detail", [{ t: detail }]),
			// A long message must not push the private composer around.
			speech && text("speech", [{ t: speech }], 2),
			agent && text("facts", [
				{ t: agent, s: room.speaking ? "accent" : "muted" },
				...others.map(fact => ({ t: ` · ${fact}`, s: "muted" })),
			]),
			() => nativeSupports("button")
				? [jsx("row", {
					gap: "sm", wrap: true, align: "center",
					children: [
						next && button(next, choice(next, room).label, choice(next, room).description, "primary"),
						toggle && button(toggle, choice(toggle, room).label, choice(toggle, room).description, toggle === "stop" ? "danger" : undefined),
						button("", "More", "All Switchboard actions", "quiet"),
					],
				}, "actions"), text("command", [{ t: "Keyboard: /switchboard", s: "dim" }])]
				: text("next", next
					? [{ t: "Next  ", s: "muted" }, { t: choice(next, room).label, s: "accent" }, { t: `  ${typed(next)}`, s: "dim" }]
					: [{ t: "/switchboard shows all actions", s: "dim" }]),
		],
	}, "switchboard");
}
