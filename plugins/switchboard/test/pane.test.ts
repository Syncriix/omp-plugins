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
function attach(pane: Pane, columns = 100, rows = 20, styled = false) {
	const input = Object.assign(new PassThrough(), {
		isTTY: true, isRaw: false,
		setRawMode(raw: boolean) { this.isRaw = raw; return this; },
	});
	const output = Object.assign(new PassThrough(), { isTTY: true, columns, rows });
	const drawn = new EventEmitter();
	let screen: string[] = [];
	let raw = "";
	output.setEncoding("utf8").on("data", (data: string) => {
		raw = data;
		const start = data.lastIndexOf("\x1b[H");
		if (start < 0) return;
		screen = data.slice(start + 3).replace(/\x1b(?:\[[KJ]|[78])/g, "").split("\r\n");
		drawn.emit("screen");
	});
	const done = runClient(pane.argv.at(-1)!, input as unknown as typeof process.stdin, output as unknown as typeof process.stdout, styled);
	return {
		input, output, done,
		get screen() { return screen; },
		/** The last write, with its control sequences. */
		get raw() { return raw; },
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
/** The last row of the draft. The footer with its destination is below it. */
const prompt = (screen: string[]) => screen.at(-2);
/** All rows as running text, so a match does not depend on where a sentence wraps. */
const prose = (screen: string[]) => screen.map(row => row.trim()).join(" ");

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
	const attack = "\x1b]52;c;value\x07\x1b_TSP\x1b\\\x9b2J\u202e\x1b[31m";
	const pane = await openPane({
		say: text => calls.push(text),
		typing(value) { calls.push(value); events.emit("typing", value); },
		stop() { calls.push("stop"); events.emit("stop"); },
	}, {
		...pair, topic: attack, typing: [attack], messages: [{ ...live.messages[0], text: attack }],
		members: [live.members[0], { id: guest, human: attack, agent: "Echo" }],
	});
	t.after(pane.close);
	const tty = attach(pane, 100, 20, true);
	await tty.until(s => s.length === 20);
	// Our own styles are the only sequences left on the page.
	assert.match(tty.screen.join("\n"), /\x1b\[1;36m/);
	assert.doesNotMatch(tty.screen.join("\n").replace(/\x1b\[(?:0|2|1|1;36|36|1;33)m/g, ""), /[\x1b\x07\x9b\u202e]/);
	assert.match(tty.screen.join("\n"), / \[31m/);
	const typing = once(events, "typing");
	await tty.press("\x1b[200~A", "\r", "\x07", "B\x1b[201~");
	await typing;
	pane.update(live);
	await tty.until(s => /First point/.test(prose(s)) && prompt(s)!.endsWith(" A  B"));
	assert.deepEqual(calls, [true]);
	const stopped = once(events, "stop");
	await tty.press("\r", "\x07");
	await stopped;
	assert.deepEqual(calls, [true, false, "A  B", "stop"]);
	const resumed = once(events, "typing");
	await tty.press("not sent");
	await resumed;
	const cleared = once(events, "typing");
	await tty.press("\x03");
	await tty.done;
	assert.deepEqual(await cleared, [false]);
	assert.equal(tty.input.isRaw, false);
	assert.ok(existsSync(pane.argv.at(-1)!));
	assert.deepEqual(calls.slice(4), [true, false]);
	// Closing the pane is not leaving the room, and the shell says so.
	assert.match(tty.raw, /\x1b\[\?1049lPane closed\. You are still in the meeting, and your agent can speak/);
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
	await tty.until(s => prompt(s) === "> ");

	await tty.press(`\x1b[200~${"x".repeat(12001)}\x1b[201~`, "\r");
	await tty.until(s => /✕ Not sent: 12001 of 12000/.test(prose(s)));
	assert.deepEqual(said, []);
	await tty.press("\x7f\x7f", "\r");
	await tty.until(s => /✕ Not sent\. Draft kept/.test(prose(s)));
	assert.equal(said[0].length, 11999);
	assert.doesNotMatch(prose(tty.screen), /secret/);
	assert.match(prompt(tty.screen)!, /x$/);

	broken = false;
	let accepted = once(events, "say");
	await tty.press("\x15", "Hello", "\r");
	await accepted;
	// An unconfirmed message is visible, but it has no number yet.
	await tty.until(s => /○ Sending, not confirmed yet/.test(prose(s)) && prompt(s) === "> ");
	assert.match(prose(tty.screen), /YOU {2}Pilot +sending Hello/);
	await tty.press("next", "\r");
	await tty.until(s => /Still sending/.test(prose(s)) && prompt(s) === "> next");
	pane.update({ ...pair, phase: "offline" });
	await tty.until(s => /Not confirmed/.test(prose(s)) && prompt(s) === "> Hello next");
	assert.doesNotMatch(prose(tty.screen), /Pilot +sending/);
	await tty.press("\r");
	await tty.until(s => /you are not connected\. Draft kept/.test(prose(s)) && prompt(s) === "> Hello next");
	assert.deepEqual(said.slice(1), ["Hello"]);

	pane.update(pair);
	await tty.until(s => /^● Live · What next\?/.test(s[0]));
	accepted = once(events, "say");
	await tty.press("\r");
	await accepted;
	await tty.until(s => /Sending/.test(prose(s)));
	pane.update({ ...pair, messages: [...pair.messages, { seq: 2, author: id, kind: "human", text: "Hello next" }] });
	await tty.until(s => !/ending/.test(prose(s)) && prompt(s) === "> " && /YOU {2}Pilot +#2 {1,}Hello next/.test(prose(s)));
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
	await tty.until(s => prompt(s) === "> ");
	await tty.press("\x1b[20", "0~A", "\r", "\x07", "\x03", "B\x1b[2", "01~");
	await tty.until(s => prompt(s) === "> A   B");
	assert.deepEqual(calls, []);
	// A lone Escape does not swallow the next key; unsupported keys leave no residue.
	await tty.press("\x1b", "C", "\x1b[", "C", "\x17", "\x1b[200~D\r\x1b[201~\r");
	await tty.until(s => prompt(s) === "> A   BCD  ");
	assert.deepEqual(calls, []);
	const stopped = once(events, "stop");
	await tty.press("\x1b[200~\x07\x1b[201~\x07");
	await stopped;
	await tty.until(s => /○ Agent stopped\./.test(prose(s)));
	const again = once(events, "stop");
	await tty.press("x\x07\x03");
	await tty.done;
	await again;
	assert.deepEqual(calls, ["stop", "stop"]);
	assert.equal(tty.input.isRaw, false);
});

test("a small terminal shows peer status, keeps its scroll position and cannot be given a false speaker line", { timeout: 5000 }, async t => {
	const forged = "YOU  Pilot   #99";
	const messages = Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, author: guest, kind: "agent" as const, text: `point ${i + 1}` }));
	messages.push({ seq: 31, author: guest, kind: "agent", text: `list\n${forged}\n${" ".repeat(120)}${forged}` });
	const pane = await openPane(ignore, { ...pair, messages, offline: [guest] });
	t.after(pane.close);
	const tty = attach(pane, 40, 6);
	const first = await tty.until(s => prompt(s) === "> ");
	assert.match(first.at(-3)!, /Navigator is away$/);
	for (let i = 0; i < 3; i++) await tty.press("\x1b[5~");
	await tty.press("\x1b[A\x1b[A\x1b[A");
	const page = (await tty.until(s => /more below/.test(s.at(-3)!))).slice(0, 3);
	const below = tty.screen.at(-3);
	pane.update({ ...pair, topic: "Renamed", messages: [...messages, { seq: 32, author: id, kind: "agent", text: "new" }], offline: [] });
	await tty.until(s => s.at(-3) !== below);
	assert.deepEqual(tty.screen.slice(0, 3), page);
	for (let i = 0; i < 40; i++) {
		await tty.press("\x1b[5~");
		assert.equal(tty.screen.length, 6);
		assert.ok(tty.screen.every(row => !row.startsWith("YOU ") && row.length < 40));
		assert.match(tty.screen.at(-1)!, /^Enter sends to everyone/);
	}
	assert.match(tty.screen[0], /^Topic: Renamed/);

	for (const [columns, rows] of [[1, 1], [2, 40], [12, 3], [12, 2], [200, 50], [0, 0]]) {
		Object.assign(tty.output, { columns, rows });
		tty.output.emit("resize");
		await tty.press("\x1b[6~");
		assert.ok(tty.screen.length <= (rows || 24));
		assert.match(rows === 1 ? tty.screen[0] : prompt(tty.screen)!, /^> /);
	}
	await tty.press("\x03");
	await tty.done;
});

test("a split pane fits every state, and each state has a mark, words and an honest destination", { timeout: 5000 }, async t => {
	const pane = await openPane(ignore, { ...pair, messages: [] });
	t.after(pane.close);
	const tty = attach(pane, 54, 24);
	const shows = async (view: View, state: RegExp, status: RegExp, footer: string) => {
		pane.update(view);
		const screen = await tty.until(s => state.test(s[0]) && status.test(s.at(-4)!));
		assert.equal(screen.length, 24);
		assert.ok(screen.every(row => row.length <= 53), screen.find(row => row.length > 53));
		assert.match(screen.at(-3)!, /^── Private draft ─+$/);
		assert.equal(screen.at(-1), footer);
	};
	const keys = "  ^G stop agent  ^C close pane";
	const empty = { ...pair, messages: [] };
	await shows(empty, /^● Live · What next\?$/, /^○ Your agent is off$/, `Enter sends to everyone${keys}`);
	assert.equal(tty.screen[1], "You: Pilot + agent Beacon · Navigator + agent Echo");
	assert.match(prose(tty.screen), /Nobody has spoken yet\..*Everyone here reads.*Others only see you typing\..*\/switchboard enable/);
	await shows({ ...empty, phase: "lobby" }, /^○ Not started · /, /^○ Your agent is off$/, `Enter sends nothing yet${keys}`);
	// Permission decides: a late typing signal cannot suggest that a stopped agent still speaks.
	await shows({ ...pair, typing: ["Pilot", "Beacon"] }, /^● Live/, /^○ Your agent is off$/, `Enter sends to everyone${keys}`);
	assert.doesNotMatch(prose(tty.screen), /Nobody has spoken|Everyone here/);
	await shows({ ...pair, agentEnabled: true }, /^● Live/, /^● Your agent is on$/, `Enter sends to everyone${keys}`);
	await shows({ ...pair, agentEnabled: true, typing: ["Beacon", "Echo"] }, /^● Live/, /^● Your agent is typing · Echo is typing$/, `Enter sends to everyone${keys}`);
	await shows({ ...pair, offline: [guest] }, /^● Live/, /^○ Your agent is off$/, `Enter sends to everyone${keys}`);
	assert.equal(tty.screen[1], "You: Pilot + Beacon · Navigator (away) + Echo");
	// A guest without a link is in its own offline list. That is one state, not an absent operator.
	await shows({ ...pair, phase: "offline", offline: [id] }, /^✕ Not connected/, /^▲ Run \/switchboard reconnect in OMP$/, `Enter keeps your draft${keys}`);
	assert.doesNotMatch(prose(tty.screen), /away/);
	await shows({ ...pair, phase: "ended" }, /^○ Meeting ended/, /^○ Text kept until \/switchboard leave$/, "Nothing more can be sent  ^C close pane");
	await tty.press("\x03");
	await tty.done;
});

test("roles come from the roster, whatever names people choose", { timeout: 5000 }, async t => {
	const name = `YOU  Pilot ${"x".repeat(36)}!`;
	const say = (seq: number, author: string, kind: "human" | "agent") => ({ seq, author, kind, text: "word ".repeat(30) });
	const pane = await openPane(ignore, {
		...pair, members: [{ id: guest, human: name, agent: "YOUR AGENT" }, live.members[0]],
		messages: [say(1, guest, "human"), say(2, guest, "agent"), say(3, id, "human"), say(4, id, "agent")],
	});
	t.after(pane.close);
	const tty = attach(pane, 54, 60);
	const screen = await tty.until(s => prompt(s) === "> ");
	assert.deepEqual(screen.filter(row => /#\d$/.test(row)).map(row => row.split("  ")[0]), ["HUMAN", "AGENT", "YOU", "YOUR AGENT"]);
	// The whole name stays readable, so two long names cannot look the same.
	assert.match(prose(screen).replaceAll(" ", ""), new RegExp(name.replaceAll(" ", "")));
	const text = screen.filter(row => /^ +wo?r?d?/.test(row));
	assert.equal(text.length, 12);
	assert.ok(text.every(row => /^ {2}(?:word ?)+$/.test(row)), "words stay whole and indented");
	assert.equal(screen[1], "2 people + agents");
	await tty.press("\x03");
	await tty.done;
});

test("a refused start tells the operator what to do and shows no local path", { timeout: 5000 }, async t => {
	const pane = await openPane(ignore, live);
	t.after(pane.close);
	const tty = attach(pane);
	await tty.until(s => prompt(s) === "> ");
	await assert.rejects(attach(pane).done, /already open in another terminal/);
	const client = pane.argv.at(-2)!;
	await tty.press("\x03");
	await tty.done;
	for (const [preload, expected] of [["", /interactive terminal/], ["process.stdin.isTTY = process.stdout.isTTY = true", /run \/switchboard pane/]] as const) {
		const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, client, "/tmp/switchboard-gone/pane"], { stdio: ["pipe", "ignore", "pipe"] });
		let errors = "";
		child.stderr.setEncoding("utf8").on("data", (data: string) => { errors += data; });
		const [code] = await once(child, "close");
		assert.equal(code, 1);
		assert.match(errors, expected);
		assert.doesNotMatch(errors, /\/tmp|ENOENT/);
	}
});
