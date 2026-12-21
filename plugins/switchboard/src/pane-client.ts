import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { PaneFrame } from "./pane.ts";

// Meeting content is data, never terminal instructions (including C1 OSC and Tern APC).
function plain(value: string) {
	return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

// Conservatively allow two cells for non-ASCII characters without splitting surrogate pairs.
function wrap(text: string, width: number) {
	const lines: string[] = [];
	let cells = 0;
	let line = "";
	for (const char of plain(text)) {
		const size = char < "\x7f" ? 1 : 2;
		if (cells + size > width) {
			lines.push(line);
			line = "";
			cells = 0;
		}
		line += char;
		cells += size;
	}
	return [...lines, line];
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
	let paste = false;
	let lastTyping = 0;
	let width = 0;
	let height = 0;
	function render() {
		if (!view) return;
		const header = wrap(`${view.title} | ${view.topic}`, width)[0];
		const status = wrap(view.typing ? `Typing: ${view.typing}` : "", width)[0];
		const help = "^G stop agent  ^C close  PgUp/Dn  ^U clear  Enter speak";
		const prompt = wrap(`> ${draft}`, width);
		const last = prompt.pop();
		const rows = prompt.length ? [...transcript, ...prompt] : transcript;
		scroll = Math.min(Math.max(0, scroll), Math.max(0, rows.length - height));
		const end = rows.length - scroll;
		const page = rows.slice(Math.max(0, end - height), end);
		output.write("\x1b[H\x1b[2J" + [header, status, help.slice(0, width), ...page, last].join("\r\n"));
	}
	function layout() {
		if (!view) return;
		width = Math.max(2, output.columns - 1);
		height = Math.max(1, output.rows - 4);
		transcript = [`Topic: ${view.topic}`, `Here: ${view.people}`, ...view.lines].flatMap(s => wrap(s, width));
		render();
	}
	function close() {
		frames.close();
		socket.destroy();
	}
	const send = (...args: unknown[]) => socket.write(`${JSON.stringify(args)}\n`);
	// Only a standalone key operates the pane. In particular, pasted line breaks and
	// control characters become spaces in an unsent draft, not a series of commands.
	function receive(chunk: string) {
		if (!view || socket.destroyed) return;
		const before = draft;
		if (paste || chunk.includes("\x1b[200~")) {
			paste = !chunk.includes("\x1b[201~");
			draft += plain(chunk.replace(/\x1b\[20[01]~/g, ""));
		} else if (chunk === "\x03") return close();
		else if (chunk === "\x07") send("stop");
		else if (chunk === "\x15") draft = "";
		else if (chunk === "\x1b[5~") scroll += height;
		else if (chunk === "\x1b[6~") scroll -= height;
		else if (chunk === "\x7f" || chunk === "\b") draft = draft.replace(/.$/u, "");
		else if (chunk === "\r" || chunk === "\n") {
			if (view.phase === "live" && draft.trim()) {
				send("say", draft);
				draft = "";
				scroll = 0;
			}
		} else if (!chunk.includes("\x1b")) draft += plain(chunk);
		// Renew expiring presence on edits, never on a timer while the operator is away.
		if (view.phase === "live" && before !== draft && (!draft || !before || Date.now() - lastTyping >= 4000)) {
			send("typing", !!draft);
			lastTyping = Date.now();
		}
		render();
	}

	try {
		for await (const line of frames) {
			const next: PaneFrame = JSON.parse(line);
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
		socket.destroy();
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
