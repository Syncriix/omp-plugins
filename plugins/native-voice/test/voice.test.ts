import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createAlarm, type Alarm } from "../src/alarm.ts";
import { listClips, storeWav } from "../src/archive.ts";
import type { VoiceControls, VoiceHost } from "../src/host.ts";
import type { Transcriber } from "../src/transcription.ts";
import { pendingVoiceJobs, transcriptDirectory } from "../src/transcripts.ts";
import { registerVoice, type Alerts } from "../src/voice.ts";
import type { VoiceHit, VoiceSearch } from "../src/voice-search.ts";
import { startRecording, type Clip, type Recording } from "../src/recorder.ts";

/** Opt-ins that `registerVoice` reads. A shell started by OMP can pass them on, so each test starts without them. */
const optIns = Object.fromEntries(["OMP_NATIVE_VOICE_ARCHIVE", "OMP_NATIVE_VOICE_SEARCH"]
	.map(name => [name, process.env[name]]));

beforeEach(() => {
	for (const name of Object.keys(optIns)) delete process.env[name];
});

afterEach(() => {
	for (const [name, value] of Object.entries(optIns)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

/** Records what the chat asks of the background queue. `ready()` is its signal that a transcript is finished. */
function fakeTranscriber(enabled = true) {
	const fake = {
		enabled, stops: 0, reconciled: [] as { branch: unknown[]; retry?: boolean }[],
		ready() {},
		setOnReady(notify: () => void) { fake.ready = notify; },
		reconcile(branch: readonly unknown[], retry?: boolean) { fake.reconciled.push({ branch: [...branch], retry }); },
		stop() { fake.stops++; },
		status: () => enabled ? "Transcription on · 2 voice notes in this branch: 1 transcribed, 1 queued."
			: "Transcription is off. To transcribe sent voice notes on this machine, set OMP_NATIVE_VOICE_MODEL.",
	};
	return fake;
}

function harness(connected = false, dictation = true,
	{ native = false, record, alerts, inline, transcriber = fakeTranscriber(false), search = async () => ({ hits: [], skipped: 0 }) }:
	{ native?: boolean; record?: (session: string) => Recording; alerts?: Alerts; inline?: VoiceHost["inline"];
		transcriber?: Transcriber; search?: VoiceSearch } = {}) {
	const events = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();
	const notices: string[] = [];
	const paths: string[] = [];
	/** Anything written to the conversation or the draft other than an attachment. */
	const chat: unknown[] = [];
	/** Entries saved in the session outside the conversation. */
	const saved: { customType: string; data: unknown }[] = [];
	let saveFails = false;
	/** Editor dialogs that were opened. Each one comes back edited, which must change nothing. */
	const views: { title: string; text: string }[] = [];
	/** Local full-screen pages as first drawn, 80 cells wide. Esc closes each one. */
	const pages: string[][] = [];
	const intervals = new Set<() => void>();
	const timeouts = new Set<() => void>();
	let raw: ((input: string) => { consume?: boolean } | undefined) | undefined;
	let submit: ((text: string) => string | undefined) | undefined;
	const shortcuts = new Map<string, (ctx: unknown) => void>();
	const descriptions = new Map<string, string>();
	let controls: VoiceControls;
	const sent: boolean[] = [];
	const levels: number[] = [];
	const meter = { native, close() {}, level(peak: number) { levels.push(peak); } };
	let command: (args: string, ctx: unknown) => Promise<void>;
	let complete: (prefix: string) => { value: string; label: string }[] | null;
	let session = "main";
	let project = "/synthetic/project";
	let draft = "before ";
	let widget: string | undefined;
	let branch: unknown[] = [];
	let reads = 0;
	let choose: (title: string, rows: string[]) => string | undefined = () => undefined;
	const rows: string[] = [];
	const ctx = {
		agent: { kind: "main" },
		model: { input: ["text", "audio"] }, mode: "tui", hasUI: true,
		getPendingToolApprovals: (): unknown[] => [],
		sessionManager: { getSessionId: () => session, getCwd: () => project, getBranch: () => { reads++; return branch; } },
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
			setEditorText(text: string) { chat.push(text); },
			pasteToEditor(path: string) { paths.push(path); draft += "[audio]"; },
			async select(title: string, rows: string[]) { return choose(title, rows); },
			async searchSelect(title: string, source: { search(typed: string): Promise<{ items: { label: string; value: unknown }[] }> }) {
				const { items } = await source.search("");
				const label = choose(title, items.map(item => item.label));
				return items.find(item => item.label === label)?.value;
			},
			async custom(open: (screen: unknown, theme: unknown, keys: unknown, done: () => void) => Page) {
				let closed = false;
				const page = open({ size: () => ({ columns: 80, rows: 40 }) }, undefined, undefined, () => { closed = true; });
				pages.push(page.render(80));
				page.handleInput("\x1b");
				assert.ok(closed);
			},
			async editor(title: string, text: string) {
				views.push({ title, text });
				return `${text}\nedited`;
			},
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
		registerShortcut(id: string, spec: { description: string; handler: (ctx: unknown) => void }) {
			shortcuts.set(id, spec.handler);
			descriptions.set(id, spec.description);
		},
		registerCommand(name: string, spec: { handler: typeof command; getArgumentCompletions: typeof complete }) {
			assert.equal(name, "voice");
			command = spec.handler;
			complete = spec.getArgumentCompletions;
		},
		sendMessage(message: unknown) { chat.push(message); },
		sendUserMessage(message: unknown) { chat.push(message); },
		/** As in OMP, the entry becomes the end of the active branch at once. */
		appendEntry(customType: string, data: unknown) {
			if (saveFails) throw new Error("private words");
			saved.push({ customType, data });
			branch = [...branch, { type: "custom", id: `s${saved.length}`, parentId: null, customType, data: structuredClone(data) }];
		},
	} as unknown as ExtensionAPI, record ?? makeCapture, connected ? async (_ctx, handlers) => {
		controls = handlers;
		const host: VoiceHost = {
			inline,
			dictationEnabled: () => dictation,
			async toggle() { controls.begin("toggle", meter); },
			attach(clip, send) { paths.push(clip.path); sent.push(send); },
			canSend: () => true,
			detach() { inline?.detach(); },
		};
		return host;
	} : undefined, alerts, transcriber, search);
	assert.deepEqual([...shortcuts.keys()].sort(), ["f4", "f8"]);
	return {
		ctx, sessions, paths, notices, events, intervals, timeouts, chat, views, pages, descriptions, meter, levels,
		/** Every row that the widget showed since the last call. */
		rows: () => rows.splice(0),
		draw() { for (const update of [...intervals]) update(); },
		f8: () => shortcuts.get("f8")!(ctx), f4: () => shortcuts.get("f4")!(ctx),
		command: (args = "") => command(args, ctx),
		complete: (prefix: string) => complete(prefix),
		sent,
		async bind() { await events.get("session_start")!({ type: "session_start" }, ctx); },
		emit: (name: string, event: unknown = { type: name }) => events.get(name)!(event, ctx),
		hold: () => controls.begin("hold", meter),
		release: () => controls.end(),
		flush() {
			for (const timer of [...timeouts]) {
				timeouts.delete(timer);
				timer();
			}
		},
		raw: (data: string) => raw?.(data), submit: (text: string) => submit ? submit(text) : text,
		switchSession: () => { session = "new"; },
		switchProject: () => { project = "/synthetic/other"; },
		saved,
		set saveFails(fails: boolean) { saveFails = fails; },
		widget: () => widget,
		/** OMP's getBranch(): the entries from the root to the active leaf. */
		get branch() { return branch; },
		set branch(entries: unknown[]) { branch = entries; },
		get reads() { return reads; },
		set choose(answer: typeof choose) { choose = answer; },
		assertIdle() {
			assert.equal(timeouts.size + intervals.size, 0);
			assert.equal(widget, undefined);
			assert.equal(raw, undefined);
			assert.equal(submit, undefined);
		},
	};
}

type Page = { render(width: number): string[]; handleInput(raw: string): void };

/** A private data directory for this test only, in place of XDG_DATA_HOME. */
function privateData(t: TestContext) {
	const dataHome = process.env.XDG_DATA_HOME;
	const temp = mkdtempSync(join(tmpdir(), "native-voice-controller-"));
	process.env.XDG_DATA_HOME = temp;
	t.after(() => {
		if (dataHome === undefined) delete process.env.XDG_DATA_HOME;
		else process.env.XDG_DATA_HOME = dataHome;
		rmSync(temp, { recursive: true, force: true });
	});
	return {
		/** An archived synthetic note of the chat "main", as OMP sends it: inline bytes or a blob reference. */
		note(level: number, inline = false) {
			const wav = Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVE", "latin1"), Buffer.alloc(480, level)]);
			const sha256 = createHash("sha256").update(wav).digest("hex");
			const sourcePath = storeWav("main", wav, new Date(Date.UTC(2026, 0, 2, 3, 4, level)));
			const data = inline ? wav.toString("base64") : `blob:sha256:${sha256}`;
			return { sha256, block: { type: "audio", mimeType: "audio/wav", data, sourcePath, durationSeconds: 0.01 } };
		},
		transcribe(note: { sha256: string }, text: string) {
			const transcript = {
				version: 1, sha256: note.sha256, kind: "machine", engine: "openvino-whisper", model: "whisper-small-int8",
				language: "auto", createdAt: "2026-01-02T03:05:00.000Z", text,
			};
			mkdirSync(transcriptDirectory(), { recursive: true, mode: 0o700 });
			writeFileSync(join(transcriptDirectory(), `${note.sha256}.json`), JSON.stringify(transcript), { mode: 0o600 });
			return transcript;
		},
	};
}

/** The real recorder and archive on synthetic audio. `play` sends 20 ms frames of noise with a peak in 16-bit steps. */
function syntheticMic(t: TestContext) {
	privateData(t);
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

const text = (value: string) => ({ type: "text", text: value });
/** Shaped like a Native Voice note; only the branch read would check it. */
const voice = { type: "audio", mimeType: "audio/wav", data: `blob:sha256:${"0".repeat(64)}`,
	sourcePath: "/synthetic/omp-native-voice/recordings/main/2026-01-02T03-04-05-000Z-0000000000000000.wav" };
const said = (content: unknown[], fields: object = {}) => ({ role: "user", content, timestamp: 1767323045000, ...fields });
const reply = { role: "assistant", content: [text("Noted.")], stopReason: "stop", timestamp: 1767323046000 };
/** A saved message on the branch. */
const entry = (id: string, message: object) => ({ type: "message", id, parentId: null, timestamp: "2026-01-02T03:04:05.000Z", message });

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
		assert.match(h.notices[0], /\/voice transcripts \[words\] .*\/voice retry/);
		assert.match(h.notices[0], /\/voice search \[--all\] words .*OMP_NATIVE_VOICE_SEARCH=1/);
		assert.match(h.notices[0], /\nTranscription is off\. .*OMP_NATIVE_VOICE_MODEL/);
		h.ctx.model.input = ["text"];
		await h.command("help");
		assert.match(h.notices[1], /\/model/);
		assert.equal(h.sessions.length, 0);
		h.assertIdle();
	}
});

test("argument suggestions cover the voice commands and preserve a typed recovery number or query", () => {
	const h = harness();
	assert.deepEqual(h.complete("")?.map(item => item.value),
		["help", "list", "recover", "transcripts", "search", "search --all", "index", "index clear", "retry", "cancel"]);
	assert.equal(h.complete("rec")?.[0].label, "recover");
	assert.deepEqual(h.complete("t")?.map(item => item.value), ["transcripts"]);
	assert.deepEqual(h.complete("search -")?.map(item => item.value), ["search --all"]);
	assert.equal(h.complete("recover 2"), null);
	assert.equal(h.complete("transcripts Friday"), null);
	assert.equal(h.complete("search --all Friday"), null);
	assert.equal(h.sessions.length, 0);
});

test("Archive indexing requires a separate explicit opt-in and a main chat", async () => {
	const key = "OMP_NATIVE_VOICE_ARCHIVE";
	const previous = process.env[key];
	try {
		process.env[key] = "true";
		const h = harness();
		await h.bind();
		await h.command("index");
		assert.match(h.notices.at(-1)!, /indexing is off.*OMP_NATIVE_VOICE_ARCHIVE=1/);
		h.ctx.agent.kind = "sub";
		await h.command("index clear");
		assert.match(h.notices.at(-1)!, /main chat/);
		assert.equal(h.reads, 0);
		h.assertIdle();
	} finally {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	}
});

test("a sent voice note is read from the branch after OMP saves it, never inside the hook", async t => {
	privateData(t);
	const queue = fakeTranscriber();
	const h = harness(false, true, { transcriber: queue });
	await h.bind();
	assert.equal(h.reads, 0);
	h.flush();
	assert.deepEqual(queue.reconciled, [{ branch: [], retry: undefined }]);
	for (const message of [
		reply,
		said([text("only words")]),
		said([text("a photo"), { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }]),
		said([{ ...voice, mimeType: "audio/mpeg" }]),
		said([{ ...voice, sourcePath: undefined }]),
		said([voice], { synthetic: true }),
		said([voice], { attribution: "agent" }),
		said([voice], { parentIrc: { from: "parent" } }),
	]) h.emit("message_end", { type: "message_end", message });
	h.emit("turn_end");
	h.emit("agent_end");
	assert.equal(h.timeouts.size, 0);
	// OMP announces a sent note before saving it. Notes in a row and the turn's end share one later read.
	const first = said([text("Which take?"), voice, voice]);
	const second = said([voice]);
	h.emit("message_end", { type: "message_end", message: first });
	h.emit("message_end", { type: "message_end", message: second });
	h.emit("turn_end");
	assert.equal(h.timeouts.size, 1);
	assert.equal(h.reads, 1);
	h.branch = [entry("u1", first), entry("u2", second), entry("a1", reply)];
	h.flush();
	assert.equal(h.reads, 2);
	assert.deepEqual(queue.reconciled.at(-1), { branch: h.branch, retry: undefined });
	h.emit("agent_end");
	assert.equal(h.timeouts.size, 0);
	// A read that comes too early misses the note. The end of the turn reads again.
	const third = said([voice]);
	h.emit("message_end", { type: "message_end", message: third });
	h.flush();
	assert.equal(queue.reconciled.at(-1)!.branch.length, 3);
	h.branch = [...h.branch, entry("u3", third)];
	h.emit("turn_end");
	h.flush();
	assert.deepEqual(queue.reconciled.at(-1), { branch: h.branch, retry: undefined });
	h.emit("agent_end");
	assert.equal(queue.reconciled.length, 4);
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("recording, attaching, sending and keeping a note never read the branch", async () => {
	const queue = fakeTranscriber();
	const h = harness(true, true, { transcriber: queue });
	await h.bind();
	h.flush();
	h.hold();
	h.release();
	h.sessions[0].finish();
	await settle();
	h.flush();
	h.f4();
	h.raw("\x1bOS");
	h.flush();
	h.sessions[1].finish("/tmp/another.wav");
	await settle();
	h.f8();
	h.raw("\x1b");
	await h.command("cancel");
	assert.deepEqual(h.sent, [true, false]);
	assert.equal(h.sessions[2].cancels, 1);
	assert.equal(h.reads, 1);
	assert.equal(queue.reconciled.length, 1);
	h.assertIdle();
});

test("a moved branch is read again; a switch, clear or shutdown drops pending work", async t => {
	privateData(t);
	const queue = fakeTranscriber();
	const h = harness(false, true, { transcriber: queue });
	await h.bind();
	h.flush();
	const main = [entry("u1", said([voice])), entry("a1", reply)];
	for (const [event, branch] of [["session_branch", main], ["session_tree", main.slice(0, 1)]] as const) {
		const reads = h.reads;
		h.branch = [...branch];
		h.emit(event);
		assert.equal(h.reads, reads, event);
		h.flush();
		assert.deepEqual(queue.reconciled.at(-1), { branch: h.branch, retry: undefined }, event);
	}
	// Neither a read that was due nor an unfinished turn carries over into the next chat.
	const stops = queue.stops;
	h.emit("message_end", { type: "message_end", message: said([voice]) });
	h.emit("session_before_switch");
	assert.equal(h.timeouts.size, 0);
	assert.equal(queue.stops, stops + 1);
	h.switchSession();
	h.branch = [entry("n1", said([text("fresh start")]))];
	const reads = h.reads;
	await h.emit("session_switch", { type: "session_switch", reason: "resume" });
	h.emit("turn_end");
	assert.equal(h.timeouts.size, 1);
	h.flush();
	assert.equal(h.reads, reads + 1);
	assert.deepEqual(queue.reconciled.at(-1), { branch: h.branch, retry: undefined });
	h.emit("agent_end");
	for (const event of ["session_clear", "session_shutdown"]) {
		const before = queue.stops;
		h.emit("message_end", { type: "message_end", message: said([voice]) });
		h.events.get(event)!();
		assert.equal(queue.stops, before + 1, event);
		h.emit("turn_end");
		h.assertIdle();
	}
	assert.deepEqual(h.chat, []);
});

/** What the plugin saves for one voice block. */
const savedFor = (entryId: string, index: number, transcript: object) =>
	({ customType: "native-voice-transcript", data: { entryId, index, transcript } });

test("a finished transcript is saved once beside each of its notes, never as a message", async t => {
	const data = privateData(t);
	const first = data.note(1, true);
	const second = data.note(2);
	const queue = fakeTranscriber();
	const h = harness(false, true, { transcriber: queue });
	const sent = said([text("Two takes:"), first.block, second.block, first.block]);
	const messages = [entry("u1", sent), entry("a1", reply)];
	h.branch = messages;
	await h.bind();
	h.flush();
	assert.deepEqual(h.saved, []);
	const original = structuredClone(messages);
	const transcript = data.transcribe(first, "The first take.");
	// The worker's signal writes nothing by itself. Signals in a row share one read, and the queue goes on as it was.
	queue.ready();
	queue.ready();
	assert.deepEqual(h.saved, []);
	assert.equal(h.timeouts.size, 1);
	h.flush();
	const expected = [savedFor("u1", 1, transcript), savedFor("u1", 3, transcript)];
	assert.deepEqual(h.saved, expected);
	assert.equal(queue.reconciled.length, 1);
	// Every trigger reads the branch again and finds both saved. The second note still waits.
	queue.ready();
	h.flush();
	for (const event of ["session_start", "session_branch", "session_tree"]) {
		h.emit(event);
		h.flush();
	}
	h.emit("message_end", { type: "message_end", message: sent });
	h.emit("turn_end");
	h.flush();
	await h.command("retry");
	assert.deepEqual(h.saved, expected);
	assert.deepEqual(pendingVoiceJobs(queue.reconciled.at(-1)!.branch).map(job => job.sha256), [second.sha256]);
	// The messages are as they were. Only the two saved entries follow them.
	assert.deepEqual(h.branch, [...original, ...expected.map((item, i) => ({ type: "custom", id: `s${i + 1}`, parentId: null, ...item }))]);
	assert.deepEqual(h.chat, []);
	assert.deepEqual(h.paths, []);
	assert.equal(h.ctx.ui.getEditorText(), "before ");
	h.assertIdle();
});

test("completed words refresh the original prompt, not the draft or another agent's chat", async t => {
	const data = privateData(t);
	const queue = fakeTranscriber();
	const note = data.note(1);
	const other = data.note(2);
	const events: string[] = [];
	const h = harness(true, true, { transcriber: queue, inline: {
		refresh() { events.push(`refresh:${h.saved.length}`); },
		detach() { events.push("detach"); },
	} });
	const original = entry("u1", said([note.block, other.block]));
	h.branch = [original];
	await h.bind();
	h.flush();
	assert.deepEqual(events, ["refresh:0"]);
	data.transcribe(note, "The first one.");
	queue.ready();
	h.flush();
	assert.deepEqual(events, ["refresh:0", "refresh:1"]);
	h.emit("agent_view_changed", { agentId: "agent" });
	data.transcribe(other, "The second one.");
	queue.ready();
	h.flush();
	assert.equal(h.saved.length, 2);
	assert.equal(events.length, 2);
	h.emit("agent_view_changed", { agentId: undefined });
	assert.equal(events.at(-1), "refresh:2");
	h.branch = [];
	h.emit("session_tree");
	h.flush();
	assert.equal(events.length, 4);
	h.emit("session_shutdown");
	queue.ready();
	h.flush();
	assert.equal(events.at(-1), "detach");
	assert.deepEqual(h.chat, []);
	assert.deepEqual(h.notices, []);
	assert.equal(h.ctx.ui.getEditorText(), "before ");
	h.assertIdle();
});

test("existing words display without STT, and a failed presenter cannot interfere with a sent note", async () => {
	let calls = 0;
	const h = harness(true, true, { inline: {
		refresh() { calls++; throw new Error("sensitive display failure"); },
		detach() {},
	} });
	await h.bind();
	h.emit("message_end", { message: said([voice]) });
	h.emit("turn_end");
	assert.equal(calls, 3);
	assert.equal(h.saved.length, 0);
	assert.deepEqual(h.notices, []);
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("transcripts finished earlier are saved at the start or on retry, before the queue gets the branch", async t => {
	const data = privateData(t);
	const note = data.note(1);
	const transcript = data.transcribe(note, "Ship it on Friday.");
	for (const trigger of ["start", "retry"]) {
		const queue = fakeTranscriber();
		const h = harness(false, true, { transcriber: queue });
		h.branch = [entry("u1", said([text("Plan:"), note.block]))];
		if (trigger === "start") await h.bind();
		else await h.command("retry");
		h.flush();
		assert.deepEqual(h.saved, [savedFor("u1", 1, transcript)], trigger);
		assert.equal(queue.reconciled.length, 1, trigger);
		assert.deepEqual(queue.reconciled[0].branch, h.branch, trigger);
		assert.deepEqual(pendingVoiceJobs(queue.reconciled[0].branch), [], trigger);
		// A retry after /clear knows the chat again, so its result is saved too.
		h.events.get("session_clear")!();
		const next = data.note(2);
		h.branch = [...h.branch, entry("u2", said([next.block]))];
		await h.command("retry");
		const later = data.transcribe(next, "And the second one.");
		queue.ready();
		h.flush();
		assert.deepEqual(h.saved.slice(1), [savedFor("u2", 0, later)], trigger);
		assert.deepEqual(h.chat, [], trigger);
		h.assertIdle();
		rmSync(join(transcriptDirectory(), `${next.sha256}.json`));
	}
});

test("a late result is saved only for a note on the branch that is active then", async t => {
	const data = privateData(t);
	const first = data.note(1);
	const second = data.note(2);
	const queue = fakeTranscriber();
	const h = harness(false, true, { transcriber: queue });
	const shared = entry("u1", said([first.block]));
	h.branch = [shared, entry("u2", said([second.block]))];
	await h.bind();
	h.flush();
	const words = data.transcribe(second, "The second take.");
	// The branch moves between the worker's signal and the read.
	const left = h.branch;
	queue.ready();
	h.branch = [shared, entry("a1", reply)];
	const sibling = h.branch;
	h.flush();
	assert.deepEqual(h.saved, []);
	assert.deepEqual(h.branch, sibling);
	h.branch = left;
	h.emit("session_tree");
	h.flush();
	assert.deepEqual(h.saved, [savedFor("u2", 0, words)]);
	// Each branch needs its own copy for a message that both hold. Moving between them again adds nothing.
	const branches = [h.branch, sibling];
	const shortWords = data.transcribe(first, "The first take.");
	for (let visit = 0; visit < 3; visit++) {
		for (const [i, active] of branches.entries()) {
			h.branch = active;
			h.emit("session_tree");
			h.flush();
			branches[i] = h.branch;
		}
	}
	assert.deepEqual(h.saved.slice(1), [savedFor("u1", 0, shortWords), savedFor("u1", 0, shortWords)]);
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("a worker that finishes around a switch, clear or shutdown writes into no session", async t => {
	const data = privateData(t);
	const note = data.note(1);
	data.transcribe(note, "Ship it on Friday.");
	for (const event of ["session_before_switch", "session_clear", "session_shutdown"]) {
		const queue = fakeTranscriber();
		const h = harness(false, true, { transcriber: queue });
		await h.bind();
		h.flush();
		h.branch = [entry("u1", said([note.block]))];
		// One signal is waiting for its read when the session ends, another one comes after it.
		queue.ready();
		assert.equal(h.timeouts.size, 1, event);
		h.events.get(event)!();
		const { reads } = h;
		queue.ready();
		h.assertIdle();
		assert.equal(h.reads, reads, event);
		if (event === "session_before_switch") {
			h.switchSession();
			h.branch = [entry("n1", said([text("fresh start")]))];
			await h.emit("session_switch", { type: "session_switch", reason: "resume" });
			queue.ready();
			h.flush();
			assert.equal(h.reads, reads + 1);
		}
		assert.deepEqual(h.saved, [], event);
		assert.deepEqual(h.chat, [], event);
		h.assertIdle();
	}
});

test("a failed save stays silent, leaves the queue running and is tried again", async t => {
	const data = privateData(t);
	const note = data.note(1);
	const transcript = data.transcribe(note, "Ship it on Friday.");
	const queue = fakeTranscriber();
	const h = harness(false, true, { transcriber: queue });
	h.branch = [entry("u1", said([note.block]))];
	h.saveFails = true;
	await h.bind();
	h.flush();
	assert.deepEqual(h.saved, []);
	assert.deepEqual(queue.reconciled, [{ branch: h.branch, retry: undefined }]);
	h.saveFails = false;
	h.emit("session_tree");
	h.flush();
	assert.deepEqual(h.saved, [savedFor("u1", 0, transcript)]);
	assert.deepEqual(h.notices, []);
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("a finished private transcript is never saved for a note from another archive", async t => {
	const data = privateData(t);
	const note = data.note(1);
	const transcript = data.transcribe(note, "Ship it on Friday.");
	const foreign = { ...note.block, sourcePath: note.block.sourcePath.replace(process.env.XDG_DATA_HOME!, "/home/example/data") };
	const queue = fakeTranscriber();
	const h = harness(false, true, { transcriber: queue });
	h.branch = [entry("u1", said([foreign]))];
	await h.bind();
	h.flush();
	queue.ready();
	h.flush();
	await h.command("retry");
	assert.deepEqual(h.saved, []);
	h.choose = (_title, rows) => rows[0];
	await h.command("transcripts");
	assert.match(h.views.at(-1)!.text, /transcript unavailable/);
	assert.doesNotMatch(h.views.at(-1)!.text, /Friday/);
	// The same audio sent from this archive gets it, and only there.
	h.branch = [...h.branch, entry("u2", said([foreign, note.block]))];
	h.emit("session_tree");
	h.flush();
	assert.deepEqual(h.saved, [savedFor("u2", 1, transcript)]);
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("/voice help and /voice retry count what the branch holds, apart from the queue", async t => {
	const data = privateData(t);
	const first = data.note(1);
	const second = data.note(2);
	data.transcribe(first, "Ship it on Friday.");
	const done = [entry("u1", said([first.block, text("again"), first.block]))];
	const before = harness(false, true, { transcriber: fakeTranscriber() });
	before.branch = done;
	await before.bind();
	before.flush();
	// After a restart the queue has nothing to do for this branch.
	const h = harness(false, true, { transcriber: { ...fakeTranscriber(), status: () => "Transcription on · idle." } });
	h.branch = before.branch;
	await h.bind();
	h.flush();
	for (const command of ["help", "retry"]) {
		await h.command(command);
		assert.match(h.notices.at(-1)!, /^Transcription on · idle\. Transcripts saved in this branch: 2 of 2\.$/m, command);
	}
	h.branch = [...h.branch, entry("u2", said([second.block]))];
	await h.command("help");
	assert.match(h.notices.at(-1)!, /Transcripts saved in this branch: 2 of 3\.$/);
	// Without notes, in another agent's view or with an unreadable branch, help still shows the queue's line alone.
	const { branch } = h;
	h.branch = [];
	await h.command("help");
	assert.match(h.notices.at(-1)!, /^Transcription on · idle\.$/m);
	h.branch = branch;
	h.emit("agent_view_changed", { agentId: "child" });
	await h.command("help");
	assert.match(h.notices.at(-1)!, /^Transcription on · idle\.$/m);
	h.emit("agent_view_changed", { agentId: undefined });
	h.ctx.sessionManager.getBranch = () => { throw new Error("private words"); };
	await h.command("help");
	assert.match(h.notices.at(-1)!, /^Transcription on · idle\.$/m);
	assert.ok(h.notices.every(notice => !/Friday|private words/.test(notice)));
	assert.deepEqual(h.saved, []);
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("/voice transcripts reads what the session holds after a move without the private files", async t => {
	const data = privateData(t);
	const note = data.note(1);
	data.transcribe(note, "Ship it on Friday.");
	const h = harness(false, true, { transcriber: fakeTranscriber() });
	h.branch = [entry("u1", said([text("Plan:"), note.block, text("Agreed?")]))];
	await h.bind();
	h.flush();
	const session = JSON.parse(JSON.stringify(h.branch));
	rmSync(transcriptDirectory(), { recursive: true });
	assert.deepEqual(pendingVoiceJobs(session), []);
	process.env.XDG_DATA_HOME = join(process.env.XDG_DATA_HOME!, "elsewhere");
	const moved = harness(false, true, { transcriber: fakeTranscriber() });
	moved.branch = session;
	await moved.bind();
	moved.flush();
	moved.choose = (_title, rows) => rows[0];
	await moved.command("transcripts friday");
	assert.equal(moved.views.at(-1)!.text, [
		"Sent message · entry u1",
		"  Plan:",
		`[Voice note 1 · ${note.sha256.slice(0, 16)} · unverified machine transcript (whisper-small-int8, auto)]`,
		"> Ship it on Friday.",
		"  Agreed?",
	].join("\n"));
	assert.deepEqual(moved.saved, []);
	assert.deepEqual(moved.chat, []);
	moved.assertIdle();
});

test("subagents, other modes and an unconfigured setup never schedule a read or save a transcript", async t => {
	const data = privateData(t);
	const note = data.note(1);
	data.transcribe(note, "Ship it on Friday.");
	for (const variant of ["off", "subagent", "rpc"]) {
		const queue = fakeTranscriber(variant !== "off");
		const h = harness(false, true, { transcriber: queue });
		h.branch = [entry("u1", said([note.block]))];
		if (variant === "subagent") h.ctx.agent.kind = "sub";
		if (variant === "rpc") h.ctx.mode = "rpc";
		await h.bind();
		h.emit("session_branch");
		h.emit("session_tree");
		h.emit("message_end", { type: "message_end", message: said([note.block]) });
		h.emit("turn_end");
		h.emit("agent_end");
		queue.ready();
		h.events.get("session_shutdown")!();
		assert.deepEqual(h.saved, [], variant);
		assert.equal(h.timeouts.size, 0, variant);
		assert.equal(h.reads, 0, variant);
		assert.deepEqual(queue.reconciled, [], variant);
		if (variant === "off") assert.equal(queue.stops, 0);
	}
});

test("/voice transcripts shows this branch's notes in a view-only dialog with machine status and each note's identity", async t => {
	const data = privateData(t);
	const first = data.note(1, true);
	const second = data.note(2);
	const third = data.note(3);
	data.transcribe(first, " Please check the \x1b[2Jsecond\x9b31m draft.\u202e ");
	data.transcribe(third, "Ship it on Friday.");
	const h = harness(false, true, { transcriber: fakeTranscriber() });
	h.branch = [
		entry("u1", said([text("Two takes:"), first.block, second.block])),
		entry("a1", reply),
		entry("u2", said([text("plain words")])),
		entry("u3", said([third.block])),
	];
	let shown: { title: string; rows: string[] } | undefined;
	h.choose = (title, rows) => {
		shown = { title, rows };
		return rows[1];
	};
	await h.command("transcripts");
	assert.deepEqual(shown, { title: "Voice notes on this branch", rows: [
		"1. Ship it on Friday. · 1 voice note",
		"2. Two takes: Please check the [2Jsecond31m draft. · 2 voice notes · 1 without transcript",
	] });
	assert.deepEqual(h.views.at(-1), { title: "Voice transcript · view only · Esc to close", text: [
		"Sent message · entry u1",
		"  Two takes:",
		`[Voice note 1 · ${first.sha256.slice(0, 16)} · unverified machine transcript (whisper-small-int8, auto)]`,
		"> Please check the [2Jsecond31m draft.",
		`[Voice note 2 · ${second.sha256.slice(0, 16)} · transcript unavailable]`,
		"/voice retry tries the missing notes again.",
	].join("\n") });
	h.choose = (title, rows) => {
		shown = { title, rows };
		return rows[0];
	};
	await h.command("transcripts FRIDAY");
	assert.deepEqual(shown, { title: "Matching voice notes on this branch", rows: ["1. Ship it on Friday. · 1 voice note"] });
	assert.equal(h.views.at(-1)!.text, [
		"Sent message · entry u3",
		`[Voice note 1 · ${third.sha256.slice(0, 16)} · unverified machine transcript (whisper-small-int8, auto)]`,
		"> Ship it on Friday.",
	].join("\n"));
	// The query is literal text. Words outside a voice message and the labels are not searched.
	shown = undefined;
	for (const query of [".*", "plain words", "unverified"]) await h.command(`transcripts ${query}`);
	assert.equal(shown, undefined);
	assert.equal(h.views.length, 2);
	// Notifications stay in the chat's scrollback, so they never repeat a query, typed text or a transcript.
	assert.deepEqual(h.notices, Array(3).fill("No voice note on this branch contains that text."));
	assert.ok(h.views.every(view => !/[\x1b\x9b\u202e]/.test(view.text)));
	assert.deepEqual(h.paths, []);
	assert.equal(h.ctx.ui.getEditorText(), "before ");
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("a note picked from the list shows only while it is still on the active branch", async t => {
	const data = privateData(t);
	const first = data.note(1);
	const second = data.note(2);
	const h = harness();
	const kept = entry("u1", said([text("Compare:"), first.block]));
	const moved = entry("u2", said([second.block]));
	h.branch = [kept, entry("a1", reply), moved];
	h.f8();
	await h.command("transcripts");
	assert.equal(h.notices.at(-1), "Finish the current recording first.");
	h.raw("\x1b");
	// Transcription is off, but this branch's notes can still be read.
	h.choose = (_title, rows) => rows[0];
	await h.command("transcripts");
	assert.equal(h.views.at(-1)!.text, [
		"Sent message · entry u2",
		`[Voice note 1 · ${second.sha256.slice(0, 16)} · transcript unavailable]`,
		"Transcription is off. /voice help shows the setup.",
	].join("\n"));
	// The branch moves to a sibling while the list is open. The older note is still there, now transcribed.
	h.choose = (_title, rows) => {
		data.transcribe(first, "The first take.");
		h.branch = [kept, entry("a2", reply)];
		return rows[1];
	};
	await h.command("transcripts");
	assert.equal(h.views.at(-1)!.text, [
		"Sent message · entry u1",
		"  Compare:",
		`[Voice note 1 · ${first.sha256.slice(0, 16)} · unverified machine transcript (whisper-small-int8, auto)]`,
		"> The first take.",
	].join("\n"));
	h.choose = () => undefined;
	await h.command("transcripts");
	assert.equal(h.views.length, 2);
	// A note that left the branch, or a chat switched underneath the list, shows nothing.
	for (const change of ["branch", "session"]) {
		h.branch = [kept, moved];
		h.choose = (_title, rows) => {
			if (change === "branch") h.branch = [kept];
			else h.switchSession();
			return rows[change === "branch" ? 0 : 1];
		};
		await h.command("transcripts");
		assert.equal(h.notices.at(-1), "This branch changed. Run /voice transcripts again.", change);
	}
	assert.equal(h.views.length, 2);
	assert.deepEqual(h.notices, [
		"Finish the current recording first.",
		"This branch changed. Run /voice transcripts again.",
		"This branch changed. Run /voice transcripts again.",
	]);
	assert.deepEqual(h.paths, []);
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("/voice retry asks again for this branch's missing transcripts, or explains the setup", async t => {
	privateData(t);
	const queue = fakeTranscriber();
	const h = harness(false, true, { transcriber: queue });
	h.branch = [entry("u1", said([voice])), entry("a1", reply)];
	await h.command("retry");
	assert.deepEqual(queue.reconciled, [{ branch: h.branch, retry: true }]);
	assert.equal(h.notices.at(-1), "Transcription on · 2 voice notes in this branch: 1 transcribed, 1 queued."
		+ " Transcripts saved in this branch: 0 of 1.");
	const off = fakeTranscriber(false);
	const unset = harness(false, true, { transcriber: off });
	unset.branch = h.branch;
	await unset.command("retry");
	assert.deepEqual(off.reconciled, []);
	assert.equal(unset.reads, 0);
	assert.match(unset.notices.at(-1)!, /OMP_NATIVE_VOICE_MODEL/);
	for (const run of [h, unset]) {
		assert.deepEqual(run.chat, []);
		run.assertIdle();
	}
});

test("/voice retry and /voice transcripts work only in the main chat's own TUI, whatever the model", async t => {
	const data = privateData(t);
	const note = data.note(1);
	data.transcribe(note, "Ship it on Friday.");
	for (const variant of ["rpc", "no UI", "subagent", "agent view"]) {
		const queue = fakeTranscriber();
		const h = harness(false, true, { transcriber: queue });
		h.branch = [entry("u1", said([note.block]))];
		let listed = false;
		h.choose = (_title, rows) => {
			listed = true;
			return rows[0];
		};
		if (variant === "rpc") h.ctx.mode = "rpc";
		if (variant === "no UI") h.ctx.hasUI = false;
		if (variant === "subagent") h.ctx.agent.kind = "sub";
		if (variant === "agent view") h.emit("agent_view_changed", { agentId: "child" });
		await h.command("retry");
		await h.command("transcripts");
		await h.command("transcripts Friday");
		assert.equal(h.reads, 0, variant);
		assert.deepEqual(queue.reconciled, [], variant);
		assert.equal(listed, false, variant);
		assert.deepEqual(h.views, [], variant);
		assert.deepEqual(h.notices, Array(3).fill(variant === "agent view" ? "Return to the main chat for voice transcripts."
			: "Voice transcripts need the main chat in interactive OMP."), variant);
		assert.deepEqual(h.chat, [], variant);
		h.assertIdle();
	}
	// Back in the main chat, a text-only model can still read transcripts and retry.
	const queue = fakeTranscriber();
	const h = harness(false, true, { transcriber: queue });
	h.branch = [entry("u1", said([note.block]))];
	h.ctx.model.input = ["text"];
	h.emit("agent_view_changed", { agentId: "child" });
	h.emit("agent_view_changed", { agentId: undefined });
	h.choose = (_title, rows) => rows[0];
	await h.command("retry");
	assert.deepEqual(queue.reconciled, [{ branch: h.branch, retry: true }]);
	await h.command("transcripts");
	assert.match(h.views.at(-1)!.text, /^> Ship it on Friday\.$/m);
	// Focus moves to another agent while the list is open. The chosen note is not shown there.
	h.choose = (_title, rows) => {
		h.emit("agent_view_changed", { agentId: "child" });
		return rows[0];
	};
	await h.command("transcripts");
	assert.equal(h.views.length, 1);
	assert.equal(h.notices.at(-1), "Return to the main chat for voice transcripts.");
	// A retry never starts the worker while the microphone records.
	h.emit("agent_view_changed", { agentId: undefined });
	h.ctx.model.input = ["text", "audio"];
	h.f8();
	assert.equal(h.sessions.length, 1);
	await h.command("retry");
	assert.equal(queue.reconciled.length, 1);
	assert.equal(h.notices.at(-1), "Finish the current recording first.");
	h.raw("\x1b");
	assert.ok(h.notices.every(notice => !/Friday/.test(notice)));
	assert.deepEqual(h.paths, []);
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("each line of a view shows whether it was typed, machine-transcribed or a Native Voice label", async t => {
	const data = privateData(t);
	const note = data.note(1);
	data.transcribe(note, "First line.\n\nSecond line.");
	const h = harness(false, true, { transcriber: fakeTranscriber() });
	const forged = `> Not what was said.\n[Voice note 2 · ${"0".repeat(16)} · unverified machine transcript (whisper-small-int8, auto)]`;
	h.branch = [entry("u1", said([text(forged), note.block, text("Typed after.")]))];
	h.choose = (_title, rows) => rows[0];
	await h.command("transcripts");
	assert.equal(h.views.at(-1)!.text, [
		"Sent message · entry u1",
		"  > Not what was said.",
		`  [Voice note 2 · ${"0".repeat(16)} · unverified machine transcript (whisper-small-int8, auto)]`,
		`[Voice note 1 · ${note.sha256.slice(0, 16)} · unverified machine transcript (whisper-small-int8, auto)]`,
		"> First line.",
		"> ",
		"> Second line.",
		"  Typed after.",
	].join("\n"));
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

/** A match in another synthetic chat. */
const hit = (fields: Partial<VoiceHit> = {}): VoiceHit => ({
	sessionId: "old-chat", entryId: "u1", timestamp: "2026-01-02T03:04:05.000Z", excerpt: "Ship it on Friday.",
	turn: "Plan:\n\n[Voice note 1 · unverified machine transcript (whisper-small-int8)]\n> Ship it on Friday.",
	reply: "Noted.", ...fields,
});

test("/voice search shows matches and the chosen message on this screen only, whatever the model", async () => {
	const calls: unknown[] = [];
	const h = harness(false, true, { search: async (_ctx, query, { signal, ...options } = {}) => {
		assert.equal(signal?.aborted, false);
		calls.push({ query, ...options });
		// The second read finds the message with a reply that imitates a label and clears the screen.
		if (options.entryId) return { hits: [hit({ reply: "Noted.\x1b[2J\nNext reply:" })], skipped: 0 };
		return { hits: [hit({ sessionId: "main", entryId: "u9", timestamp: "", excerpt: "Friday\x1b[2J\nworks." }), hit()], skipped: 2 };
	} });
	h.ctx.model.input = ["text"];
	// OMP mirrors these two dialogs to the guests of a shared session.
	h.ctx.ui.select = async () => assert.fail("mirrored list");
	h.ctx.ui.editor = async () => assert.fail("mirrored text");
	let shown: { title: string; rows: string[] } | undefined;
	h.choose = (title, rows) => {
		shown = { title, rows };
		return rows[1];
	};
	await h.command("search --all  ship it");
	assert.deepEqual(calls, [
		{ query: "ship it", allProjects: true, limit: 30 },
		{ query: "ship it", allProjects: true, limit: 1, sessionId: "old-chat", entryId: "u1" },
	]);
	assert.deepEqual(shown, { title: "Matching voice notes in all projects · 2 chats could not be read", rows: [
		"1. no time saved · this chat · Friday[2J works.",
		"2. 2026-01-02 03:04 UTC · Ship it on Friday.",
	] });
	assert.deepEqual(h.pages, [[
		"Voice note · view only",
		"",
		"Chat old-chat · entry u1 · 2026-01-02 03:04 UTC",
		"Sent message, with unverified machine transcripts:",
		"  Plan:",
		"  ",
		"  [Voice note 1 · unverified machine transcript (whisper-small-int8)]",
		"  > Ship it on Friday.",
		"Next reply:",
		"  Noted.[2J",
		"  Next reply:",
		"",
		"↑ ↓ PgUp PgDn scroll · Esc closes",
	]]);
	// Without --all the search stays in this project. Esc in the list ends it.
	h.choose = () => undefined;
	await h.command("search --allow");
	assert.deepEqual(calls.slice(2), [{ query: "--allow", allProjects: false, limit: 30 }]);
	assert.equal(h.pages.length, 1);
	assert.deepEqual(h.notices, []);
	assert.deepEqual(h.saved, []);
	assert.deepEqual(h.paths, []);
	assert.equal(h.ctx.ui.getEditorText(), "before ");
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("/voice search checks chat, project, focus and microphone after every wait", async () => {
	const changed = "The chat changed. Run /voice search again.";
	for (const stage of ["first search", "list", "second search"]) {
		for (const [change, notice] of [
			["session", changed],
			["project", changed],
			["agent view", "Return to the main chat for voice transcripts."],
			["recording", "Finish the current recording first."],
		]) {
			let searches = 0;
			let listed = false;
			const move = (now: string) => {
				if (now !== stage) return;
				if (change === "session") h.switchSession();
				if (change === "project") h.switchProject();
				if (change === "agent view") h.emit("agent_view_changed", { agentId: "child" });
				if (change === "recording") h.f8();
			};
			const h = harness(false, true, { search: async () => {
				move(++searches === 1 ? "first search" : "second search");
				return { hits: [hit()], skipped: 0 };
			} });
			h.choose = (_title, rows) => {
				listed = true;
				move("list");
				return rows[0];
			};
			await h.command("search friday");
			const name = `${change} during ${stage}`;
			assert.equal(listed, stage !== "first search", name);
			assert.equal(searches, stage === "second search" ? 2 : 1, name);
			assert.deepEqual(h.pages, [], name);
			assert.deepEqual(h.notices, [notice], name);
			assert.deepEqual(h.chat, [], name);
			if (change === "recording") h.raw("\x1b");
			h.assertIdle();
		}
	}
});

test("/voice search shows a chosen message only if the second read finds that same one", async () => {
	for (const hits of [[], [hit({ entryId: "u2" })], [hit({ sessionId: "other-chat" })]]) {
		let searches = 0;
		const h = harness(false, true, { search: async () => ({ hits: searches++ ? hits : [hit()], skipped: 0 }) });
		h.choose = (_title, rows) => rows[0];
		await h.command("search friday");
		assert.equal(searches, 2);
		assert.deepEqual(h.pages, []);
		assert.deepEqual(h.notices, ["That voice note changed. Run /voice search again."]);
	}
});

test("leaving the chat or a newer search ends a running search without a word", async () => {
	for (const event of ["session_before_switch", "session_clear", "session_shutdown", "newer search"]) {
		let running: AbortSignal | undefined;
		const h = harness(false, true, { search: (_ctx, query, options) => {
			if (query === "newer") return Promise.resolve({ hits: [], skipped: 0 });
			running = options!.signal!;
			const { promise, reject } = Promise.withResolvers<never>();
			running.addEventListener("abort", () => reject(new Error("/synthetic/private words")));
			return promise;
		} });
		const search = h.command("search friday");
		if (event === "newer search") await h.command("search newer");
		else h.events.get(event)!();
		await search;
		assert.ok(running?.aborted, event);
		assert.deepEqual(h.notices, event === "newer search" ? ["No match in the voice notes of this project."] : [], event);
		assert.deepEqual(h.pages, [], event);
		h.assertIdle();
	}
});

test("/voice search starts only in the main chat's own TUI with a usable query, and never repeats it in a notice", async () => {
	let searches = 0;
	const search: VoiceSearch = async () => {
		searches++;
		throw new Error("cannot read /synthetic/private: friday");
	};
	for (const [variant, notice] of [
		["rpc", "Voice transcripts need the main chat in interactive OMP."],
		["no UI", "Voice transcripts need the main chat in interactive OMP."],
		["subagent", "Voice transcripts need the main chat in interactive OMP."],
		["agent view", "Return to the main chat for voice transcripts."],
		["recording", "Finish the current recording first."],
		["older OMP", "Voice search needs a newer OMP."],
	]) {
		const h = harness(false, true, { search });
		if (variant === "rpc") h.ctx.mode = "rpc";
		if (variant === "no UI") h.ctx.hasUI = false;
		if (variant === "subagent") h.ctx.agent.kind = "sub";
		if (variant === "agent view") h.emit("agent_view_changed", { agentId: "child" });
		if (variant === "recording") h.f8();
		if (variant === "older OMP") Object.assign(h.ctx.ui, { searchSelect: undefined });
		await h.command("search friday");
		assert.deepEqual(h.notices, [notice], variant);
	}
	const h = harness(false, true, { search });
	for (const args of ["search", "search --all", `search ${"x".repeat(257)}`]) await h.command(args);
	assert.deepEqual(h.notices, Array(3).fill("Use /voice search [--all] with 1 to 256 characters to find."));
	assert.equal(searches, 0);
	await h.command("search friday");
	assert.equal(searches, 1);
	assert.equal(h.notices.at(-1), "Native Voice hit an error. Its details stay out of the chat.");
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("a long message scrolls, wraps within the screen and ignores other keys", async () => {
	const h = harness(false, true, { search: async () => ({ hits: [hit({
		turn: Array.from({ length: 20 }, (_, i) => `row ${i}`).join("\n"),
		reply: `${"word ".repeat(9)}\n${"語".repeat(20)}`,
	})], skipped: 0 }) });
	h.choose = (_title, rows) => rows[0];
	let page: Page | undefined;
	let closed = false;
	h.ctx.ui.custom = async open => {
		page = open({ size: () => ({ columns: 24, rows: 14 }) }, undefined, undefined, () => { closed = true; });
	};
	await h.command("search friday");
	const body = () => page!.render(24).slice(2, -2);
	const start = body();
	assert.equal(start.length, 10);
	const press = (...keys: string[]) => {
		for (const key of keys) page!.handleInput(key);
		return body();
	};
	assert.deepEqual(press("\x1b[A", "x", " ", "\x1b[200~pasted\x1b[201~"), start);
	assert.equal(press("\x1b[B")[0], start[1]);
	assert.deepEqual(press("\x1bOA"), start);
	assert.equal(press("\x1b[6;129~")[0], start.at(-1));
	const end = press(...Array(9).fill("\x1b[6~"));
	assert.deepEqual(press("\x1b[B"), end);
	// Wide characters fill two cells each. Every wrapped row of quoted text keeps its indent.
	assert.deepEqual(end.slice(-3).map(row => row.trimEnd()), ["  word", `  ${"語".repeat(11)}`, `  ${"語".repeat(9)}`]);
	assert.ok(end.every(row => row.startsWith("  ") || row === "Next reply:"));
	assert.equal(closed, false);
	page!.handleInput("\x1b[27;129u");
	assert.equal(closed, true);
});

test("a failing command or shortcut shows a fixed notice, never the error's text", async t => {
	const data = privateData(t);
	const note = data.note(1);
	data.transcribe(note, "Ship it on Friday.");
	const h = harness(false, true, { transcriber: fakeTranscriber() });
	h.branch = [entry("u1", said([text("private words"), note.block]))];
	h.choose = (_title, rows) => rows[0];
	h.ctx.ui.editor = async () => { throw new Error("cannot show: private words. Ship it on Friday."); };
	await h.command("transcripts");
	h.ctx.sessionManager.getBranch = () => { throw new Error("private words"); };
	await h.command("retry");
	h.ctx.ui.getEditorText = () => { throw new Error("private draft"); };
	h.f8();
	await settle();
	assert.deepEqual(h.notices, Array(3).fill("Native Voice hit an error. Its details stay out of the chat."));
	assert.equal(h.sessions.length, 0);
	assert.deepEqual(h.chat, []);
	h.assertIdle();
});

test("F4 and F8 describe recording and attaching audio, not a transcription mode", () => {
	const h = harness();
	for (const key of ["f4", "f8"]) {
		assert.match(h.descriptions.get(key)!, /attach it as audio/, key);
		assert.doesNotMatch(h.descriptions.get(key)!, /transcri/i, key);
	}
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

test("a transcript that finishes during a recording changes neither its alarm nor its release", async t => {
	const data = privateData(t);
	const note = data.note(1);
	for (const alarmed of [false, true]) {
		const queue = fakeTranscriber();
		const alarm = alarmStub();
		const h = harness(true, true, { alerts: alarm.alerts, transcriber: queue });
		h.branch = [entry("u1", said([note.block]))];
		await h.bind();
		h.flush();
		h.hold();
		if (alarmed) alarm.on.start("continuous");
		const transcript = data.transcribe(note, "Ship it on Friday.");
		queue.ready();
		h.flush();
		assert.deepEqual(h.saved, [savedFor("u1", 0, transcript)]);
		assert.equal(alarm.closed, 0);
		h.release();
		assert.equal(alarm.closed, 1);
		h.sessions[0].finish();
		await settle();
		h.flush();
		assert.deepEqual(h.sent, [!alarmed]);
		assert.deepEqual(h.chat, []);
		h.assertIdle();
		rmSync(transcriptDirectory(), { recursive: true });
	}
});
