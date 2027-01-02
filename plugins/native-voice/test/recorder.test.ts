import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ALARM_HZ, createAlarm } from "../src/alarm.ts";
import { archivedClipId, listClips } from "../src/archive.ts";
import { startRecording } from "../src/recorder.ts";

const SESSION = "0198c0de-0000-7000-8000-000000000001";
const environment = Object.fromEntries(["XDG_DATA_HOME", "OMP_PROFILE", "PI_PROFILE"].map(name => [name, process.env[name]]));
let temp: string;
let archive: string;
let originals: string;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-recorder-"));
	for (const name of Object.keys(environment)) delete process.env[name];
	process.env.XDG_DATA_HOME = temp;
	archive = join(temp, "omp-native-voice", "recordings", SESSION);
	originals = join(temp, "omp-native-voice", "originals", SESSION);
});

afterEach(() => {
	for (const [name, value] of Object.entries(environment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(temp, { recursive: true, force: true });
});

// Controlled delivery lets us exercise cancellation at both sides of the async open.
function microphone({ stopError }: { stopError?: Error } = {}) {
	let receive: (error: Error | null, samples: Float32Array) => void;
	let cancelled = 0;
	let stopped = 0;
	const pending = Promise.withResolvers<{ stop(): void }>();
	const recording = startRecording({
		open(rate, callback) {
			assert.equal(rate, 24000);
			receive = callback;
			return { wait: () => pending.promise, cancel() { cancelled++; } };
		},
	}, SESSION);
	return {
		recording,
		async open() {
			pending.resolve({
				stop() {
					stopped++;
					if (stopError) throw stopError;
				},
			});
			await pending.promise;
		},
		failOpen: () => pending.reject(new Error("Device unavailable")),
		send: (samples: Float32Array) => receive(null, samples),
		fail: () => receive(new Error("Disconnected"), new Float32Array()),
		get cancelled() { return cancelled; },
		get stopped() { return stopped; },
	};
}

/** Synthetic audio. `level` gives its peak at each millisecond, in 16-bit steps: 33 is just over -60 dBFS. */
function audio(ms: number, level: (ms: number) => number): Float32Array {
	return Float32Array.from({ length: ms * 24 }, (_, i) => (i % 2 ? -1 : 1) * level(Math.floor(i / 24)) / 32768);
}

/**
 * One second of speech before and after a pause. The pause has room noise, because five seconds
 * of digital silence is lost input and adds a warning. Use level 0 for that.
 */
const paused = (ms: number, level = 6) => audio(2000 + ms, at => at < 1000 || at >= 1000 + ms ? 8000 : level);

/** The samples of `audio` as the recorder saves them. */
const pcm = (samples: Float32Array) => Buffer.from(Int16Array.from(samples, sample => sample * 32768).buffer);

/** Echo of a sound with smooth 120 ms pulses, one after the other. Each pulse has its own tones. */
function echo(pulses: (readonly number[])[], gain: number, room = 0): Float32Array {
	const length = 120 * 24;
	return Float32Array.from({ length: pulses.length * length }, (_, i) => {
		const tones = pulses[Math.floor(i / length)];
		const envelope = Math.sin(Math.PI * (i % length) / length) ** 2;
		const sound = tones.reduce((sum, hz) => sum + Math.sin(2 * Math.PI * hz * i / 24000), 0) / tones.length;
		return gain * envelope * sound + (i % 2 ? -room : room) / 32768;
	});
}
const [LOW, HIGH] = ALARM_HZ;

test("ready needs 100 ms of live input, not speech, whatever the buffer size", () => {
	const cases: [name: string, readyMs: number | undefined, ms: number, level: (ms: number) => number][] = [
		["warm start in a quiet room", 100, 1000, () => 6],
		["cold Bluetooth start", 640, 1240, ms => ms < 540 ? 1 + ms % 2 : 6 + ms % 25],
		["unmuted after a muted start", 1420, 2000, ms => ms < 1320 ? 0 : 6],
		["syllables through a noise gate", 620, 1000, ms => ms % 200 < 60 ? 260 : 0],
		["digital silence", undefined, 6000, () => 0],
		["digital floor of a muted input", undefined, 6000, () => 2],
		["invalid samples", undefined, 2000, () => NaN],
		["one loud pop", undefined, 2000, ms => ms >= 510 && ms < 570 ? 32767 : 0],
		["scattered clicks", undefined, 5000, ms => ms % 150 < 5 ? 32767 : 0],
	];
	for (const [name, readyMs, ms, level] of cases) {
		const samples = audio(ms, level);
		for (const size of [7, 481, 1200, samples.length]) {
			const mic = microphone();
			assert.equal(mic.recording.ready, false);
			let readyAt: number | undefined;
			for (let i = 0; i < samples.length; i += size) {
				mic.send(samples.subarray(i, i + size));
				if (mic.recording.ready) readyAt ??= Math.min(i + size, samples.length);
			}
			const expected = readyMs && Math.min(Math.ceil(readyMs * 24 / size) * size, samples.length);
			assert.equal(readyAt, expected, `${name}, buffers of ${size}`);
			if (!readyMs) assert.equal(mic.recording.liveMs, 0, `${name}, buffers of ${size}`);
			mic.recording.cancel();
		}
	}
});

test("room noise makes the microphone ready but is not speech", async () => {
	const mic = microphone();
	mic.send(audio(1000, ms => 6 + ms % 25));
	assert.equal(mic.recording.ready, true);
	assert.equal(mic.recording.liveMs, 1000);
	assert.equal(mic.recording.signal, false);
	assert.equal(mic.recording.noSignal, true);
	mic.recording.stop();
	assert.match((await mic.recording.result)?.warning ?? "", /microphone muted\?/);
});

/** The shape of a real note: 520 ms cold start, 6.46 s of speech with pauses, 7.46 s mute, then speech. */
const mutedNote = (pause: number) => audio(15440, ms => {
	if (ms < 520 || ms >= 6980 && ms < 14440) return 0;
	return ms < 6980 && (ms - 520) % 380 < 100 ? pause : 2000;
});

test("a cold start, 6.46 s of speech and a 7.46 s mute count as more than five live seconds", async () => {
	// 4.76 s of the live part is over the signal level. The pauses hold room noise, or nothing after a noise gate.
	for (const [pause, liveMs] of [[6, 6460], [0, 6360]]) {
		const samples = mutedNote(pause);
		for (const size of [7, 481, 1200, 24000]) {
			const mic = microphone();
			const label = `pauses at ${pause}, buffers of ${size}`;
			const until = (ms: number) => {
				const end = ms * 24;
				for (let i = Math.round(mic.recording.seconds * 24000); i < end; i += size) mic.send(samples.subarray(i, Math.min(i + size, end)));
				const { ready, liveMs, silenceMs } = mic.recording;
				return { ready, liveMs, silenceMs };
			};
			assert.deepEqual(until(520), { ready: false, liveMs: 0, silenceMs: 520 }, label);
			assert.deepEqual(until(6980), { ready: true, liveMs, silenceMs: 0 }, label);
			assert.deepEqual(until(7960), { ready: true, liveMs, silenceMs: 980 }, label);
			assert.deepEqual(until(7980), { ready: false, liveMs, silenceMs: 1000 }, label);
			assert.deepEqual(until(14440), { ready: false, liveMs, silenceMs: 7460 }, label);
			assert.deepEqual(until(14520), { ready: false, liveMs, silenceMs: 7460 }, label);
			assert.deepEqual(until(14540), { ready: true, liveMs: liveMs + 100, silenceMs: 0 }, label);
			assert.deepEqual(until(15440), { ready: true, liveMs: liveMs + 1000, silenceMs: 0 }, label);
			mic.recording.stop();
			const clip = await mic.recording.result;
			assert.ok(clip);
			// The note has the mute capped at three seconds. The original keeps every sample.
			assert.equal(clip.duration, 10.98, label);
			assert.equal(statSync(join(originals, basename(clip.path))).size, 44 + samples.length * 2, label);
		}
	}
});

test("a pause shorter than one second is live time; a longer silence needs new proof", () => {
	const mic = microphone();
	const after = (ms: number, level: number) => {
		mic.send(audio(ms, () => level));
		const { ready, liveMs, silenceMs } = mic.recording;
		return [ready, liveMs, silenceMs];
	};
	assert.deepEqual(after(200, 6), [true, 200, 0]);
	assert.deepEqual(after(980, 0), [true, 200, 980]);
	assert.deepEqual(after(20, 6), [true, 1200, 0]);
	assert.deepEqual(after(1000, 0), [false, 1200, 1000]);
	// A click during a mute is not a recovery, so it does not restart the silence.
	assert.deepEqual(after(20, 32767), [false, 1200, 1000]);
	assert.deepEqual(after(4000, 2), [false, 1200, 5000]);
	assert.deepEqual(after(80, 6), [false, 1200, 5000]);
	assert.deepEqual(after(20, 6), [true, 1300, 0]);
	// The next mute starts from zero.
	assert.deepEqual(after(1000, 0), [false, 1300, 1000]);
	mic.recording.cancel();
	// So does the next recording.
	const next = microphone();
	assert.deepEqual([next.recording.ready, next.recording.liveMs, next.recording.silenceMs], [false, 0, 0]);
	next.recording.cancel();
});

test("a microphone that sends no samples is not ready, and needs new proof when they return", t => {
	let clock = 0;
	t.mock.method(performance, "now", () => clock);
	const mic = microphone();
	clock = 6000;
	assert.equal(mic.recording.ready, false);
	mic.send(audio(300, () => 260));
	assert.equal(mic.recording.ready, true);
	assert.equal(mic.recording.signal, true);
	clock += 999;
	assert.equal(mic.recording.ready, true);
	clock += 1;
	assert.equal(mic.recording.ready, false);
	// It returns muted: speech from before the stall must not pass as a recovery.
	mic.send(audio(20, () => 0));
	assert.equal(mic.recording.ready, false);
	assert.equal(mic.recording.signal, false);
	assert.equal(mic.recording.liveMs, 300);
	mic.send(audio(100, () => 6));
	assert.equal(mic.recording.ready, true);
	assert.equal(mic.recording.liveMs, 400);
	mic.recording.cancel();
});

test("a stall after live input counts once in the silence when samples return", async t => {
	let clock = 0;
	t.mock.method(performance, "now", () => clock);
	const start = () => {
		const mic = microphone();
		clock += 100;
		mic.send(audio(6000, () => 260));
		/** Sends 100 ms buffers in real time, or all at once after a block. */
		const send = (ms: number, level: number, step = 100) => {
			for (let sent = 0; sent < ms; sent += 100) {
				clock += step;
				mic.send(audio(100, () => level));
			}
			const { ready, liveMs, silenceMs } = mic.recording;
			return [ready, liveMs, silenceMs];
		};
		return { mic, send };
	};

	const stalled = start();
	clock += 4000;
	// The caller adds a stall while it lasts.
	assert.equal(stalled.mic.recording.silenceMs, 0);
	assert.deepEqual(stalled.send(100, 0), [false, 6000, 4100]);
	assert.deepEqual(stalled.send(900, 0), [false, 6000, 5000]);
	assert.deepEqual(stalled.send(100, 6), [true, 6100, 0]);
	// The next silence starts from zero.
	assert.deepEqual(stalled.send(100, 0), [true, 6100, 100]);
	stalled.mic.recording.stop();
	assert.match((await stalled.mic.recording.result)?.warning ?? "", /five seconds of audio/);

	const middle = start();
	assert.deepEqual(middle.send(2000, 0), [false, 6000, 2000]);
	clock += 2000;
	assert.deepEqual(middle.send(1000, 0), [false, 6000, 5000]);
	middle.mic.recording.cancel();

	const short = start();
	clock += 600;
	assert.deepEqual(short.send(300, 0), [true, 6000, 900]);
	assert.deepEqual(short.send(100, 0), [false, 6000, 1000]);
	short.mic.recording.cancel();

	// Samples that waited while the thread was blocked are not lost time.
	const blocked = start();
	clock += 1200;
	assert.deepEqual(blocked.send(1200, 0, 0), [false, 6000, 1200]);
	assert.deepEqual(blocked.send(100, 0), [false, 6000, 1300]);
	blocked.mic.recording.cancel();

	// The time to open the microphone is not a stall.
	const opening = microphone();
	clock += 1300;
	opening.send(audio(100, () => 0));
	assert.equal(opening.recording.silenceMs, 100);
	opening.recording.cancel();
});

test("the echo of the ready sound is not speech or live time, and stays in the saved audio", async () => {
	const cue = echo([[LOW], [HIGH]], 0.25, 6);
	const room = audio(200, () => 6);
	for (const filtered of [true, false]) {
		const mic = microphone();
		mic.send(room);
		assert.equal(mic.recording.ready, true);
		if (filtered) mic.recording.cueStarted();
		mic.send(cue);
		mic.send(room);
		assert.equal(mic.recording.ready, true);
		// Without `cueStarted` the same echo passes as speech and as live time.
		assert.equal(mic.recording.signal, !filtered);
		if (filtered) assert.ok(mic.recording.liveMs >= 400 && mic.recording.liveMs <= 480, `${mic.recording.liveMs} ms`);
		else assert.equal(mic.recording.liveMs, 640);
		mic.recording.stop();
		const clip = await mic.recording.result;
		assert.ok(clip);
		if (filtered) assert.match(clip.warning ?? "", /microphone muted\?/);
		else assert.equal(clip.warning, undefined);
		const sent = [...room, ...cue, ...room].map(sample => Math.round(sample * 32768));
		const wav = readFileSync(clip.path);
		assert.equal(wav.length, 44 + sent.length * 2);
		assert.ok(sent.every((value, i) => wav.readInt16LE(44 + i * 2) === value), "the archive has the original samples");
	}
});

test("no level or timing of the actual ready sound passes as speech", async () => {
	const played: Float32Array[] = [];
	const alarm = createAlarm(class {
		write(samples: Float32Array) { played.push(samples); }
		stop() {}
	}, { start: assert.fail, error: assert.fail });
	alarm.update({ elapsedMs: 100, inputMs: 100, ready: true, signal: false, liveMs: 100, silenceMs: 0 });
	alarm.close();
	assert.equal(played.length, 1);
	for (const gain of [1, 0.1, 0.01]) {
		for (const offset of [0, 137, 240, 400]) {
			const mic = microphone();
			mic.send(audio(200, () => 6));
			mic.recording.cueStarted();
			mic.send(audio(20, () => 6).subarray(0, offset));
			mic.send(played[0].map((sample, i) => sample * gain + (i % 2 ? -6 : 6) / 32768));
			mic.send(audio(200, () => 6));
			const label = `gain ${gain}, offset ${offset}`;
			assert.equal(mic.recording.ready, true, label);
			assert.equal(mic.recording.signal, false, label);
			mic.recording.stop();
			assert.match((await mic.recording.result)?.warning ?? "", /microphone muted\?/, label);
		}
	}
});

test("the real note shape gives one ready sound and one reminder, never a longer alarm", () => {
	for (const pause of [6, 0]) {
		const samples = mutedNote(pause);
		const mic = microphone();
		const events: string[] = [];
		let elapsedMs = 0;
		const alarm = createAlarm(class { write() {} stop() {} }, {
			ready() {
				events.push(`ready ${elapsedMs}`);
				mic.recording.cueStarted();
			},
			start(kind) {
				events.push(`${kind} ${elapsedMs}`);
				mic.recording.alarmStarted();
			},
			error: assert.fail,
		});
		while (elapsedMs < 15440) {
			mic.send(samples.subarray(elapsedMs * 24, (elapsedMs + 80) * 24));
			elapsedMs += 80;
			const { ready, signal, liveMs, silenceMs } = mic.recording;
			alarm.update({ elapsedMs, inputMs: elapsedMs, ready, signal, liveMs, silenceMs });
		}
		alarm.close();
		mic.recording.cancel();
		// Without room noise in the pauses, the first speech makes it ready.
		assert.deepEqual(events, [pause ? "ready 640" : "ready 720", "reminder 12000"]);
	}
});

test("the ready sound keeps earlier speech; speech after it still counts", async () => {
	const mic = microphone();
	mic.send(audio(200, () => 260));
	mic.recording.cueStarted();
	assert.equal(mic.recording.signal, true);
	assert.equal(mic.recording.liveMs, 200);
	mic.send(audio(1000, () => 6));
	assert.equal(mic.recording.signal, false);
	mic.send(audio(200, () => 260));
	assert.equal(mic.recording.signal, true);
	assert.equal(mic.recording.liveMs, 1400);
	mic.recording.stop();
	assert.equal((await mic.recording.result)?.warning, undefined);
});

test("noise ends the startup silence before the proof is complete", () => {
	const mic = microphone();
	mic.send(audio(1400, () => 0));
	assert.equal(mic.recording.silenceMs, 1400);
	mic.send(audio(20, () => 6));
	assert.equal(mic.recording.silenceMs, 0);
	assert.equal(mic.recording.ready, false);
	mic.recording.cancel();
});

test("the echo of an alarm cannot make a muted microphone ready or restart a mute", () => {
	const both = [LOW, HIGH];
	for (const gain of [1, 0.1, 0.01, 0.001]) {
		// Muted from the start: continuous pulses.
		const muted = microphone();
		muted.send(audio(640, () => 2));
		muted.recording.alarmStarted();
		muted.send(new Float32Array(137)); // Echo and frame boundaries don't line up.
		const alarm = echo([both, both, both, both, both], gain);
		for (let i = 0; i < alarm.length; i += 723) {
			muted.send(alarm.subarray(i, i + 723));
			assert.equal(muted.recording.ready, false, `gain ${gain}`);
		}
		assert.equal(muted.recording.liveMs, 0, `gain ${gain}`);
		muted.recording.cancel();

		// Muted after good audio: one short beep.
		const mic = microphone();
		mic.send(audio(6000, () => 260));
		mic.recording.cueStarted();
		mic.send(audio(5000, () => 0));
		mic.recording.alarmStarted();
		mic.send(echo([both], gain));
		const { ready, signal, liveMs, silenceMs } = mic.recording;
		assert.deepEqual({ ready, signal, liveMs }, { ready: false, signal: false, liveMs: 6000 }, `gain ${gain}`);
		assert.ok(silenceMs >= 5000 && silenceMs <= 5120, `gain ${gain}: ${silenceMs} ms`);
		mic.send(audio(100, () => 6));
		assert.equal(mic.recording.ready, true, `gain ${gain}`);
		assert.equal(mic.recording.silenceMs, 0, `gain ${gain}`);
		mic.recording.cancel();
	}
});

test("quiet room noise ends a mute through the gaps of the actual alarm; the alarm alone does not", () => {
	const played: Float32Array[] = [];
	const alarm = createAlarm(class {
		write(samples: Float32Array) { played.push(samples); }
		stop() {}
	}, { start() {}, error: assert.fail });
	alarm.update({ elapsedMs: 5000, inputMs: 5000, ready: false, signal: false, liveMs: 0, silenceMs: 5000 });
	alarm.close();
	assert.equal(played.length, 1);
	// Muted from the start, or after two good seconds.
	for (const goodMs of [0, 2000]) {
		for (const gain of [1, 0.1, 0.01]) {
			for (const offset of [0, 137, 240]) {
				const label = `${goodMs} ms good, gain ${gain}, offset ${offset}`;
				const mic = microphone();
				mic.send(audio(goodMs, () => 260));
				mic.send(audio(5000, () => 0));
				mic.recording.alarmStarted();
				mic.send(new Float32Array(offset));
				const pattern = played[0].map(sample => sample * gain);
				for (let n = 0; n < 5; n++) {
					for (let i = 0; i < pattern.length; i += 480) {
						mic.send(pattern.subarray(i, i + 480));
						assert.equal(mic.recording.ready, false, label);
						assert.equal(mic.recording.signal, false, label);
					}
				}
				assert.equal(mic.recording.liveMs, goodMs, label);

				// Unmuted: the same alarm, now over room noise far under the speech level.
				const unmuted = pattern.map((sample, i) => sample + (i % 2 ? -6 : 6) / 32768);
				let readyMs: number | undefined;
				for (let i = 0; i < unmuted.length; i += 480) {
					mic.send(unmuted.subarray(i, i + 480));
					if (mic.recording.ready) readyMs ??= (i + 480) / 24;
				}
				// The first gap, after the tap at 60–160 ms, is long enough to prove live input.
				assert.ok(readyMs && readyMs <= 300, `${label}: ${readyMs} ms`);
				assert.equal(mic.recording.silenceMs, 0, label);
				assert.equal(mic.recording.signal, false, label);
				mic.recording.cancel();
			}
		}
	}
});

test("an alarm discards a readiness proof that is not complete", () => {
	const mic = microphone();
	mic.send(audio(640, () => 0));
	mic.send(audio(80, () => 6));
	mic.recording.alarmStarted();
	mic.send(audio(80, () => 6));
	assert.equal(mic.recording.ready, false);
	mic.send(audio(20, () => 6));
	assert.equal(mic.recording.ready, true);
	mic.recording.cancel();
});

test("voice notes preserve sample order, clip peaks and produce private 24 kHz PCM WAV files", async () => {
	const mic = microphone();
	const rec = mic.recording;
	assert.equal(rec.seconds, 0);
	await mic.open();
	mic.send(Float32Array.of(-2, 2, -0.5, 0, 0.5, NaN));
	assert.equal(rec.peak, 1);
	mic.send(new Float32Array(23994).fill(0.25));
	assert.equal(rec.peak, 0.25);
	assert.equal(rec.seconds, 1);
	rec.stop();
	// On disk before any promise settles, so a stop during shutdown is enough.
	const saved = listClips(SESSION);
	assert.equal(saved.length, 1);
	rec.stop();
	assert.equal(mic.stopped, 1);
	const clip = await rec.result;
	assert.ok(clip);
	assert.deepEqual(clip, saved[0]);
	assert.equal(clip.duration, 1);
	const wav = readFileSync(clip.path);
	assert.equal(wav.toString("latin1", 0, 4), "RIFF");
	assert.equal(wav.readUInt32LE(4), wav.length - 8);
	assert.equal(wav.toString("latin1", 8, 16), "WAVEfmt ");
	assert.equal(wav.readUInt16LE(20), 1);
	assert.equal(wav.readUInt16LE(22), 1);
	assert.equal(wav.readUInt32LE(24), 24000);
	assert.equal(wav.readUInt32LE(28), 48000);
	assert.equal(wav.readUInt16LE(34), 16);
	assert.equal(wav.toString("latin1", 36, 40), "data");
	assert.equal(wav.readUInt32LE(40), 48000);
	assert.equal(wav.length, 48044);
	assert.deepEqual(Array.from({ length: 7 }, (_, i) => wav.readInt16LE(44 + i * 2)), [-32768, 32767, -16384, 0, 16384, 0, 8192]);
	assert.equal(dirname(clip.path), archive);
	assert.equal(statSync(clip.path).mode & 0o777, 0o600);
	assert.equal(statSync(archive).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(archive), [basename(clip.path)]);
});

test("identical recordings get their own dated files", async t => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-02T03:04:05.678Z") });
	const paths: string[] = [];
	for (let i = 0; i < 2; i++) {
		const mic = microphone();
		mic.send(new Float32Array(24000).fill(0.25));
		mic.recording.stop();
		const clip = await mic.recording.result;
		assert.ok(clip);
		paths.push(clip.path);
		t.mock.timers.tick(1);
	}
	assert.match(basename(paths[0]), /^2026-01-02T03-04-05-678Z-[0-9a-f]{16}\.wav$/);
	assert.match(basename(paths[1]), /^2026-01-02T03-04-05-679Z-[0-9a-f]{16}\.wav$/);
	assert.deepEqual(listClips(SESSION).map(clip => clip.path), [paths[1], paths[0]]);
});

test("cancel during opening releases even a late stream without a file", async () => {
	const mic = microphone();
	mic.recording.cancel();
	assert.equal(mic.cancelled, 1);
	assert.equal(await mic.recording.result, undefined);
	await mic.open();
	assert.equal(mic.stopped, 1);
	mic.send(new Float32Array(24000).fill(1));
	assert.equal(mic.recording.seconds, 0);
	assert.deepEqual(readdirSync(archive), []);
});

test("cancel after opening releases immediately and saves the note", async () => {
	const mic = microphone();
	await mic.open();
	mic.send(new Float32Array(24000).fill(0.25));
	mic.recording.cancel();
	assert.equal(mic.stopped, 1);
	assert.equal(mic.cancelled, 0);
	assert.equal(listClips(SESSION).length, 1);
	mic.recording.stop();
	assert.deepEqual(await mic.recording.result, listClips(SESSION)[0]);
	assert.equal(mic.stopped, 1);
});

test("a partial last buffer stops the microphone exactly at the five-minute limit", async () => {
	const mic = microphone();
	await mic.open();
	const chunk = new Float32Array(24001).fill(0.25);
	for (let i = 0; i < 300; i++) mic.send(chunk);
	assert.equal(mic.stopped, 1);
	const clip = await mic.recording.result;
	assert.ok(clip);
	assert.equal(clip.duration, 300);
	assert.match(clip.warning ?? "", /Five-minute limit/);
	assert.equal(statSync(clip.path).size, 44 + 300 * 48000);
	mic.recording.stop();
	assert.equal(listClips(SESSION).length, 1);
});

test("short and silent notes are saved with a warning", async () => {
	const short = microphone();
	short.send(Float32Array.of(0.5));
	short.recording.stop();
	const shortClip = await short.recording.result;
	assert.match(shortClip?.warning ?? "", /shorter than 0\.3 seconds/);
	assert.equal(shortClip?.duration, 1 / 24000);
	const silent = microphone();
	await silent.open();
	silent.send(new Float32Array(24000));
	silent.recording.stop();
	const silentClip = await silent.recording.result;
	assert.match(silentClip?.warning ?? "", /microphone muted\?/);
	assert.equal(silent.stopped, 1);
	assert.equal(listClips(SESSION).length, 2);
});

test("only 200 ms of signal within one second counts as speech, whatever the buffer size", async () => {
	const cases: [name: string, speech: boolean, ms: number, level: (ms: number) => number][] = [
		["noise floor of a muted input", false, 2000, () => 2],
		["steady noise under -60 dBFS", false, 2000, () => 32],
		["one 20 ms click", false, 2000, ms => ms >= 510 && ms < 530 ? 32767 : 0],
		["scattered clicks", false, 5000, ms => ms % 150 < 5 ? 32767 : 0],
		["180 ms of sound", false, 2000, ms => ms >= 500 && ms < 680 ? 8000 : 0],
		["200 ms of sound", true, 2000, ms => ms >= 500 && ms < 700 ? 8000 : 0],
		["200 ms of sound between frame edges", true, 2000, ms => ms >= 505 && ms < 705 ? 8000 : 0],
		["sustained sound just over -60 dBFS", true, 2000, () => 33],
		["quiet syllables with gaps", true, 2000, ms => ms % 200 < 60 ? 260 : 0],
		["speech after a long silence", true, 4000, ms => ms >= 3500 ? 260 : 0],
		["speech before a long silence", true, 4000, ms => ms < 500 ? 260 : 0],
	];
	for (const [name, speech, ms, level] of cases) {
		const samples = audio(ms, level);
		for (const size of [7, 481, 1200, samples.length]) {
			const mic = microphone();
			for (let i = 0; i < samples.length; i += size) mic.send(samples.subarray(i, i + size));
			mic.recording.stop();
			const clip = await mic.recording.result;
			assert.ok(clip);
			if (speech) assert.equal(clip.warning, undefined, `${name}, buffers of ${size}`);
			else assert.match(clip.warning ?? "", /microphone muted\?/, `${name}, buffers of ${size}`);
			// Held back or not, every sample is on disk.
			const original = join(originals, basename(clip.path));
			assert.equal(statSync(existsSync(original) ? original : clip.path).size, 44 + samples.length * 2);
		}
	}
});

test("the live no-signal state needs a full second, ignores a click and clears on sustained sound", () => {
	const mic = microphone();
	const after = (frames: number, peak: number) => {
		mic.send(audio(frames * 20, () => peak));
		return mic.recording.noSignal;
	};
	assert.equal(mic.recording.noSignal, false);
	assert.equal(after(49, 2), false);
	assert.equal(after(1, 2), true);
	assert.equal(after(1, 32767), true);
	assert.equal(after(8, 260), true);
	assert.equal(after(1, 260), false);
	// A pause between words is not a lost signal. A longer one is.
	assert.equal(after(40, 0), false);
	assert.equal(after(1, 0), true);
	mic.recording.cancel();
});

test("a stop before any audio fails visibly and leaves no file", async () => {
	const mic = microphone();
	mic.recording.stop();
	assert.equal(mic.cancelled, 1);
	await assert.rejects(mic.recording.result, /No audio arrived/);
	assert.deepEqual(readdirSync(archive), []);
});

test("open and stream failures without audio release the input and reach the user", async () => {
	const closed = microphone();
	closed.failOpen();
	await assert.rejects(closed.recording.result, /Device unavailable/);
	const mic = microphone();
	await mic.open();
	mic.fail();
	await assert.rejects(mic.recording.result, /Disconnected/);
	assert.equal(mic.stopped, 1);
	assert.deepEqual(readdirSync(archive), []);
});

test("a stream failure saves the audio received before it", async () => {
	const mic = microphone();
	await mic.open();
	mic.send(new Float32Array(24000).fill(0.25));
	mic.fail();
	assert.equal(listClips(SESSION).length, 1);
	const clip = await mic.recording.result;
	assert.equal(clip?.duration, 1);
	assert.match(clip?.warning ?? "", /incomplete: Disconnected/);
	assert.equal(mic.stopped, 1);
});

test("a microphone that fails to close does not lose the note", async () => {
	const mic = microphone({ stopError: new Error("Device is gone") });
	await mic.open();
	mic.send(new Float32Array(24000).fill(0.25));
	mic.recording.stop();
	const clip = await mic.recording.result;
	assert.equal(clip?.duration, 1);
	assert.match(clip?.warning ?? "", /Device is gone/);
});

test("the watchdog cancels a microphone that never opens", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const mic = microphone();
	t.mock.timers.tick(5000);
	assert.equal(mic.cancelled, 0, "allow the alarm to sound before declaring a dead device");
	t.mock.timers.tick(7000);
	await assert.rejects(mic.recording.result, /No audio/);
	assert.equal(mic.cancelled, 1);
});

test("the watchdog saves the audio of a microphone that goes quiet", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const mic = microphone();
	await mic.open();
	mic.send(new Float32Array(24000).fill(0.25));
	t.mock.timers.tick(12000);
	const clip = await mic.recording.result;
	assert.equal(clip?.duration, 1);
	assert.match(clip?.warning ?? "", /No audio from the microphone for twelve seconds/);
	assert.equal(mic.stopped, 1);
});

test("an unusable archive or session id fails before the microphone opens", () => {
	const closed = { open(): never { throw new Error("The microphone must stay closed."); } };
	assert.throws(() => startRecording(closed, "../escape"), /Invalid session id/);
	mkdirSync(join(temp, "omp-native-voice"));
	writeFileSync(join(temp, "omp-native-voice", "recordings"), "");
	assert.throws(() => startRecording(closed, SESSION), { code: /^(ENOTDIR|EEXIST)$/ });
});

test("a failed save releases the microphone and reaches the user", async () => {
	const mic = microphone();
	await mic.open();
	mic.send(new Float32Array(24000).fill(0.25));
	rmSync(archive, { recursive: true });
	writeFileSync(archive, "");
	mic.recording.stop();
	assert.equal(mic.stopped, 1);
	await assert.rejects(mic.recording.result, /Could not save the voice note/);
});

test("a long pause is capped in the note, and the full recording stays private under the same name", async () => {
	const samples = paused(10_000);
	const mic = microphone();
	for (let i = 0; i < samples.length; i += 1201) mic.send(samples.subarray(i, i + 1201));
	assert.equal(mic.recording.seconds, 12);
	mic.recording.stop();
	const clip = await mic.recording.result;
	assert.ok(clip);
	assert.equal(clip.duration, 5);
	assert.equal(clip.warning, undefined);
	// The list, and so /voice recover, has the note once, with the path and duration that the composer gets.
	assert.deepEqual(listClips(SESSION), [clip]);
	assert.equal(dirname(clip.path), archive);
	const wav = readFileSync(clip.path);
	assert.equal(archivedClipId(clip.path), createHash("sha256").update(wav).digest("hex").slice(0, 16));
	assert.equal(wav.readUInt32LE(4), wav.length - 8);
	assert.equal(wav.readUInt32LE(40), 5 * 48000);
	assert.ok(wav.subarray(44).equals(pcm(paused(3000))));

	const original = join(originals, basename(clip.path));
	const full = readFileSync(original);
	assert.equal(full.readUInt32LE(4), full.length - 8);
	assert.equal(full.readUInt32LE(40), 12 * 48000);
	assert.ok(full.subarray(44).equals(pcm(samples)));
	assert.equal(archivedClipId(original), undefined);
	assert.equal(statSync(original).mode & 0o777, 0o600);
	for (const directory of [originals, dirname(originals)]) assert.equal(statSync(directory).mode & 0o777, 0o700);
	for (const directory of [archive, originals]) assert.deepEqual(readdirSync(directory), [basename(clip.path)]);
});

test("a pause of exactly three seconds changes nothing and keeps no second file", async () => {
	const samples = paused(3000);
	const mic = microphone();
	mic.send(samples);
	mic.recording.stop();
	const clip = await mic.recording.result;
	assert.ok(clip);
	assert.equal(clip.duration, 5);
	assert.ok(readFileSync(clip.path).subarray(44).equals(pcm(samples)));
	assert.equal(existsSync(dirname(originals)), false);
});

test("cancelled, failed, silent and five-minute recordings keep their original and their warning", async () => {
	const cases: [name: string, chunks: Float32Array[], end: "cancel" | "fail" | "stop", duration: number, warning?: RegExp][] = [
		["cancelled", [paused(10_000)], "cancel", 5],
		["failed", [paused(10_000)], "fail", 5, /incomplete: Disconnected/],
		["silent", [new Float32Array(20 * 24000)], "stop", 3, /microphone muted\?/],
		["muted for ten seconds", [paused(10_000, 0)], "stop", 5, /five seconds of audio/],
		// The limit counts the time recorded, not the time left after the cut.
		["five minutes", [paused(10_000), new Float32Array(300 * 24000)], "stop", 8, /Five-minute limit/],
	];
	for (const [name, chunks, end, duration, warning] of cases) {
		const mic = microphone();
		await mic.open();
		for (const chunk of chunks) mic.send(chunk);
		if (end === "fail") mic.fail();
		else mic.recording[end]();
		// Both files are on disk before any promise settles.
		const [saved] = listClips(SESSION);
		const full = readFileSync(join(originals, basename(saved.path)));
		const clip = await mic.recording.result;
		assert.ok(clip, name);
		assert.deepEqual({ path: clip.path, duration: clip.duration }, saved, name);
		assert.equal(clip.duration, duration, name);
		if (warning) assert.match(clip.warning ?? "", warning, name);
		else assert.equal(clip.warning, undefined, name);
		const sent = Buffer.concat(chunks.map(pcm)).subarray(0, 300 * 48000);
		assert.ok(full.subarray(44).equals(sent), name);
		assert.equal(mic.stopped, 1, name);
		rmSync(archive, { recursive: true });
	}
});

test("without a place for the original, the note keeps every sample and says so", async () => {
	const samples = paused(10_000);
	const mic = microphone();
	writeFileSync(dirname(originals), "");
	mic.send(samples);
	mic.recording.stop();
	const clip = await mic.recording.result;
	assert.ok(clip);
	assert.equal(clip.duration, 12);
	assert.match(clip.warning ?? "", /original could not be saved separately/);
	assert.ok(readFileSync(clip.path).subarray(44).equals(pcm(samples)));
	assert.deepEqual(readdirSync(archive), [basename(clip.path)]);
});

test("five seconds at the digital floor after speech keeps even a recovered recording for review", async () => {
	const mic = microphone();
	assert.equal(mic.recording.signal, false);
	mic.send(audio(300, () => 260));
	assert.equal(mic.recording.signal, true);
	mic.send(audio(4980, () => 2));
	assert.equal(mic.recording.signal, false);
	assert.equal(mic.recording.silenceMs, 4980);
	mic.send(audio(20, () => 2));
	assert.equal(mic.recording.silenceMs, 5000);
	mic.send(audio(300, () => 260));
	assert.equal(mic.recording.silenceMs, 0);
	assert.equal(mic.recording.signal, true);
	mic.recording.stop();
	assert.match((await mic.recording.result)?.warning ?? "", /five seconds of audio/);
});

test("loud alarm bleed cannot switch itself off; speech still clears it", async () => {
	const mic = microphone();
	const stages: string[] = [];
	const echo: Float32Array[] = [];
	const alarm = createAlarm(class {
		write(samples: Float32Array) { echo.push(samples); }
		stop() { stages.push("stop"); }
	}, {
		start(stage) {
			stages.push(stage);
			mic.recording.alarmStarted();
		},
		error: assert.fail,
	});
	const tick = (elapsedMs: number) => alarm.update({
		elapsedMs, inputMs: mic.recording.seconds * 1000, signal: mic.recording.signal, silenceMs: mic.recording.silenceMs,
		ready: mic.recording.ready, liveMs: mic.recording.liveMs,
	});
	mic.send(audio(2000, () => 2));
	tick(2000);
	mic.send(new Float32Array(137)); // Echo and frame boundaries don't line up.
	for (const t of [3600, 5200, 6800, 8400]) {
		for (const samples of echo.splice(0)) {
			for (let i = 0; i < samples.length; i += 723) {
				mic.send(samples.subarray(i, i + 723));
				assert.equal(mic.recording.signal, false);
				assert.equal(mic.recording.ready, false);
			}
		}
		tick(t);
	}
	assert.deepEqual(stages, ["continuous"]);
	mic.send(audio(300, () => 260));
	tick(8700);
	assert.deepEqual(stages, ["continuous", "stop"]);
	alarm.close();
	mic.recording.stop();
	const note = await mic.recording.result;
	assert.ok(note);
	const data = readFileSync(note.path);
	assert.ok(data.length > 44 + 2 * 24000, "the original samples are still in the archive");
});
