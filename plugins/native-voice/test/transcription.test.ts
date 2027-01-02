import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { storeWav } from "../src/archive.ts";
import { createTranscriber, type Transcriber, type TranscriberOptions, type WorkerRequest } from "../src/transcription.ts";
import {
	pendingVoiceJobs, readTranscript, TRANSCRIPT_ENTRY, transcriptDirectory, type VoiceJob,
} from "../src/transcripts.ts";

const POSIX = process.platform !== "win32";
let temp: string;
let model: string;
const started: Transcriber[] = [];

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-transcription-"));
	model = join(temp, "whisper-tiny-ov");
	mkdirSync(model);
});

afterEach(() => {
	for (const transcriber of started.splice(0)) transcriber.stop();
	rmSync(temp, { recursive: true, force: true });
});

const sha = (digit: string) => digit.repeat(64);

/** A sent note whose archive file exists. */
function note(digit: string, name = digit): VoiceJob {
	const sourcePath = join(temp, `${name}.wav`);
	writeFileSync(sourcePath, "RIFF");
	return { sha256: sha(digit), sourcePath };
}

function record(sha256: string) {
	return {
		version: 1 as const, sha256, kind: "machine" as const, engine: "openvino-whisper" as const,
		model: "whisper-tiny-ov", language: "auto" as const, createdAt: "2026-01-02T03:04:05.678Z", text: "Synthetic words.",
	};
}

async function until(condition: () => boolean, what: string, ms = 3_000) {
	for (const deadline = Date.now() + ms; !condition();) {
		if (Date.now() > deadline) assert.fail(`still waiting for ${what}`);
		await sleep(2);
	}
}

interface Run { request: WorkerRequest; signal: AbortSignal; exit(code?: number): void }

/** A transcriber with a fake worker: each run waits until the test ends it, or until it is aborted. */
function harness(env: Record<string, string | undefined> = {}, options: TranscriberOptions = {}) {
	const runs: Run[] = [];
	const transcripts = new Set<string>();
	let active = 0;
	let most = 0;
	let reads = 0;
	const transcriber = createTranscriber({
		env: { OMP_NATIVE_VOICE_MODEL: model, ...env },
		jobs: branch => branch as VoiceJob[],
		read: sha256 => {
			reads++;
			return transcripts.has(sha256) ? record(sha256) : undefined;
		},
		directory: () => join(temp, "transcripts"),
		retryMs: 5,
		busyMs: 20,
		timeoutMs: 1_000,
		run(request, signal) {
			const { promise, resolve } = Promise.withResolvers<number | undefined>();
			most = Math.max(most, ++active);
			signal.addEventListener("abort", () => resolve(undefined), { once: true });
			runs.push({ request, signal, exit: resolve });
			return promise.finally(() => { active--; });
		},
		...options,
	});
	started.push(transcriber);
	return {
		transcriber, runs, transcripts,
		get most() { return most; },
		get reads() { return reads; },
		succeed(run: Run) {
			transcripts.add(run.request.sha256);
			run.exit(0);
		},
	};
}

test("without a model folder nothing is read or scheduled, and status says how to turn it on", () => {
	let read = 0;
	const transcriber = createTranscriber({
		env: {},
		jobs: () => { read++; return []; },
		run: () => assert.fail("no worker without a setup"),
	});
	assert.equal(transcriber.enabled, false);
	transcriber.reconcile([note("a")]);
	transcriber.reconcile([note("a")], true);
	transcriber.stop();
	assert.equal(read, 0);
	assert.match(transcriber.status(), /off.*OMP_NATIVE_VOICE_MODEL.*Whisper or Qwen3-ASR model folder.*no CPU fallback/);
});

test("settings that are not absolute local paths or known languages leave it off and name only the variable", () => {
	const file = join(temp, "file.txt");
	writeFileSync(file, "Kubernetes, Grafana");
	const cases: [Record<string, string>, string][] = [
		[{ OMP_NATIVE_VOICE_MODEL: "models/whisper" }, "OMP_NATIVE_VOICE_MODEL"],
		[{ OMP_NATIVE_VOICE_MODEL: join(temp, "missing") }, "OMP_NATIVE_VOICE_MODEL"],
		[{ OMP_NATIVE_VOICE_MODEL: file }, "OMP_NATIVE_VOICE_MODEL"],
		[{ OMP_NATIVE_VOICE_PYTHON: "python3" }, "OMP_NATIVE_VOICE_PYTHON"],
		[{ OMP_NATIVE_VOICE_PYTHON: join(temp, "venv", "bin", "python") }, "OMP_NATIVE_VOICE_PYTHON"],
		[{ OMP_NATIVE_VOICE_GPU_PYTHON: "python.exe" }, "OMP_NATIVE_VOICE_GPU_PYTHON"],
		[{ OMP_NATIVE_VOICE_GPU_PYTHON: join(temp, "venv", "Scripts", "python.exe") }, "OMP_NATIVE_VOICE_GPU_PYTHON"],
		// A file, but no Windows program.
		[{ OMP_NATIVE_VOICE_GPU_PYTHON: file }, "OMP_NATIVE_VOICE_GPU_PYTHON"],
		[{ OMP_NATIVE_VOICE_LANGUAGE: "fr" }, "OMP_NATIVE_VOICE_LANGUAGE"],
		[{ OMP_NATIVE_VOICE_VOCAB: "vocab.txt" }, "OMP_NATIVE_VOICE_VOCAB"],
		[{ OMP_NATIVE_VOICE_VOCAB: join(temp, "missing.txt") }, "OMP_NATIVE_VOICE_VOCAB"],
	];
	for (const [env, variable] of cases) {
		const transcriber = createTranscriber({
			env: { OMP_NATIVE_VOICE_MODEL: model, ...env },
			run: () => assert.fail("no worker without a valid setup"),
		});
		assert.equal(transcriber.enabled, false, variable);
		transcriber.reconcile([note("a")]);
		const status = transcriber.status();
		assert.match(status, new RegExp(`off: ${variable} `));
		assert.ok(!status.includes(temp), status);
	}
	assert.equal(createTranscriber({ env: { OMP_NATIVE_VOICE_MODEL: model, OMP_NATIVE_VOICE_LANGUAGE: "EN" } }).enabled, true);
});

test("repeated triggers start one worker at a time and one per note, newest first", async () => {
	const h = harness();
	const older = note("a");
	const newer = note("b");
	const branch = [older, newer, { ...newer }];
	assert.equal(h.transcriber.enabled, true);
	assert.match(h.transcriber.status(), /no voice notes awaiting transcription/);
	for (let trigger = 0; trigger < 3; trigger++) h.transcriber.reconcile(branch);
	assert.equal(h.runs.length, 1);
	assert.deepEqual(h.runs[0].request, {
		sha256: sha("b"), sourcePath: newer.sourcePath, directory: join(temp, "transcripts"), model, language: "auto",
	});
	assert.equal(h.transcriber.status(),
		"Transcription on · 2 voice notes in this branch's queue: 0 transcribed, 1 running, 1 queued.");
	h.succeed(h.runs[0]);
	await until(() => h.runs.length === 2, "the older note");
	assert.equal(h.runs[1].request.sha256, sha("a"));
	h.transcriber.reconcile(branch);
	h.succeed(h.runs[1]);
	await sleep(30);
	h.transcriber.reconcile(branch);
	assert.equal(h.runs.length, 2);
	assert.equal(h.most, 1);
	assert.equal(h.transcriber.status(), "Transcription on · 2 voice notes in this branch's queue: 2 transcribed.");
});

test("notes with a valid transcript are never sent to the worker", async () => {
	const h = harness();
	h.transcripts.add(sha("a"));
	h.transcriber.reconcile([note("a"), note("b")]);
	h.transcriber.reconcile([note("a"), note("b")], true);
	assert.deepEqual(h.runs.map(run => run.request.sha256), [sha("b")]);
	h.succeed(h.runs[0]);
	await sleep(30);
	assert.equal(h.runs.length, 1);
});

/** Archives synthetic notes for this test only. Each comes as its sent message and its Qwen3-ASR transcript's entry. */
function archive(t: TestContext) {
	const dataHome = process.env.XDG_DATA_HOME;
	process.env.XDG_DATA_HOME = join(temp, "data");
	t.after(() => {
		if (dataHome === undefined) delete process.env.XDG_DATA_HOME;
		else process.env.XDG_DATA_HOME = dataHome;
	});
	return (id: string, level: number) => {
		const wav = Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVE", "latin1"), Buffer.alloc(480, level)]);
		const sha256 = createHash("sha256").update(wav).digest("hex");
		const sourcePath = storeWav("session-1", wav, new Date(Date.UTC(2026, 0, 2, 3, 4, level)));
		const block = { type: "audio", mimeType: "audio/wav", data: `blob:sha256:${sha256}`, sourcePath };
		const transcript = { ...record(sha256), engine: "openvino-qwen3-asr", model: "qwen3-asr-int8" };
		return {
			sha256, transcript,
			message: { type: "message", id, message: { role: "user", content: [block] } },
			entry: { type: "custom", customType: TRANSCRIPT_ENTRY, data: { entryId: id, index: 0, transcript } },
		};
	};
}

test("a note whose Qwen3-ASR transcript is in the branch is not queued again, not even on retry", async t => {
	const sent = archive(t);
	const older = sent("u1", 1);
	const newer = sent("u2", 2);
	const h = harness({}, { jobs: pendingVoiceJobs });
	let ready = false;
	h.transcriber.setOnReady!(() => { ready = true; });
	const branch: unknown[] = [older.message, newer.message, newer.entry];
	h.transcriber.reconcile(branch);
	h.transcriber.reconcile(branch, true);
	assert.deepEqual(h.runs.map(run => run.request.sha256), [older.sha256]);
	assert.equal(h.transcriber.status(),
		"Transcription on · 1 voice note in this branch's queue: 0 transcribed, 1 running.");
	h.succeed(h.runs[0]);
	await until(() => ready, "the older note");
	// The branch's entry is enough: no private transcript is left.
	h.transcripts.clear();
	branch.push(older.entry);
	h.transcriber.reconcile(branch);
	h.transcriber.reconcile(branch, true);
	await sleep(30);
	assert.equal(h.runs.length, 1);
	assert.match(h.transcriber.status(), /no voice notes awaiting transcription/);
	// An entry of an unsupported engine is no transcript, so its note is queued.
	const unsupported = { ...older.transcript, engine: "openvino-other" };
	h.transcriber.reconcile([older.message, { ...older.entry, data: { ...older.entry.data, transcript: unsupported } }]);
	assert.deepEqual(h.runs.map(run => run.request.sha256), [older.sha256, older.sha256]);
});

test("the worker gets the notes and the transcript folder of the OMP profile in use, and of no other", t => {
	const profile = process.env.OMP_PROFILE;
	t.after(() => {
		if (profile === undefined) delete process.env.OMP_PROFILE;
		else process.env.OMP_PROFILE = profile;
	});
	const sent = archive(t);
	process.env.OMP_PROFILE = "";
	const standard = sent("u1", 1);
	process.env.OMP_PROFILE = "work";
	const work = sent("u2", 2);
	const branch = [standard.message, work.message];
	for (const [name, note, folder] of [["work", work, join("profiles", "work")], ["", standard, ""]] as const) {
		process.env.OMP_PROFILE = name;
		const h = harness({}, { jobs: pendingVoiceJobs, read: readTranscript, directory: transcriptDirectory });
		h.transcriber.reconcile(branch);
		assert.equal(h.transcriber.status(),
			"Transcription on · 1 voice note in this branch's queue: 0 transcribed, 1 running.");
		assert.deepEqual(h.runs.map(({ request }) => [request.sha256, request.directory]),
			[[note.sha256, join(temp, "data", "omp-native-voice", folder, "transcripts")]]);
	}
	process.env.OMP_PROFILE = "../work";
	const h = harness({}, { jobs: pendingVoiceJobs, read: readTranscript, directory: transcriptDirectory });
	h.transcriber.reconcile(branch);
	assert.deepEqual(h.runs, []);
});

test("a worker's Qwen3-ASR sidecar finishes its note, but one of an unsupported engine does not", async t => {
	const { sha256, message, transcript } = archive(t)("u1", 1);
	const h = harness({}, { jobs: pendingVoiceJobs, read: readTranscript, directory: transcriptDirectory });
	let ready = 0;
	h.transcriber.setOnReady!(() => { ready++; });
	const save = (engine: string) => {
		mkdirSync(transcriptDirectory(), { recursive: true, mode: 0o700 });
		writeFileSync(join(transcriptDirectory(), `${sha256}.json`), JSON.stringify({ ...transcript, engine }), { mode: 0o600 });
	};
	h.transcriber.reconcile([message]);
	save("openvino-other");
	h.runs[0].exit(0);
	await until(() => h.runs.length === 2, "a retry");
	assert.equal(ready, 0);
	save("openvino-qwen3-asr");
	h.runs[1].exit(0);
	await until(() => ready === 1, "the transcript");
	h.transcriber.reconcile([message]);
	h.transcriber.reconcile([message], true);
	await sleep(30);
	assert.equal(h.runs.length, 2);
	assert.equal(ready, 1);
	assert.match(h.transcriber.status(), /1 transcribed\.$/);
});

test("draining a backlog reads each transcript a bounded number of times, and a reconcile reads them all afresh", async () => {
	const h = harness();
	const backlog: VoiceJob[] = Array.from({ length: 40 }, (_, index) => {
		const sourcePath = join(temp, `backlog-${index}.wav`);
		writeFileSync(sourcePath, "RIFF");
		return { sha256: index.toString(16).padStart(64, "0"), sourcePath };
	});
	const [oldest] = backlog;
	const elsewhere = backlog.at(-2)!;
	h.transcriber.reconcile(backlog);
	// Another process finishes the note next in line while the newest runs.
	h.transcripts.add(elsewhere.sha256);
	for (let ran = 0; ran < backlog.length - 1; ran++) {
		await until(() => h.runs.length === ran + 1, `run ${ran + 1}`);
		h.succeed(h.runs[ran]);
	}
	await sleep(30);
	assert.equal(h.runs.length, backlog.length - 1);
	assert.ok(!h.runs.some(run => run.request.sha256 === elsewhere.sha256), "the other process' transcript counts");
	assert.equal(h.most, 1);
	assert.ok(h.reads <= 2 * backlog.length, `${h.reads} reads for ${backlog.length} notes`);
	assert.equal(h.transcriber.status(), "Transcription on · 40 voice notes in this branch's queue: 40 transcribed.");
	h.transcripts.delete(oldest.sha256);
	const before = h.reads;
	h.transcriber.reconcile(backlog);
	assert.equal(h.reads - before, backlog.length, "nothing stays known past a reconcile");
	assert.equal(h.runs.length, backlog.length);
	assert.equal(h.runs.at(-1)!.request.sha256, oldest.sha256, "a deleted transcript is made again");
});

test("a failing worker is retried with growing waits, then only /voice retry tries again", async () => {
	const h = harness();
	const branch = [note("a")];
	h.transcriber.reconcile(branch);
	for (let attempt = 1; attempt <= 3; attempt++) {
		await until(() => h.runs.length === attempt, `attempt ${attempt}`);
		h.runs[attempt - 1].exit(1);
	}
	await sleep(120);
	h.transcriber.reconcile(branch);
	assert.equal(h.runs.length, 3);
	assert.match(h.transcriber.status(), /1 voice note in this branch's queue: 0 transcribed, 1 failed \(\/voice retry\)\.$/);
	h.transcriber.reconcile(branch, true);
	assert.equal(h.runs.length, 4);
	h.succeed(h.runs[3]);
	await until(() => /1 transcribed/.test(h.transcriber.status()), "the transcript");
});

test("a worker that reports success without a valid transcript has failed", async () => {
	const h = harness();
	h.transcriber.reconcile([note("a")]);
	h.runs[0].exit(0);
	await until(() => h.runs.length === 2, "a retry");
	h.succeed(h.runs[1]);
	await sleep(30);
	assert.equal(h.runs.length, 2);
	assert.match(h.transcriber.status(), /1 transcribed\.$/);
});

test("a refused WAV is tried from its other archive path, a missing one is never sent, and neither loops", async () => {
	const h = harness();
	const original = note("a");
	const fork = note("a", "fork");
	const gone = { sha256: sha("c"), sourcePath: join(temp, "gone.wav") };
	h.transcriber.reconcile([gone, original, fork]);
	assert.equal(h.runs.length, 1);
	assert.equal(h.runs[0].request.sourcePath, fork.sourcePath);
	h.runs[0].exit(3);
	await until(() => h.runs.length === 2, "the other path");
	assert.equal(h.runs[1].request.sourcePath, original.sourcePath);
	h.runs[1].exit(3);
	await sleep(30);
	h.transcriber.reconcile([gone, original, fork]);
	assert.equal(h.runs.length, 2);
	assert.match(h.transcriber.status(), /2 voice notes in this branch's queue: 0 transcribed, 2 failed/);
	writeFileSync(gone.sourcePath, "RIFF");
	h.transcriber.reconcile([gone, original, fork], true);
	assert.equal(h.runs.length, 3);
	assert.equal(h.runs[2].request.sourcePath, fork.sourcePath);
});

test("a broken setup pauses every note until /voice retry", async () => {
	const h = harness();
	const branch = [note("a"), note("b")];
	h.transcriber.reconcile(branch);
	h.runs[0].exit(2);
	await sleep(30);
	h.transcriber.reconcile(branch);
	assert.equal(h.runs.length, 1);
	assert.match(h.transcriber.status(), /paused.*\/voice retry/);
	h.transcriber.reconcile(branch, true);
	assert.equal(h.runs.length, 2);
	assert.equal(h.runs[1].request.sha256, sha("b"));
	assert.match(h.transcriber.status(), /1 running/);
});

test("without a GPU every note pauses, and the hint names the way out", async () => {
	const python = join(temp, "python.exe");
	writeFileSync(python, "");
	const setups: [Record<string, string>, number, RegExp][] = [
		[{}, 5, /paused: OpenVINO found no GPU.*no CPU fallback.*GPU driver.*\/voice retry.*set OMP_NATIVE_VOICE_GPU_PYTHON/],
		[{ OMP_NATIVE_VOICE_GPU_PYTHON: python }, 5, /paused: OpenVINO found no GPU.*no CPU fallback.*GPU driver.*\/voice retry\.$/],
		[{}, 2, /paused.*OMP_NATIVE_VOICE_PYTHON names.*\/voice retry/],
		[{ OMP_NATIVE_VOICE_GPU_PYTHON: python }, 2, /paused.*OMP_NATIVE_VOICE_GPU_PYTHON names.*\/voice retry/],
	];
	for (const [env, code, hint] of setups) {
		const h = harness(env);
		const branch = [note("a"), note("b")];
		h.transcriber.reconcile(branch);
		h.runs[0].exit(code);
		await sleep(30);
		h.transcriber.reconcile(branch);
		assert.equal(h.runs.length, 1);
		assert.match(h.transcriber.status(), hint);
		assert.ok(!h.transcriber.status().includes(temp));
		h.transcriber.reconcile(branch, true);
		assert.equal(h.runs.length, 2);
	}
});

test("each new transcript is announced once, after the queue has moved on", async () => {
	const h = harness();
	const running: number[] = [];
	h.transcriber.setOnReady!(() => { running.push(h.runs.length); });
	h.transcripts.add(sha("c"));
	const branch = [note("a"), note("b"), note("c")];
	h.transcriber.reconcile(branch);
	await sleep(10);
	assert.deepEqual(running, [], "a transcript from before is not new");
	h.succeed(h.runs[0]);
	await until(() => running.length === 1, "the first transcript");
	assert.deepEqual(running, [2], "the next note is already running");
	// Success without a transcript, a crash and a refusal announce nothing.
	h.runs[1].exit(0);
	await until(() => h.runs.length === 3, "the retry");
	h.runs[2].exit(1);
	await until(() => h.runs.length === 4, "the second retry");
	h.runs[3].exit(3);
	await sleep(30);
	assert.equal(running.length, 1);
	h.transcriber.reconcile(branch, true);
	h.succeed(h.runs[4]);
	await until(() => running.length === 2, "the second transcript");
	h.transcriber.reconcile(branch);
	h.transcriber.reconcile(branch, true);
	await sleep(10);
	assert.equal(running.length, 2, "known transcripts are not announced again");
	assert.equal(h.runs.length, 5);
});

test("a transcript that another process finished while a note waited is announced without a second run", async () => {
	const h = harness();
	let ready = 0;
	h.transcriber.setOnReady!(() => { ready++; });
	const branch = [note("a")];
	// Waiting for the lock.
	h.transcriber.reconcile(branch);
	h.runs[0].exit(4);
	h.transcripts.add(sha("a"));
	await until(() => ready === 1, "the other process' transcript");
	h.transcriber.reconcile(branch);
	await sleep(30);
	assert.equal(ready, 1);
	assert.equal(h.runs.length, 1);
	// Waiting for the next try.
	h.transcriber.reconcile([note("b")]);
	h.runs[1].exit(1);
	h.transcripts.add(sha("b"));
	await until(() => ready === 2, "the transcript found before the retry");
	assert.equal(h.runs.length, 2);
});

test("a ready callback that throws, rejects, reconciles or stops leaves the queue intact", async () => {
	const h = harness();
	const branch = [note("a"), note("b"), note("c"), note("d")];
	const callbacks: (() => void)[] = [
		() => { throw new Error("synthetic"); },
		() => Promise.reject(new Error("synthetic")),
		() => h.transcriber.reconcile(branch),
		() => h.transcriber.stop(),
	];
	let calls = 0;
	h.transcriber.setOnReady!(() => callbacks[calls++]());
	h.transcriber.reconcile(branch);
	for (let ran = 0; ran < branch.length; ran++) {
		await until(() => h.runs.length === ran + 1, `run ${ran + 1}`);
		h.succeed(h.runs[ran]);
		await until(() => calls === ran + 1, `call ${ran + 1}`);
	}
	await sleep(10);
	assert.equal(h.runs.length, branch.length);
	assert.equal(h.most, 1);
	assert.match(h.transcriber.status(), /no voice notes awaiting transcription/);
});

test("another OMP holding the worker lock delays the whole queue without counting as a failure", async () => {
	const h = harness({}, { busyMs: 50 });
	h.transcriber.reconcile([note("a"), note("b")]);
	for (let busy = 1; busy <= 3; busy++) {
		await until(() => h.runs.length === busy, `try ${busy}`);
		assert.equal(h.runs[busy - 1].request.sha256, sha("b"));
		h.runs[busy - 1].exit(4);
		await sleep(5);
		assert.equal(h.runs.length, busy, "waits before the next try");
		assert.match(h.transcriber.status(), /Waiting for another transcription/);
	}
	await until(() => h.runs.length === 4, "the lock");
	h.succeed(h.runs[3]);
	await until(() => h.runs.length === 5, "the next note");
	assert.equal(h.runs[4].request.sha256, sha("a"));
});

test("a branch switch replaces the queue and stops the worker for a note that left it", async () => {
	const h = harness();
	const first = [note("a"), note("b")];
	h.transcriber.reconcile(first);
	h.transcriber.reconcile([note("c")]);
	assert.equal(h.runs[0].signal.aborted, true);
	await until(() => h.runs.length === 2, "the new branch");
	assert.equal(h.runs[1].request.sha256, sha("c"));
	h.succeed(h.runs[1]);
	await sleep(30);
	assert.equal(h.runs.length, 2);
	assert.equal(h.transcriber.status(), "Transcription on · 1 voice note in this branch's queue: 1 transcribed.");
	h.transcriber.reconcile(first);
	assert.equal(h.runs.length, 3, "the stopped note did not fail");
	assert.equal(h.runs[2].request.sha256, sha("b"));
	assert.equal(h.most, 1);
});

test("stop ends the worker and empties the queue; the next reconcile starts again", async () => {
	const h = harness();
	const branch = [note("a"), note("b")];
	h.transcriber.reconcile(branch);
	h.transcriber.stop();
	h.transcriber.stop();
	assert.equal(h.runs[0].signal.aborted, true);
	await sleep(30);
	assert.equal(h.runs.length, 1);
	assert.match(h.transcriber.status(), /no voice notes awaiting transcription/);
	h.transcriber.reconcile(branch);
	await until(() => h.runs.length === 2, "the restart");
	assert.equal(h.runs[1].request.sha256, sha("b"));
});

test("a worker over the time limit is stopped and counts as a failure", async () => {
	const h = harness({}, { timeoutMs: 20 });
	h.transcriber.reconcile([note("a")]);
	await until(() => h.runs.length === 3 && h.runs[2].signal.aborted, "three timeouts");
	await sleep(120);
	assert.equal(h.runs.length, 3);
	assert.match(h.transcriber.status(), /1 failed/);
});

test("a worker that throws or a branch that cannot be read does not break the session", async () => {
	let broken = true;
	const h = harness({}, {
		jobs: branch => {
			if (broken) throw new Error("unreadable");
			return branch as VoiceJob[];
		},
	});
	h.transcriber.reconcile([note("a")]);
	assert.match(h.transcriber.status(), /no voice notes awaiting transcription/);
	broken = false;
	h.transcriber.reconcile([note("a")]);
	assert.equal(h.runs.length, 1);
	const thrown = harness({}, { run: () => { throw new Error("no worker"); } });
	thrown.transcriber.reconcile([note("a")]);
	await until(() => /0 transcribed, 1 failed/.test(thrown.transcriber.status()), "bounded retries");
});

/** An interpreter stand-in: a shell script that keeps what it was given next to itself. */
function interpreter(body: string) {
	const path = join(temp, "venv", "bin", "python");
	mkdirSync(join(temp, "venv", "bin"), { recursive: true });
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
	return path;
}

function alive(pid: number) {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
}

/**
 * A transcriber whose worker is a shell script. It runs `serve` for each request, with the note's digit in $note.
 * There, `save` makes the note's transcript, `hold` waits for release() and `log` adds a word to the log. The log
 * also gets "start" for each process, the digit of each note and "end" when a process finds its stdin closed.
 */
function batch(serve: string, options: TranscriberOptions = {}) {
	const python = interpreter(`base=$0
log() { echo "$*" >> "$base.log"; }
save() { : > "$base.$note.done"; }
hold() { until [ -e "$base.go" ]; do sleep 0.01; done; }
log "start $$"
while IFS= read -r request; do
	note=\${request#*'"sha256":"'}
	note=$(printf %.1s "$note")
	log "$note"
	${serve}
done
log end`);
	const lines = () => existsSync(`${python}.log`) ? readFileSync(`${python}.log`, "utf8").trimEnd().split("\n") : [];
	let ready = 0;
	const transcriber = createTranscriber({
		env: { OMP_NATIVE_VOICE_MODEL: model, OMP_NATIVE_VOICE_PYTHON: python, PATH: process.env.PATH },
		jobs: branch => branch as VoiceJob[],
		read: sha256 => existsSync(`${python}.${sha256[0]}.done`) ? record(sha256) : undefined,
		directory: () => join(temp, "transcripts"),
		retryMs: 60_000,
		...options,
	});
	transcriber.setOnReady!(() => { ready++; });
	started.push(transcriber);
	return {
		transcriber,
		get ready() { return ready; },
		/** The log in one line, without the process IDs. */
		get log() { return lines().map(line => line.split(" ")[0]).join(" "); },
		/** The process ID of each start. */
		get pids() { return lines().filter(line => line.startsWith("start ")).map(line => Number(line.slice(6))); },
		release() { writeFileSync(`${python}.go`, ""); },
	};
}

test("the worker is Python in isolated mode, reads its request on stdin and inherits no secrets", { skip: !POSIX }, async () => {
	// Without a line feed after the request, read fails.
	const python = interpreter(`printf '%s\\n' "$@" > "$0.args"
env > "$0.env"
IFS= read -r request || exit 1
printf '%s\\n' "$request" > "$0.request"
: > "$0.done"
echo 0
cat > "$0.rest"
: > "$0.closed"`);
	const vocab = join(temp, "vocab.txt");
	writeFileSync(vocab, "Kubernetes, Grafana");
	const gpuPython = join(temp, "python.exe");
	writeFileSync(gpuPython, "");
	const voice = note("a");
	const transcriber = createTranscriber({
		env: {
			OMP_NATIVE_VOICE_MODEL: model, OMP_NATIVE_VOICE_PYTHON: python, OMP_NATIVE_VOICE_LANGUAGE: "de",
			OMP_NATIVE_VOICE_VOCAB: vocab, OMP_NATIVE_VOICE_GPU_PYTHON: gpuPython, PATH: process.env.PATH,
			WSL_INTEROP: "/run/WSL/1_interop", WSLENV: "SYNTHETIC_API_KEY", SYNTHETIC_API_KEY: "synthetic-secret",
		},
		jobs: branch => branch as VoiceJob[],
		read: sha256 => existsSync(`${python}.done`) ? record(sha256) : undefined,
		directory: () => join(temp, "transcripts"),
	});
	started.push(transcriber);
	transcriber.reconcile([voice]);
	await until(() => existsSync(`${python}.closed`), "the end of the worker's input");
	assert.match(transcriber.status(), /1 transcribed\.$/);
	assert.equal(readFileSync(`${python}.rest`, "utf8"), "", "nothing follows the request");
	const [isolated, noBytecode, worker, ...rest] = readFileSync(`${python}.args`, "utf8").trimEnd().split("\n");
	assert.deepEqual([isolated, noBytecode, rest], ["-I", "-B", ["--batch"]]);
	assert.ok(isAbsolute(worker) && worker.endsWith(join("src", "transcribe.py")), worker);
	assert.deepEqual(JSON.parse(readFileSync(`${python}.request`, "utf8")), {
		sha256: sha("a"), sourcePath: voice.sourcePath, directory: join(temp, "transcripts"), model, language: "de", vocab,
		gpuPython,
	});
	const inherited = readFileSync(`${python}.env`, "utf8");
	assert.match(inherited, /^WSL_INTEROP=\/run\/WSL\/1_interop$/m);
	assert.doesNotMatch(inherited, /synthetic-secret|OMP_NATIVE_VOICE|WSLENV/);
});

test("notes in a row share one worker process, which gets one at a time and ends with the queue", { skip: !POSIX }, async () => {
	// Note c is acknowledged in two parts.
	const b = batch(`if [ $note = c ]; then printf 0; hold; save; echo; else save; echo 0; fi`);
	const branch = [note("a"), note("b"), note("c")];
	b.transcriber.reconcile(branch);
	await until(() => b.log === "start c", "the newest note");
	await sleep(50);
	assert.equal(b.log, "start c", "half an acknowledgment completes nothing");
	assert.match(b.transcriber.status(), /0 transcribed, 1 running, 2 queued\.$/);
	// A note sent meanwhile is next, so the worker was given none ahead.
	b.transcriber.reconcile([...branch, note("d")]);
	b.release();
	await until(() => b.log === "start c d b a end", "the whole queue");
	await until(() => !alive(b.pids[0]), "the worker's exit");
	assert.equal(b.ready, 4);
	assert.match(b.transcriber.status(), /4 transcribed\.$/);
	b.transcriber.reconcile([note("e")]);
	await until(() => b.log === "start c d b a end start e end", "a new process for a later note");
	await until(() => !alive(b.pids[1]), "its exit");
	assert.equal(b.ready, 5);
});

test("a failure ends the worker process, the next note gets a new one, and none stays for the retry", { skip: !POSIX }, async () => {
	// Note b fails the first time.
	const b = batch(`if [ $note = b ] && [ ! -e "$base.tried" ]; then : > "$base.tried"; exit 1; fi; save; echo 0`);
	const branch = [note("a"), note("b"), note("c")];
	b.transcriber.reconcile(branch);
	await until(() => b.log === "start c b start a end", "the rest of the queue");
	await until(() => !b.pids.some(alive), "the exits");
	assert.match(b.transcriber.status(), /2 transcribed, 1 queued\.$/);
	b.transcriber.reconcile(branch, true);
	await until(() => b.log === "start c b start a end start b end", "the retry");
	await until(() => !b.pids.some(alive), "the last exit");
	assert.equal(b.ready, 3);
	assert.match(b.transcriber.status(), /3 transcribed\.$/);
});

const EXITS: [number, RegExp][] = [
	[2, /paused: the worker could not run/],
	[3, /1 transcribed, 1 failed/],
	[4, /1 transcribed, 1 queued\. Waiting for another transcription/],
	[5, /paused: OpenVINO found no GPU/],
];
for (const [code, status] of EXITS) {
	test(`exit code ${code} after an acknowledged note counts for the note after it`, { skip: !POSIX }, async () => {
		const b = batch(`[ $note = b ] || exit ${code}; save; echo 0`);
		b.transcriber.reconcile([note("a"), note("b")]);
		await until(() => status.test(b.transcriber.status()), "the outcome");
		assert.equal(b.log, "start b a");
		assert.equal(b.ready, 1);
		assert.ok(!alive(b.pids[0]));
	});
}

const BROKEN: [string, string][] = [
	["exits with code 0 but acknowledges nothing", "exit 0"],
	["exits after half an acknowledgment", "printf 0; exit 0"],
	["acknowledges twice", "printf '0\\n0\\n'; exec sleep 30"],
	["writes anything else", "echo 1; exec sleep 30"],
];
for (const [what, serve] of BROKEN) {
	test(`a worker that ${what} fails its note and is gone before the next one starts`, { skip: !POSIX }, async () => {
		const b = batch(`if [ $note = b ]; then ${serve}; fi; save; echo 0`);
		b.transcriber.reconcile([note("a"), note("b")]);
		await until(() => b.log === "start b start a end", "the next note");
		assert.ok(!alive(b.pids[0]));
		assert.equal(b.ready, 1);
		assert.match(b.transcriber.status(), /1 transcribed, 1 queued\.$/);
		await until(() => !alive(b.pids[1]), "the exit");
	});
}

test("a worker that acknowledges a note without a transcript gets no other note", { skip: !POSIX }, async () => {
	const b = batch(`[ $note = b ] || save; echo 0`);
	b.transcriber.reconcile([note("a"), note("b")]);
	await until(() => b.log === "start b end start a end", "a new process once the first has ended");
	assert.equal(b.ready, 1);
	assert.match(b.transcriber.status(), /1 transcribed, 1 queued\.$/);
	await until(() => !b.pids.some(alive), "the exits");
});

test("a worker that no longer reads is stopped, and the note it missed gets a new process", { skip: !POSIX }, async () => {
	const b = batch(`save; if [ $note = b ]; then exec <&-; echo 0; exec sleep 30; fi; echo 0`, { retryMs: 5 });
	b.transcriber.reconcile([note("a"), note("b")]);
	await until(() => b.log === "start b start a end", "the missed note");
	assert.ok(!alive(b.pids[0]));
	assert.equal(b.ready, 2);
	await until(() => !alive(b.pids[1]), "the exit");
});

test("a worker that stays after its input has ended is stopped, and no other runs beside it", { skip: !POSIX }, async () => {
	const b = batch(`save; echo 0; [ $note = b ] || exec sleep 30`);
	b.transcriber.reconcile([note("a")]);
	await until(() => b.ready === 1, "the first note");
	b.transcriber.reconcile([note("b")]);
	await sleep(50);
	assert.equal(b.log, "start a");
	assert.ok(alive(b.pids[0]));
	await until(() => b.log === "start a start b end", "the second note", 10_000);
	assert.ok(!alive(b.pids[0]));
	assert.equal(b.ready, 2);
	await until(() => !alive(b.pids[1]), "the exit");
});

test("a branch switch stops the worker process, and its late acknowledgment completes no note", { skip: !POSIX }, async () => {
	const b = batch(`if [ $note = b ]; then
		trap 'kill $!; echo 0; exit 0' TERM
		sleep 30 > /dev/null &
		log waiting
		wait
	fi
	hold; save; echo 0`);
	const older = note("a");
	b.transcriber.reconcile([older, note("b")]);
	await until(() => b.log === "start b waiting", "the newest note");
	b.transcriber.reconcile([older]);
	await until(() => b.log === "start b waiting start a", "the note that is left");
	assert.ok(!alive(b.pids[0]));
	await sleep(50);
	assert.equal(b.ready, 0);
	assert.match(b.transcriber.status(), /0 transcribed, 1 running\.$/);
	b.release();
	await until(() => b.log === "start b waiting start a end", "its own acknowledgment");
	assert.equal(b.ready, 1);
	await until(() => !alive(b.pids[1]), "the exit");
});

test("stop ends the worker process in the middle of a note, and the next reconcile starts a new one", { skip: !POSIX }, async () => {
	const b = batch("hold; save; echo 0");
	const branch = [note("a"), note("b")];
	b.transcriber.reconcile(branch);
	await until(() => b.log === "start b", "the newest note");
	b.transcriber.stop();
	await until(() => !alive(b.pids[0]), "the stop");
	await sleep(30);
	assert.equal(b.log, "start b");
	assert.equal(b.ready, 0);
	b.release();
	b.transcriber.reconcile(branch);
	await until(() => b.log === "start b start b a end", "the whole queue");
	assert.equal(b.ready, 2);
	await until(() => !alive(b.pids[1]), "the exit");
});

test("the time limit is for each note, not for the process that runs them", { skip: !POSIX }, async () => {
	// Three notes together take longer than the limit. Then note b hangs.
	const b = batch("[ $note = b ] && exec sleep 30; sleep 0.3; save; echo 0", { timeoutMs: 800 });
	b.transcriber.reconcile(["a", "b", "c", "d", "e"].map(digit => note(digit)));
	await until(() => b.log === "start e d c b start a end", "the notes around the one that hangs", 10_000);
	assert.ok(!alive(b.pids[0]));
	assert.equal(b.ready, 4);
	assert.match(b.transcriber.status(), /4 transcribed, 1 queued\.$/);
	await until(() => !alive(b.pids[1]), "the exit");
});

test("a worker past the time limit is killed", { skip: !POSIX }, async () => {
	const python = interpreter(`echo $$ >> "$0.pids"\nexec sleep 30`);
	const transcriber = createTranscriber({
		env: { OMP_NATIVE_VOICE_MODEL: model, OMP_NATIVE_VOICE_PYTHON: python, PATH: process.env.PATH },
		jobs: branch => branch as VoiceJob[],
		read: () => undefined,
		directory: () => join(temp, "transcripts"),
		timeoutMs: 1_000,
		retryMs: 60_000,
	});
	started.push(transcriber);
	transcriber.reconcile([note("a")]);
	await until(() => existsSync(`${python}.pids`) && readFileSync(`${python}.pids`, "utf8").endsWith("\n"), "the worker");
	const pid = Number(readFileSync(`${python}.pids`, "utf8"));
	await until(() => !alive(pid), "the kill");
	await until(() => /0 transcribed, 1 queued/.test(transcriber.status()), "the failure");
});

test("an interpreter that cannot start pauses transcription with a setup hint", { skip: !POSIX }, async () => {
	const python = interpreter("exit 0");
	chmodSync(python, 0o644);
	const transcriber = createTranscriber({
		env: { OMP_NATIVE_VOICE_MODEL: model, OMP_NATIVE_VOICE_PYTHON: python, PATH: process.env.PATH },
		jobs: branch => branch as VoiceJob[],
		read: () => undefined,
		directory: () => join(temp, "transcripts"),
	});
	started.push(transcriber);
	transcriber.reconcile([note("a")]);
	await until(() => /paused/.test(transcriber.status()), "the setup error");
	assert.ok(!transcriber.status().includes(temp));
});
