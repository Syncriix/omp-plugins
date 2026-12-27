import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { PaneFrame, PaneReply } from "./pane.ts";
import type { Kind } from "./types.ts";

const PASTE = "\x1b[200~";
const PASTE_END = "\x1b[201~";
// Well above one message, so an oversized paste stays editable without an unbounded redraw.
const MAX_DRAFT = 100_000;
// Longer rows are hard to read, so a wide terminal keeps one calm column.
const MAX_WIDTH = 100;
// From this height there is room for space between messages.
const ROOMY = 14;

// Theme colors only. The accent marks what is live or yours, and a warning asks the operator
// to act. Bold text is a person or a state. The words say all of it again for plain mode.
const STYLES = { quiet: "2", strong: "1", accent: "1;36", yours: "36", warn: "1;33" };
type Style = keyof typeof STYLES;

// ● live · ○ waiting or local · ▲ needs you · ✕ problem. A mark never stands without words.
const PHASES = {
	live: {
		mark: "●", style: "accent", state: "Live", enter: "Enter sends to everyone",
		empty: "Nobody has spoken yet.", step: "Write a message below, then press Enter.",
	},
	lobby: {
		mark: "○", style: "quiet", state: "Not started", enter: "Enter sends nothing yet",
		empty: "The meeting has not started yet.", step: "The host starts it. You can write a draft now.",
	},
	offline: {
		mark: "✕", style: "warn", state: "Not connected", enter: "Enter keeps your draft",
		empty: "No messages yet.", step: "",
	},
	ended: {
		mark: "○", style: "quiet", state: "Meeting ended", enter: "Nothing more can be sent",
		empty: "Nobody spoke in this meeting.", step: "",
	},
} as const;
const KEYS = [["^G", "stop agent"], ["^C", "close pane"], ["^U", "clear draft"], ["PgUp", "scroll"]];
const names = new Intl.ListFormat("en");

const STALE = "This pane command does not work here. The meeting may be closed, or the command may be from another host or account. In OMP, run /switchboard pane and use the new command.";

// The role comes from the local roster and always leads. The name after it is only a
// label that its owner chose, so a guest named "YOU" still reads "HUMAN  YOU".
function role(kind: Kind, self: boolean): [label: string, style?: Style] {
	if (self) return kind === "human" ? ["YOU", "accent"] : ["YOUR AGENT", "yours"];
	return kind === "human" ? ["HUMAN", "strong"] : ["AGENT"];
}

// Meeting content is data, never terminal instructions (including C1 OSC and Tern APC).
function plain(value: string) {
	return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

// Scripts below U+1100, common punctuation, rules and our marks use one cell. Allow two for
// everything else: a row that is too short is harmless, one that is too long breaks the page.
function cells(text: string) {
	let total = 0;
	for (const char of text) {
		total += char < "\u1100" || (char >= "\u2010" && char <= "\u2027") || "─●○▲✕".includes(char) ? 1 : 2;
	}
	return total;
}

function fit(text: string, width: number) {
	const value = plain(text);
	if (cells(value) <= width) return value;
	if (width < 1) return "";
	let row = "";
	let used = 1;
	for (const char of value) {
		used += cells(char);
		if (used > width) break;
		row += char;
	}
	return `${row.trimEnd()}…`;
}

// Wrap at spaces, or inside a word longer than a row, without splitting surrogate pairs.
// Later rows are indented: message text cannot imitate a speaker heading.
function wrap(text: string, width: number, first = "", rest = "  ") {
	const indent = width <= 8 ? "" : rest.length * 2 > width ? "  " : rest;
	const rows: string[] = [];
	let lead = first;
	for (const part of text.split("\n")) {
		let row = "";
		let used = lead.length;
		function flush(length: number) {
			rows.push(lead + row.slice(0, length));
			row = row.slice(length);
			lead = indent;
			used = lead.length + cells(row);
		}
		for (const char of plain(part)) {
			const size = cells(char);
			if (char === " " && row && used + size > width) {
				flush(row.length);
				continue;
			}
			while (used + size > width && (row || lead.length > indent.length)) {
				const words = row.lastIndexOf(" ") + 1;
				flush(row.slice(0, words).trim() ? words : row.length);
			}
			row += char;
			used += size;
		}
		flush(row.length);
	}
	return rows;
}

/** The most complete audience that fits on one row, this operator first. */
function audience(members: PaneFrame["members"], width: number): [text: string, complete: boolean] {
	const me = members.find(m => m.self);
	const others = members.filter(m => !m.self);
	const human = (m: typeof others[number]) => m.human + (m.offline ? " (away)" : "");
	const away = others.filter(m => m.offline).length;
	const pairs = (word: string) => [
		`You: ${me?.human} + ${word}${me?.agent}`,
		...others.length ? others.map(m => `${human(m)} + ${word}${m.agent}`) : ["nobody else yet"],
	].join(" · ");
	const forms = [
		pairs("agent "), pairs(""), `${["You", ...others.map(human)].join(", ")} + agents`,
		`${members.length} people + agents${away ? `, ${away} away` : ""}`,
	].map(plain);
	const at = forms.findIndex(s => cells(s) <= width);
	return [at < 0 ? fit(forms.at(-1)!, width) : forms[at], at === 0 || at === 1];
}

const colorful = () => !process.env.NO_COLOR && process.env.TERM !== "dumb";

/** Errors without a system `code` have text for the operator. */
export async function runClient(path: string, input = process.stdin, output = process.stdout, styled = colorful()) {
	if (!input.isTTY || !output.isTTY) throw new Error("Switchboard needs an interactive terminal. Run the command directly in a terminal split.");
	// Reject stale launch commands pointing at a replacement socket owned by another user.
	if (!/^\/tmp\/switchboard-[\w-]+\/pane$/.test(path)) throw new Error(STALE);
	const dir = lstatSync(dirname(path));
	const file = lstatSync(path);
	const uid = process.getuid!();
	if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700 ||
		!file.isSocket() || file.uid !== uid || (file.mode & 0o777) !== 0o600) {
		throw new Error(STALE);
	}

	const socket = createConnection(path);
	const frames = createInterface({ input: socket, terminal: false });
	let view: PaneFrame | undefined;
	let transcript: string[] = [];
	let scroll = 0;
	let draft = "";
	let sending = "";
	let notice = "";
	let failed = false;
	let closing = false;
	let paste = false;
	let held = "";
	let lastTyping = 0;
	let width = 0;
	let height = 0;
	let total = 0;
	let measured = "";
	// Style only text that has passed through plain(), fit() or wrap().
	const tint = (style: Style | undefined, text: string) => styled && style && text ? `\x1b[${STYLES[style]}m${text}\x1b[0m` : text;
	function note(text: string, error = true) {
		notice = text;
		failed = error;
	}

	function speech(kind: Kind, self: boolean, name: string, owner: string, tag: string, text: string) {
		const [label, style] = role(kind, self);
		const whose = kind === "agent" && !self && owner ? ` · with ${owner}` : "";
		// Wrap a long name. A cut one could pass for somebody else's.
		const room = width - tag.length - 2;
		const [top, ...more] = wrap(`${label}  ${name}${whose}`, room < 16 ? width : room, "", "    ");
		const end = room < 16 ? "" : " ".repeat(width - cells(top) - tag.length) + tint("quiet", tag);
		return [tint(style, top) + end, ...more.map(s => tint(style, s)), ...wrap(text, width, "  ")];
	}
	/** One state and one next step. The facts give way when the pane is small. */
	function welcome({ phase, agent }: PaneFrame, room: number) {
		const { empty, step } = PHASES[phase];
		const top = [...wrap(empty, width, "  ").map(s => tint("strong", s)), ...step ? wrap(step, width, "  ") : []];
		if (!step) return top;
		const facts = [
			["Public", "Everyone here reads what you send. Anyone away gets it on return."],
			["Private", "Your draft. Others only see you typing."],
			["Agent", agent === "off" ? "Speaks only after you run /switchboard enable in OMP. ^G stops it at once."
				: "Can speak at any time. ^G stops it."],
		].flatMap(([label, text]) => {
			const first = `  ${label.padEnd(9)}`;
			const [head, ...more] = wrap(text, width, first, " ".repeat(first.length));
			return [tint("strong", first) + tint("quiet", head.slice(first.length)), ...more.map(s => tint("quiet", s))];
		});
		return top.length + 1 + facts.length > room ? top : [...top, "", ...facts];
	}
	function title({ phase, topic }: PaneFrame) {
		const { mark, style, state } = PHASES[phase];
		const words = fit(state, width - 2);
		const rest = width - 2 - cells(words);
		return `${tint(style, mark)} ${tint(style === "warn" ? style : "strong", words)}${rest > 4 ? fit(` · ${topic}`, rest) : ""}`;
	}
	/** Errors wrap in full. Otherwise one row holds the next step or the state of the agent. */
	function status({ phase, members, messages, typing, agent }: PaneFrame) {
		const rows = notice ? wrap(`${failed ? "✕" : "○"} ${notice}`, width).map(s => tint(failed ? "warn" : "strong", s)) : [];
		const parts: [Style | undefined, string][] = [];
		if (!notice) {
			if (phase === "offline") parts.push(["warn", "▲ Run /switchboard reconnect in OMP"]);
			else if (sending) parts.push(["strong", "○ Sending, not confirmed yet"]);
			else if (phase === "ended") parts.push(["quiet", messages.length ? "○ Text kept until /switchboard leave" : "○ Nobody can speak here any more"]);
			if (agent !== "off") parts.push(["yours", `● Your agent is ${agent}`]);
			else if (!parts.length) parts.push(["quiet", "○ Your agent is off"]);
		}
		if (scroll) parts.push(["strong", `${scroll} more below`]);
		const away = members.filter(m => m.offline && !m.self).map(m => m.human);
		// A short pane has no people row.
		if (away.length && !notice && (output.rows || 24) < 10) parts.push(["quiet", `${names.format(away)} ${away.length > 1 ? "are" : "is"} away`]);
		if (typing.length && !notice) parts.push(["quiet", `${names.format(typing)} ${typing.length > 1 ? "are" : "is"} typing`]);
		let row = "";
		let room = width;
		for (const [style, value] of parts) {
			const gap = row ? 3 : 0;
			// A few cells of a phrase say nothing. Leave it out.
			if (row && room - gap < Math.min(16, cells(plain(value)))) continue;
			const text = fit(value, room - gap);
			room -= gap + cells(text);
			row += (gap ? tint("quiet", " · ") : "") + tint(style, text);
		}
		return row || !rows.length ? [...rows, row] : rows;
	}
	/** Where Enter goes, then how to stop. This row stays on screen at every scroll position. */
	function footer({ phase }: PaneFrame) {
		const enter = fit(PHASES[phase].enter, width);
		let row = tint(phase === "live" ? "accent" : "quiet", enter);
		let room = width - cells(enter);
		for (const [key, label] of phase === "ended" ? KEYS.slice(1) : KEYS) {
			room -= key.length + label.length + 3;
			if (room < 0) break;
			row += `  ${key} ${tint("quiet", label)}`;
		}
		return row;
	}

	function render() {
		if (!view) return;
		const now = view;
		const rows = output.rows || 24;
		const prompt = wrap(draft, width, "> ");
		prompt[0] = tint(now.phase === "live" ? "accent" : "quiet", ">") + prompt[0].slice(1);
		const last = prompt.pop()!;
		const me = now.members.find(m => m.self);
		const pending = sending ? [
			...rows >= ROOMY && transcript.length ? [""] : [],
			...speech("human", true, me?.human ?? "", "", "sending", sending.trim()),
		] : [];
		const said = transcript.length + pending.length;
		const lines = [...transcript, ...pending, ...prompt];
		// Keep a scrolled page in place while text arrives or the terminal is resized.
		const shape = `${width} ${rows >= ROOMY}`;
		if (scroll) scroll = measured === shape ? scroll + lines.length - total : Math.round(scroll * lines.length / total);
		scroll = Math.max(0, scroll);
		total = lines.length;
		measured = shape;
		// The draft, its destination, the newest text and errors matter most when there is little space.
		const head = [
			...rows > 6 ? [title(now)] : [],
			...rows > 9 ? [tint("quiet", audience(now.members, width)[0])] : [],
			...rows >= ROOMY ? [""] : [],
		];
		const rule = rows > 9 ? [tint("quiet", `── Private draft ${"─".repeat(MAX_WIDTH)}`.slice(0, width))] : [];
		const foot = rows < 2 ? [] : [rows < 4 && notice ? status(now)[0] : footer(now)];
		let notes: string[] = [];
		function measure() {
			notes = rows < 4 ? [] : status(now).slice(0, Math.max(1, Math.floor(rows / 3)));
			if (rows >= ROOMY) notes.unshift("");
			height = Math.max(0, rows - head.length - notes.length - rule.length - foot.length - 1);
		}
		measure();
		if (scroll > Math.max(0, lines.length - height)) {
			scroll = Math.max(0, lines.length - height);
			measure(); // The status row tells how far the page is scrolled.
		}
		const end = lines.length - scroll;
		const start = Math.max(0, end - height);
		const page = lines.slice(start, end);
		// A long draft scrolls with the transcript, but the rule always separates the two.
		const split = Math.min(Math.max(0, said - start), page.length);
		const screen = [
			...head, ...page.slice(0, split), ...Array<string>(height - page.length).fill(""),
			...notes, ...rule, ...page.slice(split), last,
		];
		// Overwrite in place, because clearing first would flicker on every key. The cursor
		// returns to the end of the draft, however wide the terminal draws it.
		output.write(`\x1b[H${screen.join("\x1b[K\r\n")}\x1b7${foot.map(s => `\x1b[K\r\n${s}`).join("")}\x1b[J\x1b8`);
	}
	function layout() {
		if (!view) return;
		const rows = output.rows || 24;
		width = Math.min(MAX_WIDTH, Math.max(2, (output.columns || 80) - 1));
		const { phase, topic, members, messages } = view;
		// The header holds what fits. The rest is complete at the top of the transcript.
		const titled = rows > 6 && cells(plain(`● ${PHASES[phase].state} · ${topic}`)) <= width;
		const listed = rows > 9 && audience(members, width)[1];
		const intro = [
			...titled ? [] : wrap(`Topic: ${topic}`, width),
			...listed ? [] : wrap(audience(members, Infinity)[0], width),
		];
		const blocks = messages.map(m => speech(m.kind, m.self, m.name, m.owner, `#${m.seq}`, m.text));
		if (!messages.length && !sending) blocks.push(welcome(view, rows - 8 - (intro.length && intro.length + 1)));
		if (intro.length) blocks.unshift(intro);
		transcript = blocks.flatMap((block, i) => i && rows >= ROOMY ? ["", ...block] : block);
		render();
	}
	function close() {
		closing = true;
		frames.close();
		socket.destroySoon(); // Deliver a stop pressed just before closing.
	}
	const send = (...args: unknown[]) => socket.write(`${JSON.stringify(args)}\n`);
	function answer([op, error]: PaneReply) {
		if (op === "say") {
			if (error) {
				draft = [sending, draft].filter(Boolean).join(" ");
				lastTyping = 0;
			}
			sending = "";
		}
		if (error) note(error);
		else note(op === "stop" ? "Agent stopped. /switchboard enable turns it on." : "", false);
		layout();
	}
	function insert(text: string) {
		const room = Math.max(0, MAX_DRAFT - draft.length);
		if (text.length > room) note(`Draft full (${MAX_DRAFT} characters). The rest was dropped.`);
		draft += plain(text).slice(0, room).replace(/\p{Cs}$/u, "");
	}
	// Only a standalone Enter publishes. In particular, pasted line breaks and control
	// characters become spaces in an unsent draft, not a series of commands. Fast keys can
	// share one read, so ^G and ^C, which only withdraw, act anywhere outside a paste.
	function receive(chunk: string) {
		if (!view || !socket.writable) return;
		// A read can end inside a paste marker or key. Hold that part for the next read,
		// but drop a lone Escape when an ordinary key follows it.
		let data = held + chunk;
		const pasting = paste || data.includes(PASTE);
		if (held && !pasting && !/^\x1b(?:\[[\d;]*[@-~]?|O.?)$/.test(data)) data = chunk;
		held = /\x1b(?:\[[\d;]*|O)?$/.exec(data)?.[0] ?? "";
		data = data.slice(0, data.length - held.length);
		const keys = `${paste ? PASTE : ""}${data}`.replace(/\x1b\[200~[^]*?(?:\x1b\[201~|$)/g, "");
		if (keys.includes("\x07")) send("stop");
		if (keys.includes("\x03")) return close();
		if (!pasting) data = data.replaceAll("\x07", "");
		if (!data) return;
		// Terminals also report the mouse wheel as arrows, often several in one read.
		const moves = data.match(/\x1b(?:\[[56]~|[[O][AB])/g) ?? [];
		if (!pasting && moves.join("") === data) {
			for (const key of moves) scroll += (/[5A]/.test(key) ? 1 : -1) * (key.endsWith("~") ? Math.max(1, height) : 1);
			return render();
		}
		const before = draft;
		const waiting = sending;
		if (!paste) notice = "";
		if (pasting) {
			paste = data.lastIndexOf(PASTE) > data.lastIndexOf(PASTE_END) || (paste && !data.includes(PASTE_END));
			insert(data.replaceAll(PASTE, "").replaceAll(PASTE_END, ""));
		} else if (data === "\x15") draft = "";
		else if (/^[\x7f\b]+$/.test(data)) draft = [...draft].slice(0, -data.length).join("");
		else if (data === "\r" || data === "\n") {
			if (sending) note("Still sending the previous message. Draft kept.", false);
			else if (draft.trim()) {
				sending = draft;
				draft = "";
				scroll = 0;
				send("say", sending);
			}
		} else if (data === "\t" || !/\x1b|^\p{Cc}+$/u.test(data)) insert(data);
		// Renew expiring presence on edits, never on a timer while the operator is away.
		if (view.phase === "live" && before !== draft && (!draft || !before || Date.now() - lastTyping >= 4000)) {
			send("typing", !!draft);
			lastTyping = Date.now();
		}
		if (waiting === sending) render();
		else layout(); // The first message replaces the empty state at once.
	}

	try {
		for await (const line of frames) {
			const next: PaneFrame | PaneReply = JSON.parse(line);
			if (Array.isArray(next)) {
				answer(next);
				continue;
			}
			if (!view) {
				input.setRawMode(true);
				input.setEncoding("utf8");
				input.on("data", receive).on("end", close);
				output.on("resize", layout);
				process.on("SIGTERM", close).on("SIGINT", close).on("SIGHUP", close);
				output.write("\x1b[?1049h\x1b[?2004h");
			}
			view = next;
			layout();
		}
		if (!view) throw new Error("This room is already open in another terminal. Close that pane first.");
	} finally {
		socket.destroySoon();
		if (view) {
			process.off("SIGTERM", close).off("SIGINT", close).off("SIGHUP", close);
			output.off("resize", layout);
			input.off("data", receive).off("end", close);
			input.setRawMode(false);
			input.pause();
			const parting = !closing ? "OMP closed this room." :
				view.phase === "ended" ? "Pane closed. The meeting has ended." :
				"Pane closed. You are still in the meeting, and your agent can speak if it is on.\nRun the same command to come back. To leave, run /switchboard leave in OMP.";
			output.write(`\x1b[?2004l\x1b[?1049l${parting}\n`);
		}
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	runClient(process.argv[2]).catch(error => {
		// System errors can contain local paths. Show only our own text.
		console.error(error instanceof Error && !("code" in error) ? error.message : STALE);
		process.exitCode = 1;
	});
}
