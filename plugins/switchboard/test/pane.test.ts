import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { openPane } from "../src/pane.ts";
import { runClient } from "../src/pane-client.ts";
import type { View } from "../src/types.ts";

const id = "a".repeat(32);
const live: View = {
	phase: "live", topic: "What next?", self: id,
	members: [{ id, human: "Pilot", agent: "Beacon" }],
	messages: [{ seq: 1, author: id, kind: "agent", text: "First point" }],
	typing: ["Pilot"],
};

test("one private attachment; only display data goes out and only explicit actions come back", { timeout: 5000 }, async t => {
	const calls: unknown[] = [];
	const stopped = Promise.withResolvers<void>();
	const view = { ...live, topic: "'$(not-a-command)'", privateContext: "not-for-display" };
	const pane = await openPane({
		say: text => calls.push(text), typing: value => calls.push(value),
		stop: () => { calls.push("stop"); stopped.resolve(); },
	}, view);
	t.after(pane.close);
	const [runtime, script, path] = pane.argv;
	assert.equal(runtime, process.execPath);
	assert.ok(script.endsWith("/pane-client.ts"));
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
	socket.write('["approve"]\n["say","hidden"]\n["typing",true]\n["stop"]\n');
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
	const client = runClient(pane.argv[2], input as unknown as typeof process.stdin, output as unknown as typeof process.stdout);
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
	assert.ok(existsSync(pane.argv[2]));
	assert.deepEqual(calls.slice(4), [true, false]);
});
