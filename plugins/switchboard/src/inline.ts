import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ConversationLine } from "./discussion.ts";
import { colors } from "./seat.ts";
import type { Kind, Member, Seat, View } from "./types.ts";

/** Custom message type in the operator's transcript, and the key of the widget above the composer. */
const ROOM = "switchboard-room";

const ink = (color: number, text: string) => `\x1b[38;5;${color}m${text}\x1b[39m`;
const strong = (text: string) => `\x1b[1m${text}\x1b[22m`;
const dim = (text: string) => ink(246, text);
const label = (seat: Seat) => (name: string) => ink(colors[seat.color], strong(name));
const inset = (row: string) => `  ${row}`;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const WIDE = /^[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\p{RI}{2}|\ufe0f/u;
const { Bun: bun } = globalThis as { Bun?: { stringWidth(text: string): number } };
/** Screen cells of plain text. OMP runs on Bun; Node only runs the tests and has no such function. */
const cells = bun ? (text: string) => bun.stringWidth(text) : (text: string) => {
	if (/^[ -~]*$/.test(text)) return text.length;
	let size = 0;
	for (const { segment } of graphemes.segment(text)) {
		size += WIDE.test(segment) ? 2 : /^[\p{M}\p{Default_Ignorable_Code_Point}]/u.test(segment) ? 0 : 1;
	}
	return size;
};

/** Every line in full: words wrap, blank lines and indentation stay, controls become spaces. */
function wrap(text: string, width: number): string[] {
	const size = Math.max(1, width);
	const rows: string[] = [];
	const plain = text.replace(/\r\n?/g, "\n").replaceAll("\t", "    ").replace(/[^\S\n ]|[\p{Bidi_Control}\p{Cc}]/gu, c => c === "\n" ? c : " ");
	for (const line of plain.split("\n")) {
		let row = "";
		for (const part of line.trimEnd().split(/( +)/)) {
			const space = !part.trim();
			if (cells(row) + cells(part) > size && row.trim()) {
				rows.push(row.trimEnd());
				row = "";
				if (space) continue;
			}
			if (cells(row) + cells(part) <= size) {
				row += part;
				continue;
			}
			for (const { segment } of graphemes.segment(part)) {
				if (cells(row) + cells(segment) > size && row) {
					rows.push(row);
					row = "";
				}
				row += segment;
			}
		}
		rows.push(row.trimEnd());
	}
	return rows;
}

type Part = [text: string, paint: (text: string) => string, gap?: string];
/** Parts side by side while they fit. The rest continues on the next row. */
function flow(parts: Part[], width: number): string[] {
	const rows: string[] = [];
	let used = 0;
	for (const [text, paint, gap = "   "] of parts) {
		const size = cells(gap) + cells(text);
		if (rows.length && used + size <= width) {
			rows[rows.length - 1] += gap + paint(text);
			used += size;
		} else {
			const wrapped = wrap(text, width);
			rows.push(...wrapped.map(paint));
			used = cells(wrapped.at(-1)!);
		}
	}
	return rows.map(inset);
}

const bubble = (seat: Seat, text: string, width: number) =>
	[...wrap(seat.name, width - 4).map(label(seat)), ...wrap(text, width - 4)].map(inset);

// Colors are optional on the wire.
const seat = (member: Member, kind: Kind): Seat =>
	({ name: member[kind], color: (kind === "human" ? member.humanColor : member.agentColor) ?? "ice" });

/** Draws room messages in OMP's transcript, also those of a saved session. */
export function registerTranscript(pi: ExtensionAPI): void {
	pi.registerMessageRenderer<Seat>(ROOM, ({ content, details }) => typeof content !== "string" ? undefined : {
		render: width => details ? bubble(details, content, width)
			: wrap(content, width - 4).map(row => dim("  ─ ") + strong(row)),
	});
}

type Options = {
	/** The composer talks to the operator's own agent only, and the private thread shows. */
	aside: boolean;
	/** The agent may speak to the room. */
	enabled: boolean;
	privateLines: readonly ConversationLine[];
	/** The agent is working on a private answer. */
	whispering: boolean;
	/** A dialog takes the keys, so the private thread must not scroll. */
	menuOpen: boolean;
};
export type Inline = {
	/** Adds room messages that the transcript does not have yet, then redraws the widget. */
	update(view: View, opts: Options): void;
	/** Return to OMP without losing the last posted sequence. */
	hide(): void;
	/** Removes the widget and the key listener. Final: later updates do nothing. */
	close(): void;
};

// With Caps Lock or Num Lock on, some terminals report the lock as a modifier.
const PAGE_KEY = /^\x1b\[([56])(?:;(?:1|65|129|193)(?::[12])?)?~$/;

/** The room inside OMP's own transcript. The private thread exists only in the widget. */
export function createInline(pi: ExtensionAPI, ctx: ExtensionContext): Inline {
	const { ui } = ctx;
	const sessionId = ctx.sessionManager.getSessionId();
	let closed = false;
	let opened = false;
	/** Sequence number of the last room message in the transcript. */
	let posted = 0;
	let shown: Options & { view: View } | undefined;
	// OMP clips a widget taller than the screen, so the private thread scrolls in place.
	// No top row means it follows the latest; a last top row of 0 means it all fits.
	let topRow: number | undefined;
	let lastTop = 0;
	let page = 1;
	let repaint = () => {};
	let unlisten = () => {};

	function post(content: string, details?: Seat) {
		pi.sendMessage({ customType: ROOM, content, display: true, excludeFromContext: true, attribution: "agent", details });
	}

	function publish({ phase, topic, members, messages }: View) {
		if (!opened) {
			// A guest has only a placeholder topic until the host lets them in.
			if (phase !== "live" && !messages.length) return;
			post(topic);
			opened = true;
		}
		// Sequence starts at one, without gaps.
		for (const { seq, author, kind, text } of messages.slice(posted)) {
			post(text, seat(members.find(m => m.id === author)!, kind));
			posted = seq;
		}
	}

	function scroll(data: string) {
		const key = PAGE_KEY.exec(data)?.[1];
		if (!key || !lastTop || shown?.menuOpen) return;
		const next = Math.max(0, (topRow ?? lastTop) + (key === "5" ? -page : page));
		topRow = next < lastTop ? next : undefined;
		repaint();
		return { consume: true };
	}

	function draw(width: number, screen: number): string[] {
		if (!shown) return [];
		const { view, aside, enabled, privateLines, whispering } = shown;
		const { phase } = view;
		const live = phase === "live";
		const self = view.members.find(m => m.id === view.self)!;
		const me = seat(self, "human");
		const agent = seat(self, "agent");

		const presence = live ? [
			...view.members.filter(m => view.offline?.includes(m.id)).map(m => `${m.human} is away`),
			...view.typing.filter(name => name !== me.name).map(name => `${name} is typing`),
		].join(" · ") : "";
		const notes = presence ? wrap(presence, width - 4).map(row => inset(dim(row))) : [];

		const state: Part = live ? [enabled ? `F9 Pause ${agent.name}` : `${agent.name} paused`, dim]
			: [{ lobby: "Not started yet", offline: "Offline", ended: "Meeting ended" }[phase], text => ink(222, text)];
		const footer = flow(aside ? [[`Only ${agent.name}`, label(agent)], ["F8 Room", dim], state]
			: live ? [["Everyone", label(me)], ["F8 Whisper", dim], state] : [state], width - 2);

		const thread: string[] = [];
		const marks: string[] = [];
		if (aside) {
			const heading = flow([["Private", strong], [me.name, label(me)], ["·", dim, " "], [agent.name, label(agent), " "]], width - 2);
			const rows = privateLines.flatMap(({ from, text }, i) =>
				[...(i ? [""] : []), ...bubble(from === me.name ? me : agent, text, width)]);
			// Leave room for the composer, and for every row here that a narrow screen adds.
			const height = Math.max(2, screen - 10 - heading.length - notes.length - footer.length);
			page = height - 1;
			lastTop = Math.max(0, rows.length - height);
			if (topRow !== undefined && topRow >= lastTop) topRow = undefined;
			const first = topRow ?? lastTop;
			if (first > 0) marks.push("PgUp earlier");
			if (first < lastTop) marks.push("PgDn newer");
			thread.push(ink(colors[agent.color], "─".repeat(width)), ...heading, ...rows.slice(first, first + height));
			if (!rows.length) thread.push(...wrap("What we discuss can guide my next reply. Only you see this thread.", width - 4).map(row => inset(dim(row))));
			if (whispering) thread.push(...wrap(`${agent.name} is thinking…`, width - 4).map(row => inset(dim(row))));
		}
		const caption = marks.length ? [`── ${marks.join(" ─ ")} `, `─ ${marks.map(mark => mark.split(" ")[0]).join(" ")} `]
			.find(text => cells(text) <= width) ?? "" : "";
		return [...thread, ...notes, dim(caption + "─".repeat(width - cells(caption))), ...footer];
	}

	function hide() {
		unlisten();
		unlisten = () => {};
		shown = undefined;
		topRow = undefined;
		ui.setWidget(ROOM, undefined);
	}

	return {
		hide,
		update(view, opts) {
			// Room messages must not land in another OMP session's transcript.
			if (closed || ctx.sessionManager.getSessionId() !== sessionId) return;
			publish(view);
			if (opts.aside !== shown?.aside) {
				topRow = undefined;
				lastTop = 0;
			}
			shown = { ...opts, view };
			// Reloading the same OMP session drops widgets and listeners, so set both every time.
			unlisten();
			unlisten = opts.aside ? ui.onTerminalInput(scroll) : () => {};
			ui.setWidget(ROOM, host => {
				repaint = () => host.requestRender();
				return { render: width => draw(width, host.size().rows) };
			});
		},
		close() {
			if (closed) return;
			closed = true;
			hide();
		},
	};
}
