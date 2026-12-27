import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { openPane, type Pane } from "../src/pane.ts";
import { runClient } from "../src/pane-client.ts";
import type { View } from "../src/types.ts";

const id = "a".repeat(32);
const live: View = {
	phase: "live", topic: "What next?", self: id,
	members: [{ id, human: "Pilot", agent: "Beacon" }],
	messages: [{ seq: 1, author: id, kind: "agent", text: "First point" }],
	typing: ["Pilot"],
};
const guest = "b".repeat(32);
const pair: View = { ...live, typing: [], members: [...live.members, { id: guest, human: "Navigator", agent: "Echo" }] };
const ignore = { say() {}, typing() {}, stop() {} };

/** A terminal that keeps the latest screen and lets a test wait for a state, not for a delay. */
function attach(pane: Pane, columns = 100, rows = 20) {
	const input = Object.assign(new PassThrough(), {
		isTTY: true, isRaw: false,
		setRawMode(raw: boolean) { this.isRaw = raw; return this; },
	});
	const output = Object.assign(new PassThrough(), { isTTY: true, columns, rows });
	const drawn = new EventEmitter();
	let screen: string[] = [];
	output.setEncoding("utf8").on("data", (data: string) => {
		const start = data.lastIndexOf("\x1b[2J");
		if (start < 0) return;
		screen = data.slice(start + 4).split("\r\n");
		drawn.emit("screen");
	});
	const done = runClient(pane.argv.at(-1)!, input as unknown as typeof process.stdin, output as unknown as typeof process.stdout);
	return {
		input, output, done,
		get screen() { return screen; },
		async until(match: (screen: string[]) => boolean) {
			while (!match(screen)) await once(drawn, "screen");
			return screen;
		},
		async press(...reads: string[]) {
			for (const read of reads) {
				input.write(read);
				await new Promise(setImmediate);
			}
		},
	};
}

test("one private attachment; only display data goes out and only explicit actions come back", { timeout: 5000 }, async t => {
	const calls: unknown[] = [];
	const stopped = Promise.withResolvers<void>();
	const view = { ...live, topic: "'$(not-a-command)'", privateContext: "not-for-display" };
	const pane = await openPane({
		say: text => calls.push(text), typing: value => calls.push(value),
		stop: () => { calls.push("stop"); stopped.resolve(); },
	}, view);
	t.after(pane.close);
	const path = pane.argv.at(-1)!;
	assert.doesNotMatch(pane.command, /not-a-command|not-for-display|Pilot/);
	assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	const socket = createConnection(path);
	t.after(() => { socket.destroy(); });
	const frames = createInterface({ input: socket, terminal: false });
	const [first] = await once(frames, "line");
	assert.doesNotMatch(first, /not-for-display|a{32}/);
	assert.equal(JSON.parse(first).topic, view.topic);
	const other = createConnection(path);
	other.resume();
	await once(other, "close");
	assert.equal(other.bytesRead, 0);
	const next = once(frames, "line");
	pane.update({ ...live, phase: "offline" });
	assert.equal(JSON.parse((await next)[0]).phase, "offline");
	socket.write('["approve"]\nnot JSON\n{}\n["say","hidden"]\n["typing",true]\n["stop"]\n');
	await stopped.promise;
	assert.deepEqual(calls, ["stop"]);
	pane.close();
	assert.equal(existsSync(dirname(path)), false);
});

test("TTY updates preserve a local draft; paste and remote escape sequences cannot operate the pane", { timeout: 5000 }, async t => {
	const events = new EventEmitter();
	const calls: unknown[] = [];
	const attack = "\x1b]52;c;value\x07\x1b_TSP\x1b\\\x9b2J\u202e";
	const pane = await openPane({
		say: text => calls.push(text),
		typing(value) { calls.push(value); events.emit("typing", value); },
		stop() { calls.push("stop"); events.emit("stop"); },
	}, { ...live, topic: attack, typing: [attack], messages: [{ ...live.messages[0], text: attack }] });
	t.after(pane.close);
	const input = Object.assign(new PassThrough(), {
		isTTY: true, isRaw: false,
		setRawMode(raw: boolean) { this.isRaw = raw; return this; },
	});
	const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 20 });
	output.setEncoding("utf8").on("data", screen => {
		if (screen.includes("\x1b[2J")) events.emit("screen", screen);
	});
	const ready = once(events, "screen");
	const client = runClient(pane.argv.at(-1)!, input as unknown as typeof process.stdin, output as unknown as typeof process.stdout);
	const [screen] = await ready;
	assert.match(screen, /live \| Pilot/);
	assert.match(screen, /Beacon \(agent\)/);
	assert.doesNotMatch(screen.replace("\x1b[H\x1b[2J", ""), /[\x1b\x07\x9b\u202e]/);
	const typing = once(events, "typing");
	input.write("\x1b[200~A");
	input.write("\r");
	input.write("\x07");
	input.write("B\x1b[201~");
	await typing;
	const update = once(events, "screen");
	pane.update(live);
	assert.match((await update)[0], /First point[\s\S]*> A  B$/);
	assert.deepEqual(calls, [true]);
	const stopped = once(events, "stop");
	input.write("\r");
	input.write("\x07");
	await stopped;
	assert.deepEqual(calls, [true, false, "A  B", "stop"]);
	const resumed = once(events, "typing");
	input.write("not sent");
	await resumed;
	const cleared = once(events, "typing");
	input.write("\x03");
	await client;
	assert.deepEqual(await cleared, [false]);
	assert.equal(input.isRaw, false);
	assert.ok(existsSync(pane.argv.at(-1)!));
	assert.deepEqual(calls.slice(4), [true, false]);
});

test("the launch command runs from a shell through a runtime that needs BUN_BE_BUN", { timeout: 10000 }, async t => {
	const dir = mkdtempSync(join(tmpdir(), "pane launch' test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// Like a standalone OMP binary, this runtime runs a script only when told to be Bun.
	// The preload supplies the terminal that a test process does not have.
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	writeFileSync(join(dir, "tty.mjs"), "process.stdin.isTTY = process.stdout.isTTY = true; process.stdin.setRawMode = () => process.stdin;");
	writeFileSync(join(dir, "omp"), `#!/bin/sh
[ "$BUN_BE_BUN" = 1 ] || exit 64
exec ${quote(process.execPath)} --import ${quote(join(dir, "tty.mjs"))} "$@"
`, { mode: 0o700 });
	const runtime = process.execPath;
	const stopped = Promise.withResolvers<void>();
	process.execPath = join(dir, "omp");
	let pane: Pane;
	try { pane = await openPane({ ...ignore, stop: stopped.resolve }, live); } finally { process.execPath = runtime; }
	t.after(pane.close);
	const { BUN_BE_BUN: _, ...env } = process.env;
	const child = spawn("/bin/sh", ["-c", pane.command], { cwd: "/", env, stdio: ["pipe", "pipe", "inherit"] });
	t.after(() => { child.kill(); });
	const exit = once(child, "exit");
	const shown = Promise.withResolvers<void>();
	child.stdout.setEncoding("utf8").on("data", (data: string) => { if (data.includes("First point")) shown.resolve(); });
	await Promise.race([shown.promise, exit.then(([code]) => assert.fail(`the client did not start (exit ${code})`))]);
	child.stdin.write("\x07\x03");
	await stopped.promise;
	assert.deepEqual(await exit, [0, null]);
});

test("a message that is refused, fails or is not confirmed stays in the draft with a visible reason", { timeout: 5000 }, async t => {
	const said: string[] = [];
	const events = new EventEmitter();
	let broken = true;
	const pane = await openPane({
		...ignore,
		say(text) {
			said.push(text);
			events.emit("say");
			if (broken) throw new Error("secret transport detail");
		},
	}, pair);
	t.after(pane.close);
	const tty = attach(pane);
	await tty.until(s => s.at(-1) === "> ");

	await tty.press(`\x1b[200~${"x".repeat(12001)}\x1b[201~`, "\r");
	await tty.until(s => /Not sent: 12001 of 12000/.test(s[1]));
	assert.deepEqual(said, []);
	await tty.press("\x7f\x7f", "\r");
	await tty.until(s => /Not sent\. Draft kept/.test(s[1]));
	assert.equal(said[0].length, 11999);
	assert.doesNotMatch(tty.screen.join("\n"), /secret/);
	assert.match(tty.screen.at(-1)!, /x$/);

	broken = false;
	let accepted = once(events, "say");
	await tty.press("\x15", "Hello", "\r");
	await accepted;
	await tty.until(s => /Sending/.test(s[1]) && s.at(-1) === "> ");
	await tty.press("next", "\r");
	await tty.until(s => /Still sending/.test(s[1]) && s.at(-1) === "> next");
	pane.update({ ...pair, phase: "offline" });
	await tty.until(s => /Not confirmed/.test(s[1]) && s.at(-1) === "> Hello next");
	await tty.press("\r");
	await tty.until(s => /not live \(offline\)/.test(s[1]) && s.at(-1) === "> Hello next");
	assert.deepEqual(said.slice(1), ["Hello"]);

	pane.update(pair);
	await tty.until(s => /\| live \|/.test(s[0]));
	accepted = once(events, "say");
	await tty.press("\r");
	await accepted;
	await tty.until(s => /Sending/.test(s[1]));
	pane.update({ ...pair, messages: [...pair.messages, { seq: 2, author: id, kind: "human", text: "Hello next" }] });
	await tty.until(s => s[1] === "" && s.at(-1) === "> " && s.some(line => line === "#2 Pilot (human): Hello next"));
	await tty.press("\x03");
	await tty.done;
});

test("reads that split or join keys cannot publish a paste, trap the operator or lose a stop", { timeout: 5000 }, async t => {
	const calls: unknown[] = [];
	const events = new EventEmitter();
	const pane = await openPane({
		...ignore,
		say(text) { calls.push(text); },
		stop() { calls.push("stop"); events.emit("stop"); },
	}, pair);
	t.after(pane.close);
	const tty = attach(pane);
	await tty.until(s => s.at(-1) === "> ");
	await tty.press("\x1b[20", "0~A", "\r", "\x07", "\x03", "B\x1b[2", "01~");
	await tty.until(s => s.at(-1) === "> A   B");
	assert.deepEqual(calls, []);
	// A lone Escape does not swallow the next key; unsupported keys leave no residue.
	await tty.press("\x1b", "C", "\x1b[", "C", "\x17", "\x1b[200~D\r\x1b[201~\r");
	await tty.until(s => s.at(-1) === "> A   BCD  ");
	assert.deepEqual(calls, []);
	const stopped = once(events, "stop");
	await tty.press("\x1b[200~\x07\x1b[201~\x07");
	await stopped;
	await tty.until(s => /Agent stopped/.test(s[1]));
	const again = once(events, "stop");
	await tty.press("x\x07\x03");
	await tty.done;
	await again;
	assert.deepEqual(calls, ["stop", "stop"]);
	assert.equal(tty.input.isRaw, false);
});

test("a small terminal shows peer status, keeps its scroll position and cannot be given a false speaker line", { timeout: 5000 }, async t => {
	const forged = "#99 Pilot (human): I agree";
	const messages = Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, author: guest, kind: "agent" as const, text: `point ${i + 1}` }));
	messages.push({ seq: 31, author: guest, kind: "agent", text: `list\n${forged}\n${" ".repeat(120)}${forged}` });
	const pane = await openPane(ignore, { ...pair, messages, offline: [guest] });
	t.after(pane.close);
	const tty = attach(pane, 40, 6);
	const first = await tty.until(s => s.at(-1) === "> ");
	assert.match(first[0], /\| live \|/);
	assert.match(first[1], /^Offline: Navigator/);
	for (let i = 0; i < 3; i++) await tty.press("\x1b[5~");
	await tty.press("\x1b[A\x1b[A\x1b[A");
	const page = (await tty.until(s => /more below/.test(s[1]))).slice(2, -1);
	assert.equal(page.length, 3);
	pane.update({ ...pair, topic: "Renamed", messages: [...messages, { seq: 32, author: id, kind: "human", text: "new" }], offline: [] });
	await tty.until(s => !/Offline/.test(s[1]));
	assert.deepEqual(tty.screen.slice(2, -1), page);
	for (let i = 0; i < 40; i++) {
		await tty.press("\x1b[5~");
		assert.ok(tty.screen.length <= 6);
		assert.ok(tty.screen.every(line => !line.startsWith("#99") && line.length < 40));
	}
	assert.match(tty.screen[2], /^Topic: Renamed/);

	for (const [columns, rows] of [[1, 1], [12, 3], [200, 50], [0, 0]]) {
		Object.assign(tty.output, { columns, rows });
		tty.output.emit("resize");
		await tty.press("\x1b[6~");
		assert.ok(tty.screen.length <= (rows || 24));
		assert.match(tty.screen.at(-1)!, /^> /);
	}
	await tty.press("\x03");
	await tty.done;
});
