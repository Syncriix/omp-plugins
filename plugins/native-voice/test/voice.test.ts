import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { listClips } from "../src/archive.ts";
import type { VoiceControls, VoiceHost } from "../src/host.ts";
import { registerVoice } from "../src/voice.ts";
import { startRecording, type Clip, type Recording } from "../src/recorder.ts";

function harness(connected = false, dictation = true,
	{ native = false, record }: { native?: boolean; record?: (session: string) => Recording } = {}) {
	const events = new Map<string, (event?: unknown) => void>();
	const notices: string[] = [];
	const paths: string[] = [];
	const intervals = new Set<() => void>();
	const timeouts = new Set<() => void>();
	let raw: ((input: string) => { consume?: boolean } | undefined) | undefined;
	let submit: ((text: string) => string | undefined) | undefined;
	const shortcuts = new Map<string, (ctx: unknown) => void>();
	let controls: VoiceControls;
	const sent: boolean[] = [];
	const meter = { native, close() {}, level() {} };
	let command: (args: string, ctx: unknown) => Promise<void>;
	let complete: (prefix: string) => { value: string; label: string }[] | null;
	let session = "main";
	let draft = "before ";
	let widget: string | undefined;
	const ctx = {
		agent: { kind: "main" },
		model: { input: ["text", "audio"] }, mode: "tui", hasUI: true,
		getPendingToolApprovals: (): unknown[] => [],
		sessionManager: { getSessionId: () => session },
		setInterval(cb: () => void) { intervals.add(cb); return cb; },
		setTimeout(cb: () => void) { timeouts.add(cb); return cb; },
		clearTimer(cb: () => void) { intervals.delete(cb); timeouts.delete(cb); },
		ui: {
			composer: { setSubmitTransform(handler: typeof submit) { submit = handler; } },
			onTerminalInput(handler: typeof raw) { raw = handler; return () => { raw = undefined; }; },
			setWidget(_id: string, rows?: string[]) { widget = rows?.[0]; },
			getEditorText: () => draft,
			pasteToEditor(path: string) { paths.push(path); draft += "[audio]"; },
			notify(message: string) { notices.push(message); },
		},
	};
	interface TestCapture {
		finish(path?: string): void;
		fail(): void;
		stops: number;
		cancels: number;
		seconds: number;
		peak: number;
	}
	const sessions: TestCapture[] = [];
	function makeCapture() {
		const pending = Promise.withResolvers<Clip | undefined>();
		const s = {
			result: pending.promise, seconds: 0, peak: 0, noSignal: false, stops: 0, cancels: 0,
			stop() { s.stops++; }, cancel() { s.cancels++; },
			finish(path = "/tmp/test.wav") { pending.resolve({ path, duration: 2 }); },
			fail() { pending.reject(new Error("unplugged")); },
		};
		sessions.push(s);
		return s;
	}
	registerVoice({
		on(name: string, fn: () => void) { events.set(name, fn); },
		registerShortcut(id: string, spec: { handler: (ctx: unknown) => void }) { shortcuts.set(id, spec.handler); },
		registerCommand(name: string, spec: { handler: typeof command; getArgumentCompletions: typeof complete }) {
			assert.equal(name, "voice");
			command = spec.handler;
			complete = spec.getArgumentCompletions;
		},
	} as unknown as ExtensionAPI, record ?? makeCapture, connected ? async (_ctx, handlers) => {
		controls = handlers;
		const host: VoiceHost = {
			dictationEnabled: () => dictation,
			async toggle() { controls.begin("toggle", meter); },
			attach(clip, send) { paths.push(clip.path); sent.push(send); },
			canSend: () => true,
			detach() {},
		};
		return host;
	} : undefined);
	assert.deepEqual([...shortcuts.keys()].sort(), ["f4", "f8"]);
	return {
		ctx, sessions, paths, notices, events, intervals, timeouts,
		f8: () => shortcuts.get("f8")!(ctx), f4: () => shortcuts.get("f4")!(ctx),
		command: (args = "") => command(args, ctx),
		complete: (prefix: string) => complete(prefix),
		sent,
		async bind() { await (events.get("session_start")! as Function)({}, ctx); },
		hold: () => controls.begin("hold", meter),
		release: () => controls.end(),
		flush() { for (const timer of [...timeouts]) timer(); },
		raw: (data: string) => raw?.(data), submit: (text: string) => submit ? submit(text) : text,
		switchSession: () => { session = "new"; },
		widget: () => widget,
		assertIdle() {
			assert.equal(timeouts.size + intervals.size, 0);
			assert.equal(widget, undefined);
			assert.equal(raw, undefined);
			assert.equal(submit, undefined);
		},
	};
}

/** The real recorder and archive on synthetic audio. `play` sends 20 ms frames with a peak in 16-bit steps. */
function syntheticMic(t: TestContext) {
	const dataHome = process.env.XDG_DATA_HOME;
	const temp = mkdtempSync(join(tmpdir(), "native-voice-controller-"));
	process.env.XDG_DATA_HOME = temp;
	t.after(() => {
		if (dataHome === undefined) delete process.env.XDG_DATA_HOME;
		else process.env.XDG_DATA_HOME = dataHome;
		rmSync(temp, { recursive: true, force: true });
	});
	let receive: (error: Error | null, samples: Float32Array) => void;
	return {
		record: (session: string) => startRecording({
			open(_rate, callback) {
				receive = callback;
				return { wait: () => new Promise(() => {}), cancel() {} };
			},
		}, session),
		play: (frames: number, peak: number) => receive(null, new Float32Array(frames * 480).fill(peak / 32768)),
	};
}

test("F8 keeps text and other clips; repeated presses finalize once, never send", async () => {
	const h = harness();
	h.f8();
	assert.match(h.widget()!, /Opening microphone/);
	const s = h.sessions[0];
	s.seconds = 65.4;
	s.peak = 0.25;
	for (const update of h.intervals) update();
	assert.match(h.widget()!, /^F4 \/ F8 attach.*REC 1:05.*[▁-█]/);
	assert.equal(h.submit("/voice cancel"), "/voice cancel");
	assert.equal(h.raw(" "), undefined);
	for (let i = 0; i < 12; i++) assert.ok(h.raw("\x1b[19~")?.consume);
	assert.equal(h.timeouts.size, 1);
	for (const release of h.timeouts) release();
	assert.equal(h.submit("before "), undefined);
	assert.equal(s.stops, 1);
	s.finish();
	await settle();
	h.assertIdle();
	await h.command();
	await h.command();
	assert.equal(h.sessions[1].stops, 1);
	h.sessions[1].finish("/tmp/another.wav");
	await settle();
	assert.deepEqual(h.paths, ["/tmp/test.wav", "/tmp/another.wav"]);
	assert.equal(h.ctx.ui.getEditorText(), "before [audio][audio]");
	h.events.get("session_shutdown")!();
	h.assertIdle();
});

test("Esc wins a finalization race and late audio never reaches a new recording", async () => {
	const h = harness();
	h.f8();
	assert.equal(h.submit("before "), undefined);
	assert.equal(h.sessions[0].stops, 1);
	assert.ok(h.raw("\x1b")?.consume);
	h.assertIdle();
	h.f8();
	h.sessions[0].finish();
	await settle();
	assert.equal(h.sessions[0].cancels, 1);
	assert.match(h.notices[0], /voice recover/);
	assert.ok(h.widget());
	await h.command("cancel");
	assert.equal(h.sessions[1].cancels, 1);
	assert.deepEqual(h.paths, []);
	h.assertIdle();
});

test("lock flags, key releases, Ctrl+C and follow-up keys don't bypass recording controls", () => {
	const h = harness();
	for (const cancel of ["\x1b[27;129u", "\x1b[27;65u", "\x1b[99;5u", "\x03"]) {
		h.f8();
		assert.equal(h.raw("\x1b[27;1:3u"), undefined);
		assert.equal(h.raw("\x1b[19;2~"), undefined);
		assert.ok(h.raw("\x1b[19;129~")?.consume);
		assert.ok(h.raw(cancel)?.consume);
		h.assertIdle();
	}
	for (const key of ["\x11", "\x1b[113;5u", "\x1b[13;133u"]) {
		h.f8();
		assert.ok(h.raw(key)?.consume);
		assert.equal(h.sessions.at(-1)?.stops, 1);
		h.raw("\x1b");
	}
	h.assertIdle();
});

test("a dialog can interrupt capture without inserting a path or opening the mic a second time", async () => {
	const h = harness();
	h.f8();
	h.ctx.getPendingToolApprovals = () => [{}];
	h.sessions[0].finish();
	await settle();
	h.assertIdle();
	assert.deepEqual(h.paths, []);
	h.ctx.getPendingToolApprovals = () => [];
	h.f8();
	assert.deepEqual(h.paths, ["/tmp/test.wav"]);
	assert.equal(h.sessions.length, 1);
	h.assertIdle();
});

test("model, UI and focused-agent checks run before opening any microphone", () => {
	const h = harness();
	h.ctx.model.input = ["text"];
	h.f8();
	h.ctx.model.input.push("audio");
	h.ctx.hasUI = false;
	h.f8();
	h.ctx.hasUI = true;
	h.events.get("agent_view_changed")!({ agentId: "child" });
	h.f8();
	assert.equal(h.sessions.length, 0);
	assert.equal(h.notices.length, 3);
	h.assertIdle();
});

test("failed, abandoned and switched recordings leave no listeners or clips", async () => {
	const h = harness();
	h.f8();
	h.sessions[0].fail();
	await settle();
	assert.match(h.notices[0], /unplugged/);
	h.assertIdle();
	h.f8();
	h.switchSession();
	h.sessions[1].finish();
	await settle();
	assert.deepEqual(h.paths, []);
	for (const event of ["session_before_switch", "session_clear", "session_before_tree", "session_before_branch", "session_shutdown"]) {
		h.f8();
		h.events.get(event)!();
		assert.equal(h.sessions.at(-1)?.cancels, 1);
		h.assertIdle();
	}
	assert.deepEqual(h.paths, []);
});

test("a model switch mid-note preserves the clip but warns before sending", async () => {
	const h = harness();
	h.f8();
	h.ctx.model.input = ["text"];
	h.sessions[0].finish();
	await settle();
	assert.equal(h.paths.length, 1);
	assert.match(h.notices[0], /Switch back/);
	h.assertIdle();
});

test("only release sends; a hands-free note stays in the draft", async () => {
	const h = harness(true);
	await h.bind();
	h.hold();
	assert.match(h.widget()!, /Release sends/);
	h.release();
	h.sessions[0].finish();
	await settle();
	assert.deepEqual(h.sent, []);
	h.flush();
	assert.deepEqual(h.sent, [true]);
	h.assertIdle();
	h.f4();
	assert.ok(h.raw("\x1bOS")?.consume);
	h.flush();
	h.sessions[1].finish();
	await settle();
	assert.deepEqual(h.sent, [true, false]);
	h.assertIdle();
});

test("Esc directly after hold-end cancels the pending send", async () => {
	const h = harness(true);
	await h.bind();
	h.hold();
	h.release();
	h.sessions[0].finish();
	await settle();
	assert.ok(h.raw("\x1b")?.consume);
	h.flush();
	assert.deepEqual(h.paths, []);
	h.assertIdle();
});

test("changed draft, command, next key, model switch or duration cap disarms hold auto-send", async () => {
	for (const change of ["draft", "command", "key", "model", "limit"]) {
		const h = harness(true);
		await h.bind();
		if (change === "command") h.ctx.ui.getEditorText = () => "!echo command";
		h.hold();
		if (change !== "limit") h.release();
		if (change === "draft") h.ctx.ui.getEditorText = () => "new text";
		if (change === "model") h.ctx.model.input = ["text"];
		if (change === "key") h.raw("k");
		h.sessions[0].finish();
		await settle();
		h.flush();
		assert.deepEqual(h.sent, [false], change);
		h.assertIdle();
	}
});

test("releasing Space sends sustained speech and holds back noise or a click with the draft", async t => {
	const { record, play } = syntheticMic(t);
	for (const [name, gesture, speech, audio] of [
		["digital silence", "hold", false, [[100, 0]]],
		["noise floor", "hold", false, [[100, 2]]],
		["one click", "hold", false, [[50, 0], [1, 32767], [50, 0]]],
		["quiet speech", "hold", true, [[100, 260]]],
		["speech after a muted start", "hold", true, [[100, 0], [15, 260]]],
		["F4 with speech", "tap", true, [[100, 260]]],
		["F4 with noise", "tap", false, [[100, 2]]],
	] as const) {
		const h = harness(true, true, { record });
		await h.bind();
		if (gesture === "hold") h.hold();
		else h.f4();
		for (const [frames, peak] of audio) play(frames, peak);
		if (gesture === "hold") h.release();
		else {
			h.raw("\x1bOS");
			h.flush();
		}
		await settle();
		h.flush();
		assert.deepEqual(h.sent, [speech && gesture === "hold"], name);
		assert.ok(listClips("main").some(clip => clip.path === h.paths[0]), name);
		assert.equal(h.notices.some(notice => /microphone muted\?/.test(notice)), !speech, name);
		h.assertIdle();
	}
});

test("the live mute warning comes and goes without moving the controls", async t => {
	const { record, play } = syntheticMic(t);
	for (const native of [false, true]) {
		for (const [gesture, controls] of [["hold", "Release sends · Esc keeps   "], ["tap", "F4 / F8 attach · Esc keeps for later   "]]) {
			const h = harness(true, true, { native, record });
			await h.bind();
			if (gesture === "hold") h.hold();
			else h.f4();
			const warnsAfter = (frames: number, peak: number) => {
				play(frames, peak);
				for (const update of h.intervals) update();
				const row = h.widget() ?? "";
				assert.ok(`${row}   `.startsWith(controls), row);
				return /No mic signal · Check mute$/.test(row);
			};
			assert.equal(warnsAfter(49, 2), false);
			assert.equal(warnsAfter(1, 2), true);
			assert.equal(warnsAfter(1, 32767), true);
			assert.equal(warnsAfter(10, 260), false);
			h.raw("\x1b");
			h.assertIdle();
		}
	}
});

test("voice help describes the current setup without opening the microphone", async () => {
	for (const [connected, dictation, hint] of [
		[false, false, /default behavior/],
		[true, false, /stt\.enabled/],
		[true, true, /whole draft/],
	] as const) {
		const h = harness(connected, dictation);
		if (connected) await h.bind();
		await h.command("help");
		assert.match(h.notices[0], hint);
		assert.match(h.notices[0], /Esc saves locally/);
		h.ctx.model.input = ["text"];
		await h.command("help");
		assert.match(h.notices[1], /\/model/);
		assert.equal(h.sessions.length, 0);
		h.assertIdle();
	}
});

test("argument suggestions cover the voice commands and preserve a typed recovery number", () => {
	const h = harness();
	assert.deepEqual(h.complete("")?.map(item => item.value), ["help", "list", "recover", "cancel"]);
	assert.equal(h.complete("rec")?.[0].label, "recover");
	assert.equal(h.complete("recover 2"), null);
	assert.equal(h.sessions.length, 0);
});
