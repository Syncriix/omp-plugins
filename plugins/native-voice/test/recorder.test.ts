import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { listClips } from "../src/archive.ts";
import { startRecording } from "../src/recorder.ts";

const SESSION = "0198c0de-0000-7000-8000-000000000001";
const dataHome = process.env.XDG_DATA_HOME;
let temp: string;
let archive: string;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-recorder-"));
	process.env.XDG_DATA_HOME = temp;
	archive = join(temp, "omp-native-voice", "recordings", SESSION);
});

afterEach(() => {
	if (dataHome === undefined) delete process.env.XDG_DATA_HOME;
	else process.env.XDG_DATA_HOME = dataHome;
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
			assert.equal(statSync(clip.path).size, 44 + samples.length * 2);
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
	await assert.rejects(mic.recording.result, /No audio/);
	assert.equal(mic.cancelled, 1);
});

test("the watchdog saves the audio of a microphone that goes quiet", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const mic = microphone();
	await mic.open();
	mic.send(new Float32Array(24000).fill(0.25));
	t.mock.timers.tick(5000);
	const clip = await mic.recording.result;
	assert.equal(clip?.duration, 1);
	assert.match(clip?.warning ?? "", /No audio from the microphone for five seconds/);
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
