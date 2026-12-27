import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { listClips } from "../src/archive.ts";
import { createAlarm, type Alarm } from "../src/alarm.ts";
import type { VoiceControls, VoiceHost } from "../src/host.ts";
import { registerVoice, type Alerts } from "../src/voice.ts";
import { startRecording, type Clip, type Recording } from "../src/recorder.ts";

function harness(connected = false, dictation = true,
	{ native = false, record, alerts }: { native?: boolean; record?: (session: string) => Recording; alerts?: Alerts } = {}) {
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
	const levels: number[] = [];
	const meter = { native, close() {}, level(peak: number) { levels.push(peak); } };
	let command: (args: string, ctx: unknown) => Promise<void>;
	let complete: (prefix: string) => { value: string; label: string }[] | null;
	let session = "main";
	let draft = "before ";
	let widget: string | undefined;
	const rows: string[] = [];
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
			setWidget(_id: string, content?: string[]) {
				widget = content?.[0];
				if (widget !== undefined) rows.push(widget);
			},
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
		/** Calls of `alarmStarted` and `cueStarted`. */
		alarms: number;
		cues: number;
		seconds: number;
		peak: number;
		ready: boolean;
		signal: boolean;
		silenceMs: number;
		liveMs: number;
	}
	const sessions: TestCapture[] = [];
	function makeCapture() {
		const pending = Promise.withResolvers<Clip | undefined>();
		const s = {
			result: pending.promise, seconds: 0, peak: 0, noSignal: false, signal: false, ready: false, silenceMs: 0, liveMs: 0,
			stops: 0, cancels: 0, alarms: 0, cues: 0,
			alarmStarted() { s.alarms++; }, cueStarted() { s.cues++; },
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
	} : undefined, alerts);
	assert.deepEqual([...shortcuts.keys()].sort(), ["f4", "f8"]);
	return {
		ctx, sessions, paths, notices, events, intervals, timeouts, meter, levels,
		/** Every row that the widget showed since the last call. */
		rows: () => rows.splice(0),
		draw() { for (const update of [...intervals]) update(); },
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

/** The real recorder and archive on synthetic audio. `play` sends 20 ms frames of noise with a peak in 16-bit steps. */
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
	const send = (samples: Float32Array) => receive(null, samples);
	return {
		send,
		record: (session: string) => startRecording({
			open(_rate, callback) {
				receive = callback;
				return { wait: () => new Promise(() => {}), cancel() {} };
			},
		}, session),
		play: (frames: number, peak: number) => send(Float32Array.from({ length: frames * 480 },
			(_, i) => (i % 2 ? -peak : peak) / 32768)),
	};
}

/**
 * The real recorder, archive and alarm with a silent speaker, all on one fake clock.
 * `log` has each callback of the alarm, `played` each sound.
 */
async function liveRig(t: TestContext, { alarm = true } = {}) {
	const { record, play, send } = syntheticMic(t);
	let clock = 0;
	t.mock.method(performance, "now", () => clock);
	const log: string[] = [];
	const played: Float32Array[] = [];
	let speakers = 0;
	class Speaker {
		constructor() { speakers++; }
		write(samples: Float32Array) { played.push(samples); }
		stop() { speakers--; }
	}
	const h = harness(true, true, { native: true, record, alerts: alarm ? {
		create: on => createAlarm(Speaker, {
			...on,
			start(kind) { log.push(kind); on.start(kind); },
			ready() { log.push("ready"); on.ready(); },
		}),
	} : undefined });
	await h.bind();
	return {
		h, log, played,
		speakers: () => speakers,
		press: (gesture: "hold" | "tap") => { if (gesture === "hold") h.hold(); else h.f4(); },
		/** Real-time audio in whole 20 ms frames, drawn every 80 ms. Without `peak`, the stream delivers nothing. */
		run(ms: number, peak?: number) {
			for (const end = clock + ms; clock < end;) {
				const step = Math.min(80, end - clock);
				clock += step;
				if (peak !== undefined) play(step / 20, peak);
				h.draw();
			}
		},
		/** The newest sound returns through the microphone, over room noise with a peak of `room`. */
		echo(room: number, gain = 0.1, delayMs = 0) {
			const sound = played.at(-1)!;
			for (let at = -delayMs * 24; at < sound.length; at += 1920) {
				clock += 80;
				send(Float32Array.from({ length: 1920 }, (_, i) => (sound[at + i] ?? 0) * gain + (i % 2 ? -room : room) / 32768));
				h.draw();
			}
		},
		/** Ends the recording and waits for the attached note. Returns true if the draft was sent. */
		async finish(gesture: "hold" | "tap") {
			if (gesture === "hold") h.release();
			else {
				h.raw("\x1bOS");
				h.flush();
			}
			await settle();
			h.flush();
			h.assertIdle();
			assert.equal(speakers, 0);
			assert.ok(listClips("main").some(clip => clip.path === h.paths.at(-1)));
			return h.sent.at(-1);
		},
	};
}

/** An alarm that records its input. The test calls `on` itself. */
function alarmStub(onUpdate?: () => void) {
	const states: Parameters<Alarm["update"]>[0][] = [];
	const alerts: Alerts = {
		create(on) {
			stub.on = on;
			return {
				update(state) { states.push(state); onUpdate?.(); },
				close() { stub.closed++; },
			};
		},
	};
	const stub = { states, alerts, closed: 0, on: undefined as unknown as Parameters<Alerts["create"]>[0] };
	return stub;
}

test("F8 keeps text and other clips; repeated presses finalize once, never send", async () => {
	const h = harness();
	h.f8();
	assert.match(h.widget()!, /Connecting microphone/);
	const s = h.sessions[0];
	s.seconds = 65.4;
	s.peak = 0.25;
	s.ready = true;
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

test("without an alarm, the mute warning comes and goes without moving the controls", async t => {
	const { h, run, press } = await liveRig(t, { alarm: false });
	for (const native of [false, true]) {
		h.meter.native = native;
		for (const [gesture, controls] of [["hold", "Release sends · Esc keeps   "], ["tap", "F4 / F8 attach · Esc keeps for later   "]] as const) {
			press(gesture);
			const after = (ms: number, peak?: number) => {
				run(ms, peak);
				const row = h.widget() ?? "";
				assert.ok(`${row}   `.startsWith(controls), row);
				return /(Connecting|No mic signal · Check mute$)/.exec(row)?.[1] ?? "live";
			};
			const muted = "No mic signal · Check mute";
			assert.equal(after(1920, 2), "Connecting");
			assert.equal(after(80, 2), muted);
			assert.equal(after(20, 32767), muted, "a click is not a signal");
			assert.equal(after(200, 260), "live");
			assert.equal(after(8000, 10), "live", "a long pause with room noise");
			assert.equal(after(960, 0), "live", "a pause through a noise gate");
			assert.equal(after(80, 0), muted);
			assert.equal(after(20, 32767), muted);
			assert.equal(after(200, 10), "live", "unmuted, but no speech yet");
			assert.equal(after(1000), muted, "the stream stalls");
			assert.equal(after(60, 0), muted, "the proof from before the stall is old");
			assert.equal(after(200, 10), "live");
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

test("a slow Bluetooth start gets one ready sound, no alarm and no flicker, and Space still sends", async t => {
	const { h, log, played, run, press, finish } = await liveRig(t);
	for (const [gesture, controls] of [["hold", "Release sends · Esc keeps"], ["tap", "F4 / F8 attach · Esc keeps for later"]] as const) {
		for (const [name, connect] of [
			["warm", () => {}],
			["540 ms of digital silence", () => run(540, 0)],
			["1.3 s of digital silence", () => run(1300, 0)],
			["no callbacks, then digital silence", () => { run(700); run(400, 0); }],
			["sleeping headset", () => { run(1800); run(540, 2); }],
			["slow open and call profile", () => { run(3000); run(1300, 1); }],
		] as const) {
			press(gesture);
			connect();
			assert.deepEqual(log, [], name);
			assert.equal(h.widget(), `${controls}   Connecting microphone…`, name);
			run(200, 10); // Room noise, before any speech.
			assert.deepEqual(log, ["ready"], name);
			run(1000, 10);
			run(1400, 600);
			run(3000, 10);
			run(400, 600);
			assert.deepEqual(log.splice(0), ["ready"], name);
			assert.equal(played.splice(0).length, 1, name);
			assert.deepEqual(h.rows(), [`${controls}   Connecting microphone…`, controls], name);
			assert.equal(await finish(gesture), gesture === "hold", name);
		}
	}
	assert.deepEqual(h.notices, []);
});

test("opening and a gap before the first live frames do not consume the mute grace", async t => {
	const { h, run, press, finish, log } = await liveRig(t);
	for (const lag of [0, 1480, 1800, 3000]) {
		press("hold");
		run(lag);
		run(200, 600); // Speech in the very first buffer.
		run(1000, 10);
		assert.deepEqual(log.splice(0), ["ready"], `opening took ${lag} ms`);
		assert.ok(h.rows().every(row => !row.includes("Check mute")));
		assert.equal(await finish("hold"), true);
	}

	press("hold");
	run(80, 2);
	run(2400); // One buffer does not mean that the device has finished opening.
	run(1840, 1);
	assert.deepEqual(log, []);
	assert.match(h.widget()!, /Connecting microphone…$/);
	run(80, 2); // Two seconds of actual input.
	assert.deepEqual(log, ["continuous"]);
	run(400, 600);
	assert.deepEqual(log, ["continuous", "ready"]);
	assert.equal(await finish("hold"), false);
});

test("a muted start or a dead stream warns after the grace time and never sends, also after recovery", async t => {
	const { h, log, played, run, press, finish } = await liveRig(t);
	for (const gesture of ["hold", "tap"] as const) {
		for (const peak of [0, 2, undefined]) {
			press(gesture);
			const beforeWarning = peak === undefined ? 4480 : 1920;
			run(beforeWarning, peak);
			assert.deepEqual(log, []);
			assert.match(h.widget()!, /Connecting microphone…$/);
			run(80, peak);
			assert.deepEqual(log, ["continuous"]);
			assert.match(h.widget()!, /No mic signal · Check mute$/);
			assert.doesNotMatch(h.widget()!, /Release sends/);
			run(1000, peak);
			assert.equal(played.length, 1);
			run(2600, peak);
			assert.deepEqual(log, ["continuous"], "one alarm, not stacked warnings");
			assert.ok(played.length > 2, "the continuous alarm repeats");
			run(400, 600);
			assert.deepEqual(log.splice(0), ["continuous", "ready"]);
			assert.doesNotMatch(h.widget()!, /Check mute/);
			const sounds = played.splice(0).length;
			run(1000, 600);
			assert.equal(played.length, 0, `the alarm continued after ${sounds} sounds`);
			assert.equal(await finish(gesture), false);
			assert.equal(h.ctx.ui.getEditorText(), "before ");
			assert.match(h.notices.splice(0).join(" "), peak === undefined ? /Mic alarm during recording/ : /five seconds of audio were missing/);
		}
	}
});

test("the reported note gets one short reminder for its mute, and a new mute starts a new five seconds", async t => {
	const { h, log, played, speakers, run, press, finish } = await liveRig(t);
	for (const gesture of ["tap", "hold"] as const) {
		press(gesture);
		run(520, 0);
		for (let i = 0; i < 4; i++) { // 6.46 s of live input, of which 4.78 s is loud.
			run(1180, 600);
			run(420, 10);
		}
		run(60, 600);
		run(4900, 0);
		assert.deepEqual(log, ["ready"]);
		run(2560, 0);
		assert.deepEqual(log, ["ready", "reminder"]);
		assert.equal(played.length, 2);
		assert.ok(played[1].length <= 0.2 * 24000);
		assert.match(h.widget()!, /Check mute$/);
		run(120, 10); // Unmuted. Room noise is enough.
		assert.equal(speakers(), 0);
		assert.doesNotMatch(h.widget()!, /Check mute/);
		run(2000, 600);

		run(4900, 0);
		assert.equal(played.length, 2);
		run(400, 0);
		assert.equal(played.length, 3);
		run(4600, 0);
		assert.equal(played.length, 3);
		run(500, 0);
		assert.equal(played.length, 4);
		run(400, 600);
		assert.deepEqual(log.splice(0), ["ready", "reminder", "reminder", "reminder"]);
		played.length = 0;
		if (gesture === "tap") {
			const controls = "F4 / F8 attach · Esc keeps for later";
			assert.deepEqual(h.rows(), [
				`${controls}   Connecting microphone…`,
				controls, `${controls}   No mic signal · Check mute`,
				controls, `${controls}   No mic signal · Check mute`,
				controls,
			]);
		}
		assert.equal(await finish(gesture), false);
	}
});

test("a brief live start followed by mute warns two seconds into the dropout, including a stall", async t => {
	const { log, run, press, finish, played } = await liveRig(t);
	for (const floor of [2, undefined]) {
		press("hold");
		run(2060, 600);
		run(1980, floor);
		assert.deepEqual(log, ["ready"]);
		run(20, floor);
		assert.deepEqual(log, ["ready", "continuous"]);
		run(400, 10);
		assert.deepEqual(log.splice(0), ["ready", "continuous"]);
		assert.equal(played.splice(0).length, 2);
		assert.equal(await finish("hold"), false);
	}
});

test("a mute before five good seconds still gets the continuous alarm until Esc", async t => {
	const { h, log, played, speakers, run, press } = await liveRig(t);
	press("hold");
	run(540, 0);
	run(3000, 600);
	run(1980, 0);
	assert.deepEqual(log, ["ready"]);
	run(3000, 0);
	assert.deepEqual(log, ["ready", "continuous"]);
	assert.ok(played.length > 2, "the continuous alarm repeats");
	assert.equal(speakers(), 1);
	h.raw("\x1b");
	assert.equal(speakers(), 0);
	h.assertIdle();
});

test("each stop is silent at once, also before the microphone is ready and in the F4 repeat gap", async t => {
	const { h, played, speakers, run, press } = await liveRig(t);
	const states: [string, () => void][] = [
		["at once", () => {}],
		["connecting", () => run(400, 0)],
		["just before the alarm", () => run(1920, 0)],
		["just before the warning, no callbacks", () => run(4480)],
		["ready sound", () => { run(540, 0); run(160, 10); }],
		["first alarm group", () => run(2160, 0)],
		["continuous alarm, no callbacks", () => run(6000)],
		["reminder", () => { run(6000, 600); run(5100, 0); }],
	];
	const stops: [string, () => unknown][] = [
		["F4", () => h.raw("\x1bOS")],
		["F8", () => h.f8()],
		["Esc", () => h.raw("\x1b")],
		["mic button or Space release", () => h.release()],
		["/voice", () => h.command()],
		["/voice cancel", () => h.command("cancel")],
		["agent view", () => h.events.get("agent_view_changed")!({})],
		["session switch", () => h.events.get("session_before_switch")!()],
	];
	for (const [state, reach] of states) {
		for (const [stop, end] of stops) {
			const name = `${state}, ${stop}`;
			press("tap");
			reach();
			const sounds = played.length;
			end();
			assert.equal(speakers(), 0, name);
			run(240, 600); // The microphone becomes ready just after the stop.
			h.flush();
			await settle();
			run(2000, 0);
			assert.equal(played.length, sounds, name);
			assert.equal(speakers(), 0, name);
			h.assertIdle();
		}
	}
	assert.ok(!h.sent.includes(true));
});

test("a sliver of the ready sound cannot complete a 180 ms speech proof and send the draft", async t => {
	const { h, log, run, echo, press, finish } = await liveRig(t);
	for (const delay of [0, 5, 15, 18]) {
		press("hold");
		run(180, 600);
		assert.deepEqual(log.splice(0), ["ready"]);
		echo(10, 0.1, delay);
		run(400, 10);
		assert.equal(await finish("hold"), false, `echo offset ${delay} ms`);
		assert.match(h.notices.splice(0).join(" "), /little or no sound/);
	}
});

test("faint alarm bleed over a two-count floor is not a working microphone", async t => {
	const { log, run, echo, press, finish } = await liveRig(t);
	press("hold");
	run(5040, 2);
	for (const gain of [0.00008, 0.00012, 0.0002]) {
		echo(2, gain);
		assert.deepEqual(log, ["continuous"]);
	}
	run(200, 3); // Even very quiet room noise is enough to recover.
	assert.deepEqual(log, ["continuous", "ready"]);
	assert.equal(await finish("hold"), false);
});

test("the echo of the ready sound is not speech, and the echo of a reminder does not end a mute", async t => {
	const { h, log, run, echo, press, finish } = await liveRig(t);
	for (const speech of [false, true]) {
		press("hold");
		run(540, 0);
		run(200, 10);
		assert.deepEqual(log.splice(0), ["ready"]);
		echo(10);
		echo(10);
		run(400, speech ? 600 : 10);
		assert.equal(await finish("hold"), speech);
		assert.equal(/little or no sound/.test(h.notices.splice(0).join(" ")), !speech);
	}

	press("tap");
	run(6000, 600);
	run(5200, 0);
	assert.deepEqual(log, ["ready", "reminder"]);
	echo(0);
	assert.match(h.widget()!, /Check mute$/);
	run(4900, 0);
	assert.deepEqual(log, ["ready", "reminder", "reminder"]);
	assert.equal(await finish("tap"), false);
});

test("the no-speech hint waits for five live seconds, not time spent opening", async t => {
	const { h, log, run, press, finish } = await liveRig(t);
	press("hold");
	run(3000);
	run(540, 2);
	run(4960, 10);
	assert.equal(h.widget(), "Release sends · Esc keeps");
	run(80, 10);
	assert.equal(h.widget(), "Release sends · Esc keeps   No speech yet · Check mic");
	run(400, 600);
	run(8000, 10);
	assert.equal(h.widget(), "Release sends · Esc keeps");
	assert.equal(h.rows().length, 4);
	assert.deepEqual(log, ["ready"]);
	assert.equal(await finish("hold"), true);
});

test("the alarm gets the state of the recorder, but a stalled stream is never live", async t => {
	let clock = 0;
	t.mock.method(performance, "now", () => clock);
	const alarm = alarmStub();
	const h = harness(true, true, { alerts: alarm.alerts });
	await h.bind();
	h.hold();
	assert.deepEqual(alarm.states, [{ elapsedMs: 0, inputMs: 0, ready: false, signal: false, silenceMs: 0, liveMs: 0 }]);
	const at = (ms: number, change: Partial<(typeof h.sessions)[number]> = {}) => {
		clock = ms;
		Object.assign(h.sessions[0], change);
		h.draw();
		return alarm.states.at(-1);
	};
	assert.deepEqual(at(80, { seconds: 0.08, peak: 0.5, ready: true, signal: true, liveMs: 80 }),
		{ elapsedMs: 80, inputMs: 80, ready: true, signal: true, silenceMs: 0, liveMs: 80 });
	assert.deepEqual(at(1079), { elapsedMs: 1079, inputMs: 80, ready: true, signal: true, silenceMs: 999, liveMs: 80 });
	assert.equal(h.levels.at(-1), 0.5);
	assert.doesNotMatch(h.widget()!, /Check mute/);
	assert.deepEqual(at(1080), { elapsedMs: 1080, inputMs: 80, ready: false, signal: false, silenceMs: 1000, liveMs: 80 });
	assert.equal(h.levels.at(-1), 0);
	assert.match(h.widget()!, /Check mute/);
	assert.deepEqual(at(1160, { seconds: 0.16, ready: false, signal: false }),
		{ elapsedMs: 1160, inputMs: 160, ready: false, signal: false, silenceMs: 0, liveMs: 80 });
	assert.match(h.widget()!, /Check mute/);
	assert.equal(at(1240, { seconds: 0.24, ready: true, liveMs: 160 })?.ready, true);
	assert.doesNotMatch(h.widget()!, /Check mute/);
	// Digital silence and the stall after it are one mute.
	assert.equal(at(5000, { seconds: 4, ready: false, silenceMs: 3000 })?.silenceMs, 3000);
	assert.equal(at(7000)?.silenceMs, 5000);
	h.raw("\x1b");
	h.assertIdle();
	assert.equal(alarm.closed, 1);
});

test("a speaker that opens slowly does not look like a stalled microphone", async t => {
	let clock = 0;
	t.mock.method(performance, "now", () => clock);
	let openMs = 0;
	const alarm = alarmStub(() => { clock += openMs; openMs = 0; });
	const h = harness(true, true, { alerts: alarm.alerts });
	await h.bind();
	h.hold();
	Object.assign(h.sessions[0], { seconds: 0.08, ready: true, liveMs: 80 });
	clock = 80;
	openMs = 6000;
	h.draw();
	clock += 10; // The next draw runs before the audio that waited.
	h.draw();
	assert.deepEqual(alarm.states.at(-1), { elapsedMs: 6090, inputMs: 80, ready: true, signal: false, silenceMs: 10, liveMs: 80 });
	assert.doesNotMatch(h.widget()!, /Check mute/);
	h.raw("\x1b");
	h.assertIdle();
});

test("the ready sound keeps Space armed, also when it fails; every kind of alarm holds the draft", async () => {
	for (const event of ["ready", "readyError", "continuous", "reminder"] as const) {
		const sends = event === "ready" || event === "readyError";
		const alarm = alarmStub();
		const h = harness(true, true, { alerts: alarm.alerts });
		await h.bind();
		h.hold();
		const [s] = h.sessions;
		Object.assign(s, { seconds: 1, ready: true, signal: true, liveMs: 1000 });
		h.draw();
		if (sends) alarm.on.ready();
		else alarm.on.start(event);
		if (event === "readyError") alarm.on.readyError(new Error("no output"));
		assert.deepEqual([s.cues, s.alarms], sends ? [1, 0] : [0, 1], event);
		h.draw();
		assert.match(h.widget()!, sends ? /^Release sends/ : /^Release attaches/, event);
		assert.doesNotMatch(h.widget()!, /alarm unavailable/, event);
		assert.equal(h.notices.some(notice => /Ready sound unavailable: no output/.test(notice)), event === "readyError");
		h.release();
		s.finish();
		await settle();
		h.flush();
		assert.deepEqual(h.sent, [sends], event);
		assert.equal(alarm.closed, 1, event);
		h.assertIdle();
	}
});

test("F4 and F8 use the same alarm with and without Tern, and never send", async () => {
	for (const connected of [false, true]) {
		for (const key of ["f4", "f8"] as const) {
			const alarm = alarmStub();
			const h = harness(connected, true, { alerts: alarm.alerts });
			if (connected) await h.bind();
			h[key]();
			const [s] = h.sessions;
			Object.assign(s, { seconds: 1, ready: true, signal: true, liveMs: 1000 });
			h.draw();
			assert.equal(alarm.states.at(-1)?.ready, true);
			alarm.on.ready();
			assert.equal(s.cues, 1);
			h[key]();
			assert.equal(alarm.closed, 1, "the first press of the stop key ends the sound");
			h.flush();
			assert.equal(s.stops, 1);
			s.finish();
			await settle();
			h.flush();
			assert.deepEqual(h.paths, ["/tmp/test.wav"]);
			assert.ok(!h.sent.includes(true));
			h.assertIdle();
		}
	}
});

test("speaker failure stays visible; cancel, device failure and shutdown stop the alarm", async () => {
	for (const reason of ["esc", "failure", "switch", "exit", "limit"]) {
		let open = 0;
		const h = harness(true, true, { alerts: {
			create(on) {
				open++;
				return {
					update() { on.start("continuous"); on.error(new Error("speaker unplugged")); },
					close() { open--; },
				};
			},
		} });
		await h.bind();
		h.hold();
		assert.equal(open, 1);
		assert.match(h.notices[0], /speaker unplugged/);
		if (reason === "esc") h.raw("\x1b");
		if (reason === "failure") h.sessions[0].fail();
		if (reason === "switch") h.events.get("session_before_switch")!();
		if (reason === "exit") h.events.get("session_shutdown")!();
		if (reason === "limit") h.sessions[0].finish();
		await settle();
		assert.equal(open, 0, reason);
		assert.ok(!h.sent.includes(true));
		h.assertIdle();
	}
});
