import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { PaneFrame, PaneReply } from "./pane.ts";

const PASTE = "\x1b[200~";
const PASTE_END = "\x1b[201~";
// Well above one message, so an oversized paste stays editable without an unbounded redraw.
const MAX_DRAFT = 100_000;
const HELP = "Enter: PUBLIC  ^G: stop agent  ^C: close pane  ^U: clear  PgUp/PgDn/arrows: scroll";

// Meeting content is data, never terminal instructions (including C1 OSC and Tern APC).
function plain(value: string) {
	return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

// Conservatively allow two cells for non-ASCII characters without splitting surrogate pairs.
// Continuation rows are indented: message text cannot imitate another speaker's label.
function wrap(text: string, width: number) {
	const indent = width > 8 ? "  " : "";
	const lines: string[] = [];
	for (const part of text.split("\n")) {
		let line = lines.length ? indent : "";
		let cells = line.length;
		for (const char of plain(part)) {
			const size = char < "\x7f" ? 1 : 2;
			if (cells + size > width) {
				lines.push(line);
				line = indent;
				cells = indent.length;
			}
			line += char;
			cells += size;
		}
		lines.push(line);
	}
	return lines;
}

export async function runClient(path: string, input = process.stdin, output = process.stdout) {
	if (!input.isTTY || !output.isTTY) throw new Error("Interactive terminal required");
	// Reject stale launch commands pointing at a replacement socket owned by another user.
	if (!/^\/tmp\/switchboard-[\w-]+\/pane$/.test(path)) throw new Error("Invalid pane path");
	const dir = lstatSync(dirname(path));
	const file = lstatSync(path);
	const uid = process.getuid!();
	if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700 ||
		!file.isSocket() || file.uid !== uid || (file.mode & 0o777) !== 0o600) {
		throw new Error("Not a private socket");
	}

	const socket = createConnection(path);
	const frames = createInterface({ input: socket, terminal: false });
	let view: PaneFrame | undefined;
	let transcript: string[] = [];
	let scroll = 0;
	let draft = "";
	let sending = "";
	let notice = "";
	let paste = false;
	let held = "";
	let lastTyping = 0;
	let width = 0;
	let height = 0;
	let total = 0;
	let measured = 0;
	function render() {
		if (!view) return;
		const rows = output.rows || 24;
		// The prompt, the newest text and errors matter most when there is little space.
		const bars = rows > 6 ? 3 : rows > 3 ? 2 : rows === 3 || notice ? 1 : 0;
		height = Math.max(0, rows - bars - 1);
		const prompt = wrap(`> ${draft}`, width);
		const last = prompt.pop();
		const lines = [...transcript, ...prompt];
		// Keep a scrolled page in place while text arrives or the terminal is resized.
		if (scroll) scroll = measured === width ? scroll + lines.length - total : Math.round(scroll * lines.length / total);
		scroll = Math.min(Math.max(0, scroll), Math.max(0, lines.length - height));
		total = lines.length;
		measured = width;
		const end = lines.length - scroll;
		const page = lines.slice(Math.max(0, end - height), end);
		const status = [
			notice || (sending && "Sending..."),
			view.offline && `Offline: ${view.offline}`,
			scroll && `${scroll} more below`,
			view.typing && `Typing: ${view.typing}`,
		].filter(Boolean).join(" | ");
		const chrome = [`${view.title} | ${view.topic}`, status, HELP];
		const shown = (bars === 1 ? [status] : chrome.slice(0, bars)).map(s => wrap(s, width)[0]);
		output.write("\x1b[H\x1b[2J" + [...shown, ...page, last].join("\r\n"));
	}
	function layout() {
		if (!view) return;
		width = Math.max(2, (output.columns || 80) - 1);
		transcript = [`Topic: ${view.topic}`, `Here: ${view.people}`, ...view.lines].flatMap(s => wrap(s, width));
		render();
	}
	function close() {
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
		notice = error ?? (op === "stop" ? "Agent stopped." : "");
		render();
	}
	function insert(text: string) {
		const room = Math.max(0, MAX_DRAFT - draft.length);
		if (text.length > room) notice = `Draft full (${MAX_DRAFT} characters). The rest was dropped.`;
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
		if (!paste) notice = "";
		if (pasting) {
			paste = data.lastIndexOf(PASTE) > data.lastIndexOf(PASTE_END) || (paste && !data.includes(PASTE_END));
			insert(data.replaceAll(PASTE, "").replaceAll(PASTE_END, ""));
		} else if (data === "\x15") draft = "";
		else if (/^[\x7f\b]+$/.test(data)) draft = [...draft].slice(0, -data.length).join("");
		else if (data === "\r" || data === "\n") {
			if (sending) notice = "Still sending the previous message. Draft kept.";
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
		render();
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
		if (!view) throw new Error("Pane already attached");
	} finally {
		socket.destroySoon();
		if (view) {
			process.off("SIGTERM", close).off("SIGINT", close).off("SIGHUP", close);
			output.off("resize", layout);
			input.off("data", receive).off("end", close);
			input.setRawMode(false);
			input.pause();
			output.write("\x1b[?2004l\x1b[?1049l");
		}
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	runClient(process.argv[2]).catch(() => {
		console.error("Cannot open Switchboard. Use a fresh command in one interactive terminal on the same host and account.");
		process.exitCode = 1;
	});
}
