import type { ExtensionAPI, ExtensionContext, ExtensionUiFactory } from "@oh-my-pi/pi-coding-agent";
import { clean, type ConversationLine } from "./discussion.ts";
import type { Kit } from "./room-ui.ts";
import { colors } from "./seat.ts";
import type { Color, Kind, Member, Message, Seat, View } from "./types.ts";

/** Custom message type in the operator's transcript, and the key of the widget above the composer. */
const ROOM = "switchboard-room";
/** Rows take these types in turn. When OMP holds two rows of one type from the same millisecond, it later draws only the first. */
const ROWS = [ROOM, ...Array.from({ length: 63 }, (_, i) => `${ROOM}-${i + 1}`)];
/** OMP's own look for side answers: a bar at the left, in Tern and in a terminal. */
const PRIVATE = "omp.btw.aside";

// Loaded with the plugin: a saved session draws its chat before anyone opens a room. Plain Node, which only runs the
// tests, does not have it, and neither would an OMP that renames it. Then the same words show without a layout.
const library: Kit | undefined = await import("@oh-my-pi/pi-tui").catch(() => undefined);

/** Who said a line. A private line also says who got it. */
type Speaker = Seat & { to?: Seat };
/** Nobody says the topic, which starts the chat. */
type Line = { text: string; by?: Speaker };
/** One line, or all lines that came together. */
type Details = Speaker | { lines: Line[] };
/** `s` holds OMP style tokens. `color` paints a seat's name. */
type Words = { t: string; s?: string; color?: Color }[];

/** A seat's place in the 6×6×6 cube of the 256-color palette, as the RGB value that Tern needs. */
function hex(color: Color): string {
	return `#${[36, 6, 1].map(step => {
		const level = Math.floor((colors[color] - 16) / step) % 6;
		return (level && 55 + level * 40).toString(16).padStart(2, "0");
	}).join("")}`;
}

// Tern uses theme tokens for transcript text. Hosts supporting explicit
// overrides also get the same RGB as the ANSI palette.
const nativeInk: Record<Color, string> = {
	mint: "success", sky: "info", lilac: "syntaxKeyword", coral: "error",
	gold: "warning", rose: "syntaxString", ice: "accent", lime: "num",
};

function text({ jsx, nativeSupports }: Kit, words: Words): unknown {
	// A function, because OMP can learn that it runs in Tern after it draws the first frame.
	const spans = () => words.map(({ t, s, color }) => !color ? { t, s }
		: nativeSupports("text") ? { t, s: `${nativeInk[color]} strong`, fg: hex(color) }
		: { t: `\x1b[38;5;${colors[color]}m${t}\x1b[39m`, s });
	return jsx("text", { wrap: "word", spans });
}

function label({ name, color, to }: Speaker): Words {
	const from = { t: name, s: "strong", color };
	return to ? [from, { t: " → ", s: "dim" }, { t: to.name, s: "strong", color: to.color }, { t: "  private", s: "accent" }] : [from];
}

function draw(kit: Kit | undefined, line: Line): unknown {
	const body = clean(line.text);
	const { by } = line;
	if (!kit) return by ? [label(by).map(({ t }) => t).join(""), body] : body;
	if (!by) {
		return kit.jsx("col", { children: [
			kit.jsx("rule", { label: [{ t: "Switchboard", s: "muted" }] }), text(kit, [{ t: body, s: "strong" }]),
		] });
	}
	return kit.jsx("col", {
		role: by.to && PRIVATE, gap: "none",
		// No `links`: a peer's text must not trigger what other extensions do on a click.
		children: [text(kit, label(by)), kit.jsx("md", { text: body, links: [] })],
	});
}

// Colors are optional on the wire.
const seat = (member: Member, kind: Kind): Seat =>
	({ name: member[kind], color: (kind === "human" ? member.humanColor : member.agentColor) ?? "ice" });

/** For each extension instance with a room: takes a row off the composer once OMP has written it to the chat. */
const landings = new WeakMap<ExtensionAPI, (type: string, content: unknown) => void>();

/** Draws the chat in OMP's transcript, also in a saved session. */
export function registerTranscript(pi: ExtensionAPI, kit = library): void {
	for (const type of ROWS) {
		pi.registerMessageRenderer<Details>(type, ({ content, details }) => {
			if (typeof content !== "string") return;
			const lines = details && "lines" in details ? details.lines : [{ text: content, by: details }];
			const drawn = lines.map(line => draw(kit, line));
			return (kit && drawn.length > 1 ? kit.jsx("col", { gap: "sm", children: drawn }) : drawn.flat()) as ReturnType<ExtensionUiFactory>;
		});
	}
	// This message only starts a local turn. A node without content draws nothing. An empty list would show the message.
	pi.registerMessageRenderer("switchboard-wake", () => kit ? kit.jsx("col", {}) as ReturnType<ExtensionUiFactory> : { render: () => [] });
	pi.on("message_end", ({ message }) => {
		if (message.role === "custom") landings.get(pi)?.(message.customType, message.content);
	});
}

type Options = {
	/** The composer talks to the operator's own agent only. */
	aside: boolean;
	/** The agent may speak to the room. */
	enabled: boolean;
	/** Room and private lines in the order this side had them. It only grows, and can lag behind the view. */
	timeline?: readonly ConversationLine[];
	privateLines: readonly ConversationLine[];
	lost?: boolean;
	/** The local agent's public state. Never sent to another participant. */
	activity?: string;
	/** The agent is working on a private answer. */
	whispering: boolean;
};
export type Inline = {
	/** Adds the lines that the chat does not have yet, then redraws the row above the composer. */
	update(view: View, opts: Options): void;
	/** Return to OMP without losing the place in the chat. */
	hide(): void;
	/** Final: later updates do nothing. */
	close(): void;
};

/** The room and the operator's private lines, in OMP's own transcript. Nothing here goes to a peer or to the model. */
export function createInline(pi: ExtensionAPI, ctx: ExtensionContext, kit = library): Inline {
	const { ui } = ctx;
	const sessionId = ctx.sessionManager.getSessionId();
	let closed = false;
	let opened = false;
	/** How many room and private lines the chat has. */
	let spoken = 0;
	let whispered = 0;
	/** OMP keeps rows back while its agent works. Until it writes them, their lines show above the composer. */
	let held: { type: string; content: string; lines: Line[] }[] = [];
	let rows = 0;
	let shown: Options & { view: View } | undefined;

	/** One row for all new lines, so OMP draws them together. Nothing waits on a timer when the operator leaves. */
	function post(lines: Line[]) {
		const single = lines.length === 1;
		// OMP's exports show only this text. `details` has what the chat needs.
		const content = lines.map(({ text, by }) => single || !by ? text : `${label(by).map(({ t }) => t).join("")}\n${text}`).join("\n\n");
		const type = ROWS[rows++ % ROWS.length];
		if (!ctx.isIdle()) held.push({ type, content, lines });
		// Without `nextTurn`, OMP draws its whole transcript again. Both ways show the row at once.
		pi.sendMessage<Details>({
			customType: type, content, display: true, excludeFromContext: true, attribution: "agent", details: single ? lines[0].by : { lines },
		}, { deliverAs: "nextTurn" });
	}

	function publish({ phase, topic, self, members, messages }: View, { timeline, privateLines }: Options) {
		// A guest has only a placeholder topic until the host lets them in.
		if (!opened && phase !== "live" && !messages.length) return;
		const me = members.find(m => m.id === self)!;
		const human = seat(me, "human");
		const agent = seat(me, "agent");
		const spokenLine = ({ author, kind, text }: Message): Line => ({ text, by: seat(members.find(m => m.id === author)!, kind) });
		const fresh: Line[] = opened ? [] : [{ text: topic }];
		const unspoken = messages.slice(spoken);
		// A changed audience starts a new private thread.
		const known = Math.min(whispered, privateLines.length);
		let heard = 0;
		let asides = 0;
		for (const { audience, from, text } of timeline ?? privateLines) {
			if (audience === "private") {
				if (++asides > known) fresh.push({ text, by: from === human.name ? { ...human, to: agent } : { ...agent, to: human } });
			} else if (++heard > spoken && unspoken.length) fresh.push(spokenLine(unspoken.shift()!));
		}
		fresh.push(...unspoken.map(spokenLine));
		if (fresh.length) post(fresh);
		opened = true;
		spoken = Math.max(spoken, messages.length);
		whispered = Math.max(known, asides);
	}

	function statusLine({ view, aside, enabled, lost, whispering, activity }: NonNullable<typeof shown>) {
		const { phase, self, members, offline, typing } = view;
		const me = members.find(m => m.id === self)!;
		const human = seat(me, "human");
		const agent = seat(me, "agent");
		if (phase !== "live") return { target: [{ t: { lobby: "Not started yet", offline: "Offline", ended: "Meeting ended" }[phase], s: "warning" }] };
		const news = [
			...(lost ? ["Your relay link dropped. Open /meet and choose Reconnect."] : members.filter(m => offline?.includes(m.id)).map(m => `${m.human} is away`)),
			...typing.filter(name => name !== human.name).map(name => `${name} is typing`),
			...(whispering ? [`${agent.name} is answering you privately`] : []),
		].join(" · ");
		// The same words as the name line that the next message gets. A key and its action stay together.
		const target: Words = [
			...(aside ? label({ ...human, to: agent }) : [...label(human), { t: " → ", s: "dim" }, { t: "Everyone", s: "strong" }]),
			...[aside ? "F8 back to everyone" : `F8 whisper to ${agent.name}`, enabled ? `F9 pause ${agent.name}` : `${agent.name} is paused`]
				.map(hint => ({ t: `   ${hint.replaceAll(" ", "\u00a0")}`, s: "dim" })),
		];
		const status: Words = activity && enabled && !lost && !whispering
			? [...label(agent), { t: ` · ${activity}`, s: activity.startsWith("Failed") ? "error" : "muted" }] : [];
		return { news, target, status, role: aside ? PRIVATE : undefined };
	}

	function redraw() {
		if (!shown) return;
		if (ctx.isIdle()) held = [];
		const { news, target, role, status } = statusLine(shown);
		// The chat gets every line in full. Here, the start of the last two leaves room for the composer.
		const waiting = held.flatMap(row => row.lines);
		const latest = waiting.slice(-2);
		const count = waiting.length;
		const note = count ? `OMP is working. ${count > 1 ? `${count} new lines join` : "One new line joins"} the chat when it finishes.` : "";
		if (!kit) {
			ui.setWidget(ROOM, [note, ...latest.map(line => [draw(kit, line)].flat().join(": ")), news ?? "",
				status?.map(({ t }) => t).join("") ?? "", target.map(({ t }) => t).join("")].filter(Boolean));
			return;
		}
		ui.setWidget(ROOM, () => kit.jsx("col", {
			// Only a terminal reads `term`: one cell in from the left, like the chat.
			term: { role: "omp.custom" }, gap: "none",
			children: [
				note && text(kit, [{ t: note, s: "dim" }]),
				...latest.map(line => kit.jsx("card", { variant: "bare", collapsed: true, preview: { lines: 6 }, children: [draw(kit, line)] })),
				news && text(kit, [{ t: news, s: "muted" }]),
				!!status?.length && text(kit, status),
				kit.jsx("col", { role, children: [text(kit, target)] }),
			],
		}) as ReturnType<ExtensionUiFactory>);
	}

	function hide() {
		shown = undefined;
		ui.setWidget(ROOM, undefined);
	}

	landings.set(pi, (type, content) => {
		const index = held.findIndex(row => row.type === type && row.content === content);
		if (index < 0) return;
		held.splice(index, 1);
		redraw();
	});

	return {
		hide,
		update(view, opts) {
			// Neither room nor private lines may land in another OMP session's transcript.
			if (closed || ctx.sessionManager.getSessionId() !== sessionId) return;
			publish(view, opts);
			shown = { ...opts, view };
			// Reloading the same OMP session drops widgets, so set it every time.
			redraw();
		},
		close() {
			if (closed) return;
			closed = true;
			landings.delete(pi);
			hide();
		},
	};
}
