import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync, chownSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
	realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const WORKER = fileURLToPath(new URL("../src/transcribe.py", import.meta.url));
const RECOGNIZER = fileURLToPath(new URL("../src/recognize.py", import.meta.url));
const PYTHON = "python3";
const skip = spawnSync(PYTHON, ["-I", "-B", "-c", "import fcntl"]).status === 0 ? false : "needs python3";
const asRoot = process.getuid?.() === 0 ? false : "needs root to give files another owner";
const SESSION = "session-1";

// Runs the worker as the plugin does, but the Python it starts recognize.py with is INTERPRETER.
// Neither script has a switch for tests; the file named by FAKE_ASR configures only this harness.
const HARNESS = `
import fcntl, json, os, runpy, signal, sys

with open(os.environ["FAKE_ASR"], encoding="utf-8") as file:
    options = json.load(file)
sys.executable = options["python"]
if "race" in options:
    path, content = options["race"]
    flock = fcntl.flock
    def racing(fd, operation):
        flock(fd, operation)
        with open(path, "w", encoding="utf-8") as file:
            file.write(content)
        os.chmod(path, 0o600)
    fcntl.flock = racing
if options.get("failRename"):
    def rename(*args, **kwargs):
        raise OSError("No space left on device")
    os.rename = rename
if "silence" in options:
    alarm = signal.alarm
    # Shortens the wait for a request, but not the time for a recording.
    signal.alarm = lambda seconds: alarm(options["silence"] if seconds < 300 else seconds)
del sys.argv[0]
runpy.run_path(sys.argv[0], run_name="__main__")
`;
const START = ["-I", "-B", "-c", HARNESS, WORKER];

// Stands in for both a Linux and a Windows Python: runs recognize.py with a fake OpenVINO that logs what it receives.
const INTERPRETER = `#!/usr/bin/env python3
import hashlib, itertools, json, os, runpy, sys, time, types

with open(os.environ["FAKE_ASR"], encoding="utf-8") as file:
    options = json.load(file)
with open(options["started"], "a", encoding="utf-8") as file:
    file.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd()}) + "\\n")
fail = options.get("fail")
devices = options.get("devices", ["CPU", "GPU"])
replies = iter(options.get("replies", []))
heard = iter(options.get("heard", []))
decodings = itertools.count(1)
fed = hashlib.sha256()

def log(event, **fields):
    with open(options["log"], "a", encoding="utf-8") as file:
        file.write(json.dumps({"event": event, **fields}) + "\\n")

class Pipeline:
    def __init__(self, model, device, **properties):
        log("load", pipeline=type(self).__name__, model=model, device=device, properties=properties,
            niceness=os.getpriority(os.PRIO_PROCESS, 0), telemetry=sys.modules["openvino_telemetry"] is not None)
        if fail == "load" or not any(name.split(".")[0] == device for name in devices):
            raise RuntimeError("No model in " + model)

    def generate(self, samples, **config):
        failing = fail if next(decodings) >= options.get("failFrom", 1) else None
        fed.update(samples.tobytes())
        log("generate", config=config, typecode=samples.typecode, count=len(samples), head=list(samples[:6]),
            fed=fed.hexdigest(), pid=os.getpid())
        # Native code writes past sys.stdout. None of it may reach the worker.
        os.write(1, b"native log\\n")
        os.write(2, b"native log\\n")
        if failing == "generate":
            raise RuntimeError("Recognized so far: a private sentence")
        if failing == "crash":
            os._exit(139)
        if failing == "hang":
            time.sleep(60)
        language = config["language"].strip("<|>") if "language" in config else next(heard, self.language)
        told = {"languages" if isinstance(language, list) else "language": language}
        return types.SimpleNamespace(texts=next(replies, [" Hello there. "]), **told)

class WhisperPipeline(Pipeline):
    language = "en"

class ASRPipeline(Pipeline):
    language = ["English"]

genai = types.ModuleType("openvino_genai")
genai.WhisperPipeline = WhisperPipeline
if not options.get("withoutAsr"):
    genai.ASRPipeline = ASRPipeline
sys.modules["openvino_genai"] = None if options.get("missing") else genai
openvino = types.ModuleType("openvino")
openvino.Core = lambda: types.SimpleNamespace(available_devices=devices)
sys.modules["openvino"] = openvino
sys.modules["openvino_telemetry"] = types.ModuleType("openvino_telemetry")
runpy.run_path(sys.argv[3].removeprefix("Z:"), run_name="__main__")
`;

interface Fake {
	/** The texts of each decoding in turn. Further ones get " Hello there. ". */
	replies?: string[][];
	/**
	 * What each decoding that names no language reports in turn: a string or null as `language`, a list as `languages`.
	 * Further ones report English: Whisper as a code, Qwen3-ASR as a list with its name.
	 */
	heard?: (string | string[] | null)[];
	/** What OpenVINO lists. A model loads only on one of these. */
	devices?: string[];
	fail?: "load" | "generate" | "crash" | "hang";
	/** The first decoding that fails, counted from 1. By default every one does. */
	failFrom?: number;
	/** Seconds a batch waits for a request, instead of the worker's own limit. */
	silence?: number;
	/** openvino_genai cannot be imported. */
	missing?: boolean;
	/** An older openvino_genai, which has no ASRPipeline. */
	withoutAsr?: boolean;
	/** Path and content of a file that another worker writes just before this one takes the lock. */
	race?: [string, string];
	failRename?: boolean;
}

let temp: string;
let root: string;
let directory: string;
let model: string;
let log: string;
let started: string;
/** The batch workers of a test, so that none outlives one that fails. */
const batches: ChildProcess[] = [];

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-worker-"));
	root = join(temp, "data", "omp-native-voice");
	directory = join(root, "transcripts");
	model = join(temp, "models", "whisper-base-int8");
	mkdirSync(model, { recursive: true });
	log = join(temp, "asr.jsonl");
	started = join(temp, "started.jsonl");
	executable(join(temp, "python"), INTERPRETER);
});

afterEach(() => {
	for (const worker of batches.splice(0)) worker.kill("SIGKILL");
	rmSync(temp, { recursive: true, force: true });
});

/** A Qwen3-ASR model folder. Only its config.json tells it from a Whisper one. */
function qwenModel() {
	const path = join(temp, "models", "qwen3-asr-int8");
	mkdirSync(path);
	writeFileSync(join(path, "config.json"), JSON.stringify({ model_type: "qwen3_asr" }));
	return path;
}

function executable(path: string, content: string, mode = 0o755) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, { mode });
	return path;
}

/** Configures the fake and returns the worker's environment. */
function environment(fake: Fake) {
	const options = join(temp, "fake.json");
	writeFileSync(options, JSON.stringify({ log, started, python: join(temp, "python"), ...fake }));
	return { PATH: `${join(temp, "bin")}:${process.env.PATH}`, FAKE_ASR: options };
}

function lines(path: string) {
	return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

/** Runs one job; returns the exit code and the calls to the fake. Whatever happens, the worker prints nothing. */
function run(request: Record<string, unknown>, fake: Fake = {},
	input = JSON.stringify({ directory, model, language: "auto", ...request })) {
	const result = spawnSync(PYTHON, START, { input, encoding: "utf8", timeout: 60_000, env: environment(fake) });
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "");
	const calls = lines(log);
	rmSync(log, { force: true });
	return { status: result.status, calls };
}

/** A request as the plugin sends it to a batch worker. */
function line(request: Record<string, unknown>) {
	return `${JSON.stringify({ directory, model, language: "auto", ...request })}\n`;
}

/** Starts a batch worker, which gets its requests one by one. */
function startBatch(fake: Fake = {}) {
	const worker = spawn(PYTHON, [...START, "--batch"], { env: environment(fake), stdio: ["pipe", "pipe", "pipe"] });
	batches.push(worker);
	let output = "";
	for (const stream of [worker.stdout, worker.stderr]) {
		stream.setEncoding("utf8").on("data", (text: string) => { output += text; });
	}
	worker.stdin.on("error", () => {}); // the worker can end before it reads
	/** Its exit code or signal, and all it ever printed. */
	const ended = once(worker, "close").then(([code, signal]) => ({ status: code ?? signal, output }));
	return {
		pid: worker.pid,
		ended,
		/** Sends a text. Resolves to what the worker prints next, which is nothing if it ends instead. */
		async send(text: string) {
			const before = output.length;
			worker.stdin.write(text);
			await Promise.race([once(worker.stdout, "data"), ended]);
			return output.slice(before);
		},
		/** Closes stdin, after a last text if there is one. */
		end(last?: string) {
			worker.stdin.end(last);
			return ended;
		},
		kill(signal: NodeJS.Signals) {
			worker.kill(signal);
			return ended;
		},
	};
}

function running(pid: number) {
	try {
		// The state follows the name in parentheses. A zombie has ended.
		return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return false;
	}
}

async function until(condition: () => boolean, what: string) {
	for (const deadline = Date.now() + 10_000; !condition(); await sleep(10)) {
		if (Date.now() > deadline) assert.fail(`still waiting for ${what}`);
	}
}

/** Whether the fake has got audio since the log was last removed. */
const hearing = () => existsSync(log) && /"generate".*\n$/.test(readFileSync(log, "utf8"));

/** A Windows venv as WSL shows it, with a `wslpath` that puts "Z:" before a path. */
function windowsPython(content = INTERPRETER, mode?: number) {
	executable(join(temp, "bin", "wslpath"), `#!/bin/sh\n[ "$1" = -w ] && printf 'Z:%s\\n' "$2"\n`);
	return executable(join(temp, "Windows venv", "Scripts", "python.exe"), content, mode);
}

interface Format { rate?: number; channels?: number; bits?: number; format?: number; declared?: number }

/** A WAV file. The defaults are those of Native Voice recordings: mono 24 kHz 16-bit PCM. */
function wav(data: Buffer, { rate = 24000, channels = 1, bits = 16, format = 1, declared = data.length }: Format = {}) {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + data.length, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(format, 20);
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(rate, 24);
	header.writeUInt32LE(rate * channels * bits / 8, 28);
	header.writeUInt16LE(channels * bits / 8, 32);
	header.writeUInt16LE(bits, 34);
	header.write("data", 36);
	header.writeUInt32LE(declared, 40);
	return Buffer.concat([header, data]);
}

function pcm(samples: ArrayLike<number>): Buffer {
	return Buffer.from(Int16Array.from(samples).buffer);
}

/** A 440 Hz tone at 24 kHz with half a second of silence from each of these seconds. */
function tone(seconds: number, silences: number[]) {
	const rate = 24000;
	return Int16Array.from({ length: seconds * rate }, (_, i) => silences.some(start => i >= start * rate
		&& i < (start + 0.5) * rate) ? 0 : Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / rate)));
}

/** Saves a file in the archive under the name Native Voice gives it and returns its job. */
function record(content: Buffer, session = SESSION, archive = root) {
	const sha256 = createHash("sha256").update(content).digest("hex");
	const sourcePath = join(archive, "recordings", session, `2026-01-02T03-04-05-678Z-${sha256.slice(0, 16)}.wav`);
	mkdirSync(dirname(sourcePath), { recursive: true, mode: 0o700 });
	writeFileSync(sourcePath, content, { mode: 0o600 });
	return { sha256, sourcePath };
}

/** A valid transcript, as another worker would have written it, with any fields replaced. */
function transcript(sha256: string, fields: Record<string, unknown> = {}) {
	return JSON.stringify({
		version: 1, sha256, kind: "machine", engine: "openvino-whisper", model: "whisper-tiny", language: "auto",
		createdAt: "2026-01-02T03:04:05.678Z", text: "Earlier result.", ...fields,
	});
}

const sidecar = (sha256: string) => JSON.parse(readFileSync(join(directory, `${sha256}.json`), "utf8"));

/** Writes a new file as private as the worker's own. */
function save(path: string, content: Buffer | string) {
	writeFileSync(path, content, { mode: 0o600 });
}

/** Holds the workers' lock from another process until the returned function is called. */
async function holdLock() {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const code = "import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)\n"
		+ "fcntl.flock(fd, fcntl.LOCK_EX)\nprint('locked', flush=True)\nsys.stdin.read()";
	const holder = spawn(PYTHON, ["-I", "-B", "-c", code, join(directory, ".lock")], { stdio: ["pipe", "pipe", "inherit"] });
	await once(holder.stdout, "data");
	return async () => {
		holder.stdin.end();
		await once(holder, "exit");
	};
}

/** The 16 kHz floats a model should get: every three samples become two, linearly interpolated. */
function resampled(samples: Int16Array) {
	const floats = new Float32Array(Math.floor(samples.length / 3) + Math.ceil(samples.length / 3));
	for (let i = 0; i < floats.length; i++) {
		const at = (i >> 1) * 3;
		floats[i] = i % 2 ? (samples[at + 1] + samples[at + 2]) / 65536 : samples[at] / 32768;
	}
	return floats;
}

test("a recording becomes a private machine transcript with exactly the sidecar fields", { skip }, () => {
	const job = record(wav(pcm(Array.from({ length: 12000 }, (_, i) => i))));
	const startedAt = Date.now();
	const { status, calls } = run(job, { replies: [["  Grüß dich, ich hab's verdammt eilig… ", ""]] });
	assert.equal(status, 0);
	const [load, generate, ...rest] = calls;
	assert.deepEqual(rest, []);
	assert.deepEqual(load, {
		event: "load", pipeline: "WhisperPipeline", model, device: "GPU", properties: {},
		niceness: Math.min(19, getPriority() + 10), telemetry: false,
	});
	assert.deepEqual(lines(started).map(({ argv }) => argv), [["-I", "-B", realpathSync(RECOGNIZER)]]);
	assert.deepEqual(generate.config, { task: "transcribe" });
	assert.equal(generate.typecode, "f");
	assert.equal(generate.count, 8000);
	assert.deepEqual(generate.head, [0, 1.5, 3, 4.5, 6, 7.5].map(value => value / 32768));
	const { createdAt, ...fields } = sidecar(job.sha256);
	assert.deepEqual(fields, {
		version: 1, sha256: job.sha256, kind: "machine", engine: "openvino-whisper", model: "whisper-base-int8",
		language: "auto", text: "Grüß dich, ich hab's verdammt eilig…",
	});
	assert.match(createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
	assert.ok(Date.parse(createdAt) >= startedAt - 1000 && Date.parse(createdAt) <= Date.now());
	assert.equal(statSync(join(directory, `${job.sha256}.json`)).mode & 0o777, 0o600);
	assert.equal(statSync(directory).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(directory).sort(), [".lock", `${job.sha256}.json`]);
});

test("the requested language and vocabulary reach Whisper", { skip }, () => {
	const vocab = join(temp, "vocabulary.txt");
	writeFileSync(vocab, "\ufeffOpenVINO, Debian,\n  Zürich ,,\r\nWhisper\n");
	const hotwords = "OpenVINO, Debian, Zürich, Whisper";
	const cases: [string, object, object][] = [
		["en", {}, { task: "transcribe", language: "<|en|>" }],
		["de", { vocab }, { task: "transcribe", language: "<|de|>", hotwords }],
		["auto", { vocab }, { task: "transcribe", hotwords }],
	];
	for (const [index, [language, options, config]] of cases.entries()) {
		const job = record(wav(pcm([index + 1])));
		const { status, calls } = run({ ...job, language, ...options });
		assert.equal(status, 0);
		assert.deepEqual(calls[1].config, config);
		assert.equal(sidecar(job.sha256).language, language);
	}
});

test("only a config.json with exactly the model type qwen3_asr selects Qwen3-ASR", { skip }, () => {
	const config = join(model, "config.json");
	const used = (content: Buffer | string | undefined, sample: number) => {
		if (content !== undefined) writeFileSync(config, content);
		const job = record(wav(pcm([sample])));
		const { status, calls } = run(job);
		return [status, calls[0].pipeline, sidecar(job.sha256).engine];
	};
	const others = [undefined, "", "{", "[]", '"qwen3_asr"', "{}", '{"model_type":"whisper"}', '{"model_type":"qwen3-asr"}',
		'{"model_type":"Qwen3_ASR"}', '{"model_type":"qwen3_asr "}', '{"model_type":["qwen3_asr"]}',
		'{"thinker_config":{"model_type":"qwen3_asr"}}', "[".repeat(60000), Buffer.from([0x7b, 0xeb])];
	for (const [index, content] of others.entries()) {
		assert.deepEqual(used(content, index + 1), [0, "WhisperPipeline", "openvino-whisper"], `case ${index}`);
	}
	// The folder is still named after Whisper: its name decides nothing.
	const qwen = JSON.stringify({ architectures: ["Qwen3ASRForConditionalGeneration"], model_type: "qwen3_asr" });
	assert.deepEqual(used(qwen, 100), [0, "ASRPipeline", "openvino-qwen3-asr"]);
});

test("Qwen3-ASR gets the language by name and the vocabulary as context, and its words stay as they are", { skip }, () => {
	const qwen = qwenModel();
	const vocab = join(temp, "vocabulary.txt");
	writeFileSync(vocab, "OpenVINO, Debian\nZürich");
	const empty = join(temp, "empty.txt");
	writeFileSync(empty, " ,\n");
	const words = "  Ähm, also… ähm,  I mean   Kubernetes.\n";
	const cases: [string, Record<string, string>, object][] = [
		["auto", {}, { max_new_tokens: 1024 }],
		["auto", { vocab: empty }, { max_new_tokens: 1024 }],
		["auto", { vocab }, { max_new_tokens: 1024, context: "OpenVINO, Debian, Zürich" }],
		["en", {}, { max_new_tokens: 1024, language: "English" }],
		["de", { vocab, gpuPython: windowsPython() },
			{ max_new_tokens: 1024, language: "German", context: "OpenVINO, Debian, Zürich" }],
	];
	for (const [index, [language, options, config]] of cases.entries()) {
		const job = record(wav(pcm([index + 1, 2, 3])));
		const { status, calls } = run({ ...job, model: qwen, language, ...options }, { replies: [[words]] });
		assert.equal(status, 0);
		const [load, generate, ...rest] = calls;
		assert.deepEqual(rest, []);
		assert.deepEqual(load, {
			event: "load", pipeline: "ASRPipeline", model: options.gpuPython ? `Z:${realpathSync(qwen)}` : qwen,
			device: "GPU", properties: {}, niceness: Math.min(19, getPriority() + 10), telemetry: false,
		});
		assert.deepEqual([generate.config, generate.typecode, generate.count], [config, "f", 2]);
		const { createdAt, ...fields } = sidecar(job.sha256);
		assert.deepEqual(fields, {
			version: 1, sha256: job.sha256, kind: "machine", engine: "openvino-qwen3-asr", model: "qwen3-asr-int8",
			language, text: words,
		});
	}
});

test("auto keeps to English and German: another guess is heard again in the language before it", { skip }, () => {
	// Evenly loud, so five windows: four of 18.16 s and the rest.
	const long = record(wav(pcm(new Int16Array(90 * 24000).fill(1000))));
	const { status, calls } = run(long, {
		heard: ["nl", "en", "cy", "de", "lb"],
		replies: [["Goedemorgen."], ["Grüezi."], ["Fine."], ["Da iawn."], ["Very good."], ["Also."], ["Moien."], ["Ade."]],
	});
	assert.equal(status, 0);
	const heard = calls.filter(call => call.event === "generate");
	assert.deepEqual(heard.map(call => call.config.language),
		[undefined, "<|de|>", undefined, undefined, "<|en|>", undefined, undefined, "<|de|>"]);
	assert.ok(heard.every(call => call.config.task === "transcribe"));
	for (const again of [1, 4, 7]) assert.equal(heard[again].count, heard[again - 1].count);
	const { text, language } = sidecar(long.sha256);
	assert.deepEqual([text, language], ["Grüezi. Fine. Very good. Also. Ade.", "auto"]);
	// Without a detected language there is nothing to correct.
	const unknown = run(record(wav(pcm([1]))), { heard: [null] });
	assert.deepEqual([unknown.status, unknown.calls.length], [0, 2]);
});

test("the detected language counts in every form in which OpenVINO reports it", { skip }, () => {
	const qwen = qwenModel();
	let sample = 0;
	const languages = (heard: string | string[] | null) => {
		const { status, calls } = run({ ...record(wav(pcm([++sample]))), model: qwen }, { heard: [heard] });
		assert.equal(status, 0);
		return calls.slice(1).map(call => call.config.language);
	};
	const wanted = ["en", "<|de|>", "English", "German", ["en"], ["de"], ["English"], ["German"]];
	// "None" is what Qwen3-ASR names without speech.
	const unknown = [null, "", [], [""], ["None"]];
	for (const heard of [...wanted, ...unknown]) assert.deepEqual(languages(heard), [undefined], JSON.stringify(heard));
	for (const heard of ["<|nl|>", "Dutch", ["nl"], ["Dutch"]]) {
		assert.deepEqual(languages(heard), [undefined, "German"], JSON.stringify(heard));
	}
	// Evenly loud, so three windows: two of 50.16 s and the rest.
	const long = record(wav(pcm(new Int16Array(150 * 24000).fill(1000))));
	const { status, calls } = run({ ...long, model: qwen }, {
		heard: [["Dutch"], ["English"], ["Welsh"]],
		replies: [["Goedemorgen."], ["Grüezi."], ["Fine."], ["Da iawn."], ["Very good."]],
	});
	assert.equal(status, 0);
	assert.deepEqual(calls.slice(1).map(call => [call.count, call.config.language]), [
		[802560, undefined], [802560, "German"], [802560, undefined], [794880, undefined], [794880, "English"],
	]);
	assert.equal(sidecar(long.sha256).text, "Grüezi. Fine. Very good.");
});

test("a Windows Python gets Windows paths, and what was said or hinted only through its pipe", { skip }, () => {
	const gpuPython = windowsPython();
	const vocab = join(temp, "vocabulary.txt");
	writeFileSync(vocab, "Grüezi");
	// Windows cannot follow a link with a Linux target.
	const linked = join(temp, "models", "linked");
	symlinkSync(model, linked);
	const job = record(wav(pcm([1, 2, 3, 4, 5, 6])));
	const { status, calls } = run({ ...job, model: linked, language: "de", vocab, gpuPython },
		{ replies: [[" Grüezi mitenand. "]] });
	assert.equal(status, 0);
	assert.deepEqual(lines(started), [
		{ argv: ["-I", "-B", `Z:${realpathSync(RECOGNIZER)}`], cwd: realpathSync(dirname(gpuPython)) },
	]);
	const [load, generate, ...rest] = calls;
	assert.deepEqual(rest, []);
	assert.deepEqual([load.model, load.device, load.telemetry], [`Z:${realpathSync(model)}`, "GPU", false]);
	assert.deepEqual(generate.config, { task: "transcribe", language: "<|de|>", hotwords: "Grüezi" });
	assert.equal(generate.count, 4);
	const { model: name, text } = sidecar(job.sha256);
	assert.deepEqual([name, text], ["linked", "Grüezi mitenand."]);
	assert.deepEqual(readdirSync(directory).sort(), [".lock", `${job.sha256}.json`]);
});

test("a Windows Python that cannot start or finds no GPU is a setup error, and one that dies is not", { skip }, () => {
	const job = record(wav(pcm([1])));
	const cases: [() => string, Fake, number, number][] = [
		[() => windowsPython("#!/bin/sh\nexit 0\n"), {}, 2, 0],
		[() => windowsPython("#!/bin/sh\necho Invalid argument\nexit 1\n"), {}, 2, 0],
		[() => windowsPython(INTERPRETER, 0o644), {}, 2, 0],
		[() => {
			const gpuPython = windowsPython();
			executable(join(temp, "bin", "wslpath"), "#!/bin/sh\nexit 1\n");
			return gpuPython;
		}, {}, 2, 0],
		[windowsPython, { devices: ["CPU"] }, 5, 1],
		[windowsPython, { fail: "crash" }, 1, 2],
	];
	for (const [index, [python, fake, code, count]] of cases.entries()) {
		rmSync(join(temp, "Windows venv"), { recursive: true, force: true });
		const { status, calls } = run({ ...job, gpuPython: python() }, fake);
		assert.deepEqual([status, calls.length], [code, count], `case ${index}`);
		assert.deepEqual(readdirSync(directory), [".lock"]);
	}
});

test("a stopped worker ends the recognizer before it exits, and a killed one leaves none behind", { skip }, async () => {
	const qwen = qwenModel();
	const cases: ["SIGTERM" | "SIGKILL", Record<string, string>][] = [
		["SIGTERM", {}], ["SIGTERM", { gpuPython: windowsPython() }], ["SIGKILL", {}],
		["SIGTERM", { model: qwen }], ["SIGKILL", { model: qwen }],
	];
	for (const [index, [signal, request]] of cases.entries()) {
		const job = record(wav(pcm([index + 1])));
		const worker = spawn(PYTHON, START, { env: environment({ fail: "hang" }), stdio: ["pipe", "ignore", "ignore"] });
		const exit = once(worker, "exit");
		worker.stdin.end(JSON.stringify({ ...job, directory, model, language: "auto", ...request }));
		await until(hearing, "the recognizer");
		const { pid } = lines(log).at(-1);
		rmSync(log);
		assert.ok(running(pid));
		worker.kill(signal);
		assert.deepEqual(await exit, signal === "SIGTERM" ? [1, null] : [null, "SIGKILL"]);
		if (signal === "SIGKILL") await until(() => !running(pid), "the recognizer's end");
		assert.ok(!running(pid));
		assert.deepEqual(readdirSync(directory), [".lock"]);
	}
});

test("a batch loads the model once and hears every recording by itself", { skip }, async () => {
	const vocab = join(temp, "vocabulary.txt");
	writeFileSync(vocab, "Debian");
	const qwen = qwenModel();
	const gpuPython = windowsPython();
	const setups: Record<string, string>[] = [{}, { gpuPython }, { model: qwen }, { model: qwen, gpuPython }];
	for (const [index, setup] of setups.entries()) {
		// The second recording is heard as Dutch and so again in German: the English before it was another recording's.
		const batch = startBatch({
			heard: ["en", "nl"], replies: [["First."], ["Goedemorgen."], ["Zweitens."], ["Third."]],
		});
		const [a, b, c] = [index + 1, index + 11, index + 21];
		const jobs = [
			{ ...record(wav(pcm([a, a, a]))), vocab },
			record(wav(pcm([b, b, b, b, b, b]))),
			{ ...record(wav(pcm([c, c, c, c, c, c, c, c, c]))), language: "en" },
		];
		const texts = ["First.", "Zweitens.", "Third."];
		const descriptors: number[] = [];
		for (const [at, job] of jobs.entries()) {
			assert.equal(await batch.send(line({ ...job, ...setup })), "0\n");
			// The answer comes only after the transcript is saved.
			assert.equal(sidecar(job.sha256).text, texts[at]);
			assert.equal(sidecar(job.sha256).engine, setup.model ? "openvino-qwen3-asr" : "openvino-whisper");
			descriptors.push(readdirSync(`/proc/${batch.pid}/fd`).length);
		}
		assert.deepEqual(descriptors, [descriptors[0], descriptors[0], descriptors[0]]);
		const [load, ...decodings] = lines(log);
		assert.equal(load.event, "load");
		assert.deepEqual(decodings.map(call => call.event), ["generate", "generate", "generate", "generate"]);
		assert.deepEqual(decodings.map(call => call.head),
			[[a, a], [b, b, b, b], [b, b, b, b], [c, c, c, c, c, c]].map(head => head.map(value => value / 32768)));
		assert.deepEqual(decodings.map(call => call.config.language),
			[undefined, undefined, ...(setup.model ? ["German", "English"] : ["<|de|>", "<|en|>"])]);
		assert.deepEqual(decodings.map(call => call.config.hotwords ?? call.config.context),
			["Debian", undefined, undefined, undefined]);
		const [{ pid }] = decodings;
		assert.ok(decodings.every(call => call.pid === pid));
		assert.equal(lines(started).length, 1);
		assert.ok(running(pid));
		assert.deepEqual(await batch.end(), { status: 0, output: "0\n0\n0\n" });
		assert.ok(!running(pid));
		for (const path of [log, started]) rmSync(path);
	}
});

test("a batch ends with its input: at once without a request, else after the last one", { skip }, async () => {
	const job = record(wav(pcm([1])));
	assert.deepEqual(await startBatch().end(), { status: 0, output: "" });
	assert.deepEqual(await startBatch().end(line(job).slice(0, 40)), { status: 3, output: "" });
	assert.equal(existsSync(directory), false);
	assert.deepEqual(await startBatch().end(line(job)), { status: 0, output: "0\n" });
	assert.equal(sidecar(job.sha256).text, "Hello there.");
});

test("a batch holds the lock from its first recognition to its end, but known transcripts need none", { skip }, async () => {
	const [known, first, second, third] = [1, 2, 3, 4].map(sample => record(wav(pcm([sample]))));
	mkdirSync(directory, { recursive: true });
	save(join(directory, `${known.sha256}.json`), transcript(known.sha256));
	const release = await holdLock();
	try {
		const busy = startBatch();
		assert.equal(await busy.send(line(known)), "0\n");
		assert.equal(await busy.send(line(first)), "");
		assert.deepEqual(await busy.ended, { status: 4, output: "0\n" });
	} finally {
		await release();
	}
	const batch = startBatch();
	assert.equal(await batch.send(line(known)), "0\n");
	assert.deepEqual(lines(started), []);
	assert.equal(await batch.send(line(first)), "0\n");
	const { pid } = lines(log).at(-1);
	assert.equal(run(third).status, 4);
	assert.equal(await batch.send(line(known)), "0\n");
	assert.equal(await batch.send(line(second)), "0\n");
	assert.equal(lines(log).at(-1).pid, pid);
	assert.equal(run(third).status, 4);
	assert.deepEqual(await batch.end(), { status: 0, output: "0\n0\n0\n0\n" });
	assert.equal(sidecar(known.sha256).text, "Earlier result.");
	assert.equal(run(third).status, 0);
});

test("a batch ends at its first failure with that exit code and no answer", { skip }, async () => {
	const qwen = qwenModel();
	const cases: [(job: Record<string, string>) => string, Fake, number][] = [
		[() => "not JSON\n", {}, 3],
		[() => "\n", {}, 3],
		[job => " ".repeat(70000) + line(job), {}, 3],
		[job => line({ ...job, extra: "x" }), {}, 3],
		[job => line({ ...job, sourcePath: join(root, "recordings", SESSION, "missing.wav") }), {}, 3],
		[() => line(record(wav(pcm([0, 0])))), {}, 3],
		[job => line({ ...job, vocab: join(temp, "missing.txt") }), {}, 2],
		// The loaded model cannot serve another setup, but a new worker can.
		[job => line({ ...job, model: qwen }), {}, 1],
		[line, { replies: [["First."], [" "]] }, 3],
		[line, { fail: "generate", failFrom: 2 }, 1],
		[line, { fail: "crash", failFrom: 2 }, 1],
	];
	for (const [index, [request, fake, code]] of cases.entries()) {
		const [first, second] = [1, 2].map(sample => record(wav(pcm([sample, index]))));
		const batch = startBatch(fake);
		assert.equal(await batch.send(line(first)), "0\n", `case ${index}`);
		const { pid } = lines(log).at(-1);
		assert.equal(await batch.send(request(second)), "", `case ${index}`);
		assert.deepEqual(await batch.ended, { status: code, output: "0\n" }, `case ${index}`);
		assert.ok(!running(pid), `case ${index}`);
		assert.deepEqual(readdirSync(directory).sort(), [".lock", `${first.sha256}.json`], `case ${index}`);
		// Neither the lock nor the failure outlives the worker.
		assert.equal(run(second).status, 0, `case ${index}`);
		rmSync(directory, { recursive: true });
	}
});

test("a stopped batch ends the recognizer first, while it hears a recording and between two", { skip }, async () => {
	const setups: Record<string, string>[] = [{}, { gpuPython: windowsPython() }];
	const cases: ["SIGTERM" | "SIGKILL", boolean, Record<string, string>][] = [];
	for (const setup of setups) {
		for (const signal of ["SIGTERM", "SIGKILL"] as const) cases.push([signal, true, setup], [signal, false, setup]);
	}
	for (const [index, [signal, interrupts, setup]] of cases.entries()) {
		const [first, second] = [1, 2].map(sample => record(wav(pcm([sample, index]))));
		const batch = startBatch({ fail: "hang", failFrom: 2 });
		assert.equal(await batch.send(line({ ...first, ...setup })), "0\n", `case ${index}`);
		const { pid } = lines(log).at(-1);
		rmSync(log);
		if (interrupts) {
			void batch.send(line({ ...second, ...setup }));
			await until(hearing, "the second recording");
		}
		assert.ok(running(pid), `case ${index}`);
		assert.deepEqual(await batch.kill(signal), { status: signal === "SIGTERM" ? 1 : signal, output: "0\n" });
		if (signal === "SIGKILL") await until(() => !running(pid), "the recognizer's end");
		assert.ok(!running(pid), `case ${index}`);
		assert.deepEqual(readdirSync(directory).sort(), [".lock", `${first.sha256}.json`], `case ${index}`);
		rmSync(log, { force: true });
		rmSync(directory, { recursive: true });
	}
});

test("a batch whose plugin goes silent ends by itself and lets go of the lock", { skip }, async () => {
	const [first, second] = [1, 2].map(sample => record(wav(pcm([sample]))));
	const batch = startBatch({ silence: 1 });
	assert.equal(await batch.send(line(first)), "0\n");
	const { pid } = lines(log).at(-1);
	assert.deepEqual(await batch.ended, { status: 1, output: "0\n" });
	assert.ok(!running(pid));
	assert.equal(run(second).status, 0);
});

test("long audio reaches Whisper in bounded windows, cut where it is quietest, every sample once", { skip }, () => {
	const samples = tone(70, [22, 45]);
	const vocab = join(temp, "vocabulary.txt");
	writeFileSync(vocab, "OpenVINO");
	const job = record(wav(Buffer.from(samples.buffer)));
	const { status, calls } = run({ ...job, vocab }, { replies: [[" Erste Hälfte,"], [" "], [" zweite", " Hälfte."]] });
	assert.equal(status, 0);
	const windows = calls.filter(call => call.event === "generate");
	// Cuts at 22.16 s and 45.16 s: the middle of the first quiet 320 ms in each silence.
	assert.deepEqual(windows.map(call => call.count), [354560, 368000, 397440]);
	for (const [index, call] of windows.entries()) {
		assert.ok(call.count <= 29 * 16000 && (index === windows.length - 1 || call.count >= 18 * 16000));
		assert.deepEqual(call.config, { task: "transcribe", hotwords: "OpenVINO" });
	}
	const all = createHash("sha256").update(new Uint8Array(resampled(samples).buffer)).digest("hex");
	assert.equal(windows.at(-1).fed, all);
	assert.equal(sidecar(job.sha256).text, "Erste Hälfte, zweite Hälfte.");
});

test("Qwen3-ASR hears up to 80 s whole, and longer audio in bounded windows, every sample once", { skip }, () => {
	const qwen = qwenModel();
	const cases: [Int16Array, number[], string][] = [
		// Whisper's windows would end in these silences.
		[tone(70, [22, 45]), [1120000], " Erster  Teil,"],
		[tone(80, [60]), [1280000], " Erster  Teil,"],
		// Cuts at 60.16 s and 130.16 s: the middle of the first quiet 320 ms in each silence.
		[tone(80.5, [60]), [962560, 325440], " Erster  Teil,"],
		[tone(190, [60, 130]), [962560, 1120000, 957440], " Erster  Teil, dritter Teil. "],
	];
	for (const [samples, counts, text] of cases) {
		const job = record(wav(Buffer.from(samples.buffer)));
		const { status, calls } = run({ ...job, model: qwen },
			{ replies: [[" Erster  Teil,"], [" "], ["dritter Teil. "]] });
		assert.equal(status, 0);
		const windows = calls.filter(call => call.event === "generate");
		assert.deepEqual(windows.map(call => call.count), counts);
		for (const call of windows) assert.deepEqual(call.config, { max_new_tokens: 1024 });
		const all = createHash("sha256").update(new Uint8Array(resampled(samples).buffer)).digest("hex");
		assert.equal(windows.at(-1).fed, all);
		assert.equal(sidecar(job.sha256).text, text);
	}
});

test("a transcript is computed once per content, also for a fork's copy while another worker runs", { skip }, async () => {
	const audio = wav(pcm([5, 6, 7]));
	const first = record(audio);
	assert.equal(run(first).status, 0);
	const fork = record(audio, "session-2");
	assert.notEqual(fork.sourcePath, first.sourcePath);
	const release = await holdLock();
	try {
		assert.deepEqual(run(fork), { status: 0, calls: [] });
	} finally {
		await release();
	}
	assert.deepEqual(readdirSync(directory).sort(), [".lock", `${first.sha256}.json`]);
});

test("transcripts of both engines stay side by side: another model makes none of them again", { skip }, () => {
	const qwen = qwenModel();
	const [early, late] = [record(wav(pcm([1]))), record(wav(pcm([2])))];
	mkdirSync(directory, { recursive: true });
	save(join(directory, `${early.sha256}.json`), transcript(early.sha256));
	assert.deepEqual(run({ ...early, model: qwen }), { status: 0, calls: [] });
	assert.equal(run({ ...late, model: qwen }).status, 0);
	assert.deepEqual(run(late), { status: 0, calls: [] });
	const names = [early, late].map(({ sha256 }) => [sidecar(sha256).engine, sidecar(sha256).model]);
	assert.deepEqual(names, [["openvino-whisper", "whisper-tiny"], ["openvino-qwen3-asr", "qwen3-asr-int8"]]);
});

test("a transcript that another worker finished just before the lock is not computed again", { skip }, () => {
	const job = record(wav(pcm([1])));
	const race: [string, string] = [join(directory, `${job.sha256}.json`), transcript(job.sha256)];
	assert.deepEqual(run(job, { race }), { status: 0, calls: [] });
	assert.equal(sidecar(job.sha256).text, "Earlier result.");
});

test("while another process holds the lock the worker is busy and writes nothing", { skip }, async () => {
	const job = record(wav(pcm([1])));
	const release = await holdLock();
	try {
		assert.deepEqual(run(job), { status: 4, calls: [] });
	} finally {
		await release();
	}
	assert.deepEqual(readdirSync(directory), [".lock"]);
	assert.equal(run(job).status, 0);
});

test("a named profile's worker reads and writes only in that profile's archive", { skip }, () => {
	const standard = record(wav(pcm([1])));
	const archive = join(root, "profiles", "work");
	const transcripts = join(archive, "transcripts");
	const work = record(wav(pcm([1])), SESSION, archive);
	assert.equal(run({ ...work, directory: transcripts }).status, 0);
	assert.deepEqual(readdirSync(transcripts).sort(), [".lock", `${work.sha256}.json`]);
	assert.equal(statSync(transcripts).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(root).sort(), ["profiles", "recordings"]);
	// A recording of another profile is no input, in either direction.
	assert.deepEqual(run({ ...standard, directory: transcripts }), { status: 3, calls: [] });
	assert.deepEqual(run(work), { status: 3, calls: [] });
	assert.equal(existsSync(directory), false);
	// A profile can have any name that OMP accepts, even this one.
	const namesake = join(root, "profiles", "omp-native-voice");
	const job = record(wav(pcm([2])), SESSION, namesake);
	assert.equal(run({ ...job, directory: join(namesake, "transcripts") }).status, 0);
	assert.deepEqual(readdirSync(join(namesake, "transcripts")).sort(), [".lock", `${job.sha256}.json`]);
});

test("a folder that is no profile's archive, or a link to one, is a setup error or no input", { skip }, () => {
	for (const name of ["..", ".hidden", "Work", "work.", "a b", "x".repeat(65), join("a", "b"), ""]) {
		const archive = `${root}/profiles/${name}`;
		const job = record(wav(pcm([1])), SESSION, archive);
		assert.deepEqual(run({ ...job, directory: `${archive}/transcripts` }), { status: 2, calls: [] }, name);
	}
	for (const archive of [join(root, "other", "work"), join(temp, "profiles", "work")]) {
		const job = record(wav(pcm([1])), SESSION, archive);
		assert.deepEqual(run({ ...job, directory: join(archive, "transcripts") }), { status: 2, calls: [] }, archive);
	}
	const real = join(root, "profiles", "real");
	const job = record(wav(pcm([1])), SESSION, real);
	const through = (archive: string) => ({
		sha256: job.sha256, directory: join(archive, "transcripts"), sourcePath: join(archive, job.sourcePath.slice(real.length)),
	});
	symlinkSync(real, join(root, "profiles", "linked"));
	assert.deepEqual(run(through(join(root, "profiles", "linked"))), { status: 3, calls: [] });
	const other = join(temp, "other", "omp-native-voice");
	mkdirSync(other, { recursive: true });
	symlinkSync(join(root, "profiles"), join(other, "profiles"));
	assert.deepEqual(run(through(join(other, "profiles", "real"))), { status: 3, calls: [] });
	assert.equal(existsSync(join(real, "transcripts")), false);
	assert.equal(run(through(real)).status, 0);
});

test("the workers of all profiles take turns, so that only one model is loaded", { skip }, async () => {
	const jobs = ["", "work", "home"].map((name, index) => {
		const archive = name ? join(root, "profiles", name) : root;
		return { ...record(wav(pcm([index + 1])), SESSION, archive), directory: join(archive, "transcripts") };
	});
	for (const holder of jobs) {
		const batch = startBatch();
		assert.equal(await batch.send(line({ ...holder, ...record(wav(pcm([9])), SESSION, dirname(holder.directory)) })), "0\n");
		for (const job of jobs) assert.equal(run(job).status, 4, `${holder.directory} ${job.directory}`);
		assert.equal((await batch.end()).status, 0);
	}
	for (const job of jobs) assert.equal(run(job).status, 0);
});

test("damaged, foreign and linked transcripts are replaced, never trusted or followed", { skip }, () => {
	const outside = join(temp, "outside.json");
	const linked = join(temp, "linked.json");
	const edited = (fields: Record<string, unknown>) => (path: string, sha256: string) =>
		save(path, transcript(sha256, fields));
	const plants: ((path: string, sha256: string) => void)[] = [
		path => save(path, "{"),
		(path, sha256) => save(path, transcript(sha256).slice(0, -2)),
		(path, sha256) => save(path, transcript(sha256).replace('"machine"', '"human"')),
		(path, sha256) => save(path, transcript(sha256).replace('"version":1', '"version":true')),
		(path, sha256) => save(path, transcript(sha256).replace('"createdAt":"', '"createdAt":"once ')),
		(path, sha256) => save(path, transcript(sha256).replace(/}$/, ',"extra":1}')),
		edited({ text: " \n " }),
		// Only space to JavaScript, whose trim the plugin's reader uses.
		edited({ text: "\ufeff\u3000" }),
		path => save(path, transcript("0".repeat(64))),
		// Model folder names the reader rejects. The last has 128 characters but 256 UTF-16 code units.
		...["", ".", "..", "models/whisper", "models\\whisper", "whisper\u0007", "whisper\u007f", "x".repeat(256),
			"\u{1F399}".repeat(128)].map(model => edited({ model })),
		// Engines the reader does not know.
		...["", "whisper", "openvino", "openvino-qwen3", "openvino-qwen3-asr ", "OpenVINO-Whisper", null]
			.map(engine => edited({ engine })),
		// Times the reader rejects, some of them close to ISO 8601.
		...["2026-13-02T03:04:05.678Z", "2026-00-02T03:04:05.678Z", "2026-01-32T03:04:05.678Z",
			"2026-01-00T03:04:05.678Z", "2026-01-02T24:00:00Z", "2026-01-02T03:60:05Z", "2026-01-02T03:04:60Z",
			"2026-01-02T03:04:05.1234567Z", "2026-01-02T03:04:05.Z", "2026-01-02T03:04:05.678+01:00",
			"2026-01-02T03:04:05.678", "2026-01-02 03:04:05.678Z", "2026-01-02T03:04:05.678Z\n",
			"2026-01-02T03:04:0\u0665Z"].map(createdAt => edited({ createdAt })),
		// Not strict UTF-8: UTF-16, and a surrogate encoded as if it were a character.
		(path, sha256) => save(path, Buffer.from(`\ufeff${transcript(sha256)}`, "utf16le")),
		(path, sha256) => {
			const [head, tail] = transcript(sha256, { text: "Hi |" }).split("|");
			save(path, Buffer.concat([Buffer.from(head), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from(tail)]));
		},
		// Valid JSON, but more than 1 MiB.
		(path, sha256) => save(path, transcript(sha256) + " ".repeat(1024 * 1024)),
		// Valid, but another user could read or change it.
		...[0o640, 0o620, 0o604, 0o602].map(mode => (path: string, sha256: string) => {
			save(path, transcript(sha256));
			chmodSync(path, mode);
		}),
		(path, sha256) => {
			save(linked, transcript(sha256));
			linkSync(linked, path);
		},
		(path, sha256) => {
			save(outside, transcript(sha256));
			symlinkSync(outside, path);
		},
	];
	for (const [index, plant] of plants.entries()) {
		const job = record(wav(pcm([index + 1])));
		mkdirSync(directory, { recursive: true });
		const path = join(directory, `${job.sha256}.json`);
		plant(path, job.sha256);
		const { status, calls } = run(job);
		assert.equal(status, 0, `case ${index}`);
		assert.equal(calls.length, 2, `case ${index}`);
		const stat = lstatSync(path);
		assert.ok(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600, `case ${index}`);
		assert.equal(sidecar(job.sha256).text, "Hello there.");
	}
	for (const path of [outside, linked]) assert.equal(JSON.parse(readFileSync(path, "utf8")).text, "Earlier result.");
});

test("a transcript the plugin shows is kept: the worker judges it by its reader's rules", { skip }, () => {
	const kept: ((sha256: string) => string)[] = [
		// The reader's UTF-8 decoder skips a byte order mark.
		sha256 => `\ufeff${transcript(sha256)}`,
		sha256 => transcript(sha256).replace('"version":1', '"version":1.0'),
		// Field ranges, not calendar dates.
		sha256 => transcript(sha256, { createdAt: "2026-02-31T23:59:59.123456+00:00" }),
		sha256 => transcript(sha256, { createdAt: "2026-01-02T03:04:05Z" }),
		// 255 UTF-16 code units.
		sha256 => transcript(sha256, { model: `x${"\u{1F399}".repeat(127)}` }),
		sha256 => transcript(sha256, { model: "Whisper large · v3 (int8)" }),
		sha256 => transcript(sha256, { engine: "openvino-qwen3-asr", model: "qwen3-asr-int8" }),
		// JavaScript's trim keeps NEL, which Python's strip removes.
		sha256 => transcript(sha256, { text: "\u0085" }),
	];
	for (const [index, content] of kept.entries()) {
		const job = record(wav(pcm([index + 1])));
		mkdirSync(directory, { recursive: true });
		const path = join(directory, `${job.sha256}.json`);
		save(path, content(job.sha256));
		assert.deepEqual(run(job), { status: 0, calls: [] }, `case ${index}`);
		assert.equal(readFileSync(path, "utf8"), content(job.sha256));
	}
});

test("another user's transcript is replaced, and their folder is a setup error", { skip: skip || asRoot }, () => {
	const nobody = 65534;
	const job = record(wav(pcm([1])));
	mkdirSync(directory, { recursive: true });
	const path = join(directory, `${job.sha256}.json`);
	save(path, transcript(job.sha256));
	chownSync(path, nobody, nobody);
	const { status, calls } = run(job);
	assert.equal(status, 0);
	assert.equal(calls.length, 2);
	assert.equal(lstatSync(path).uid, process.getuid?.());
	assert.equal(sidecar(job.sha256).text, "Hello there.");
	chownSync(directory, nobody, nobody);
	const other = record(wav(pcm([2])));
	assert.deepEqual(run(other), { status: 2, calls: [] });
	assert.equal(existsSync(join(directory, `${other.sha256}.json`)), false);
});

test("a transcript appears whole or not at all, and only a dead worker's partial file goes away", { skip }, () => {
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, `.${"a".repeat(64)}.0123456789abcdef.partial`), '{"text": "half a sen');
	// Not named as the worker names the files it writes, so not the worker's to delete.
	const others = [".notes.partial", `.${"a".repeat(64)}.partial`, `.${"A".repeat(64)}.0123456789abcdef.partial`,
		`.${"a".repeat(64)}.0123456789abcdef0.partial`, `${"a".repeat(64)}.0123456789abcdef.partial`];
	for (const name of others) writeFileSync(join(directory, name), "keep");
	const job = record(wav(pcm([1])));
	assert.equal(run(job, { failRename: true }).status, 1);
	assert.deepEqual(readdirSync(directory).sort(), [".lock", ...others].sort());
	assert.equal(run(job).status, 0);
	assert.deepEqual(readdirSync(directory).sort(), [".lock", `${job.sha256}.json`, ...others].sort());
	for (const name of others) assert.equal(readFileSync(join(directory, name), "utf8"), "keep");
});

test("digital silence is refused before Whisper loads, and any recorded sound reaches it", { skip }, () => {
	assert.deepEqual(run(record(wav(pcm(new Int16Array(24000))))), { status: 3, calls: [] });
	assert.equal(existsSync(directory), false);
	const faint = new Int16Array(24000);
	faint[12345] = -1;
	const full = Int16Array.from({ length: 24000 }, (_, i) => i % 2 ? 32767 : -32768);
	for (const samples of [faint, full]) {
		const job = record(wav(pcm(samples)));
		const { status, calls } = run(job);
		assert.equal(status, 0);
		assert.deepEqual(calls.map(call => call.event), ["load", "generate"]);
		assert.equal(calls[1].count, 16000);
		assert.equal(sidecar(job.sha256).text, "Hello there.");
	}
});

test("failed or empty recognition writes nothing and reveals nothing", { skip }, () => {
	const job = record(wav(pcm([1])));
	const cases: [Fake, number, string[]][] = [
		[{ missing: true }, 2, []],
		[{ fail: "load" }, 2, ["load"]],
		[{ fail: "generate" }, 1, ["load", "generate"]],
		[{ fail: "crash" }, 1, ["load", "generate"]],
		// The CPU never stands in for a missing GPU.
		[{ devices: ["CPU", "NPU"] }, 5, ["load"]],
		[{ devices: ["CPU", "GPU.0", "GPU.1"], fail: "load" }, 2, ["load"]],
		[{ replies: [[" ", ""]] }, 3, ["load", "generate"]],
		// Python's strip keeps a byte order mark, but the plugin's reader would see only space.
		[{ replies: [["\ufeff"]] }, 3, ["load", "generate"]],
	];
	for (const [fake, code, events] of cases) {
		const { status, calls } = run(job, fake);
		assert.equal(status, code, JSON.stringify(fake));
		assert.deepEqual(calls.map(call => call.event), events);
		assert.deepEqual(readdirSync(directory), [".lock"]);
	}
});

test("neither Whisper nor the CPU stands in for Qwen3-ASR", { skip }, () => {
	const job = { ...record(wav(pcm([1]))), model: qwenModel() };
	const cases: [Fake, number, string[]][] = [
		[{ missing: true }, 2, []],
		[{ withoutAsr: true }, 2, []],
		[{ fail: "load" }, 2, ["ASRPipeline"]],
		[{ devices: ["CPU"] }, 5, ["ASRPipeline"]],
		[{ fail: "generate" }, 1, ["ASRPipeline"]],
		[{ replies: [[" \n"]] }, 3, ["ASRPipeline"]],
	];
	for (const [fake, code, pipelines] of cases) {
		const { status, calls } = run(job, fake);
		assert.equal(status, code, JSON.stringify(fake));
		assert.deepEqual(calls.filter(call => call.event === "load").map(call => call.pipeline), pipelines);
		assert.deepEqual(readdirSync(directory), [".lock"]);
	}
});

test("an unusable setup is a setup error and writes nothing", { skip }, () => {
	const job = record(wav(pcm([1])));
	const file = (name: string, content: Buffer | string) => {
		const path = join(temp, name);
		writeFileSync(path, content);
		return path;
	};
	const folder = (name: string) => {
		const path = join(temp, "models", name);
		mkdirSync(path);
		return path;
	};
	const requests: Record<string, string>[] = [
		{ language: "fr" },
		{ language: "AUTO" },
		{ language: "" },
		{ model: "models/whisper-base-int8" },
		{ model: join(temp, "models", "missing") },
		{ model: `${model}/` },
		{ model: file("model.bin", "") },
		// Folders whose names the plugin's reader would not accept in a transcript.
		{ model: folder("whisper\\int8") },
		{ model: folder("whisper\u007fint8") },
		{ directory: "data/omp-native-voice/transcripts" },
		{ directory: join(root, "other") },
		{ directory: join(temp, "transcripts") },
		{ directory: `${directory}/` },
		{ vocab: "vocabulary.txt" },
		{ vocab: join(temp, "missing.txt") },
		{ vocab: temp },
		{ vocab: file("latin-1.txt", Buffer.from("Zürich", "latin1")) },
		{ vocab: file("long.txt", "term,".repeat(2000)) },
		{ gpuPython: "python.exe" },
		{ gpuPython: join(temp, "missing.exe") },
		{ gpuPython: folder("python.exe") },
		{ gpuPython: file("python3", "") },
	];
	for (const request of requests) {
		assert.deepEqual(run({ ...job, ...request }), { status: 2, calls: [] }, JSON.stringify(request));
	}
	assert.equal(existsSync(directory), false);
	const elsewhere = join(temp, "elsewhere");
	mkdirSync(elsewhere);
	symlinkSync(elsewhere, directory);
	assert.deepEqual(run(job), { status: 2, calls: [] });
	assert.deepEqual(readdirSync(elsewhere), []);
});

test("only a complete native recording at its archive path with the requested content is accepted", { skip }, () => {
	const job = record(wav(pcm([1, 2, 3])));
	const name = basename(job.sourcePath);
	const other = record(wav(pcm([4, 5, 6])));
	const changed = record(wav(pcm([7, 8, 9])));
	writeFileSync(changed.sourcePath, wav(pcm([7, 8, 10])));
	const place = (path: string, create: (path: string) => void) => {
		mkdirSync(dirname(path), { recursive: true });
		create(path);
		return path;
	};
	const copy = (path: string) => place(path, target => writeFileSync(target, readFileSync(job.sourcePath)));
	const sessions = join(root, "recordings");
	const paths = [
		copy(join(sessions, SESSION, `2026-02-03T04-05-06-789Z-${other.sha256.slice(0, 16)}.wav`)),
		`${sessions}/${SESSION}/../${SESSION}/${name}`,
		`${sessions}//${SESSION}/${name}`,
		`data/omp-native-voice/recordings/${SESSION}/${name}`,
		copy(join(temp, "elsewhere", "omp-native-voice", "recordings", SESSION, name)),
		copy(join(root, SESSION, name)),
		copy(join(sessions, ".hidden", name)),
		copy(join(sessions, SESSION, `notes-${job.sha256.slice(0, 16)}.wav`)),
		place(join(sessions, "linked-file", name), path => symlinkSync(job.sourcePath, path)),
		place(join(sessions, "linked-session"), path => symlinkSync(dirname(job.sourcePath), path)) + `/${name}`,
		join(sessions, "missing", name),
		place(join(sessions, "directory", name), path => mkdirSync(path)),
		place(join(sessions, "fifo", name), path => {
			spawnSync(PYTHON, ["-I", "-B", "-c", "import os, sys; os.mkfifo(sys.argv[1], 0o600)", path]);
		}),
	];
	for (const sourcePath of paths) {
		assert.deepEqual(run({ ...job, sourcePath }), { status: 3, calls: [] }, sourcePath);
	}
	assert.deepEqual(run({ ...job, sha256: other.sha256 }), { status: 3, calls: [] });
	assert.deepEqual(run(changed), { status: 3, calls: [] });

	const valid = { ...job, directory, model, language: "auto" };
	const inputs = [
		"",
		"not JSON",
		"[]",
		"[".repeat(60000),
		JSON.stringify(valid) + " ".repeat(70000),
		JSON.stringify({ ...valid, sha256: undefined }),
		JSON.stringify({ ...valid, sha256: job.sha256.toUpperCase() }),
		JSON.stringify({ ...valid, sourcePath: undefined }),
		JSON.stringify({ ...valid, language: 1 }),
		JSON.stringify({ ...valid, extra: "x" }),
		// Only a batch takes more than one.
		`${JSON.stringify(valid)}\n${JSON.stringify(valid)}\n`,
	];
	for (const input of inputs) assert.deepEqual(run({}, {}, input), { status: 3, calls: [] }, input.slice(0, 80));

	const invalid = [
		Buffer.from("This is not a sound file."),
		wav(pcm([1, 2]), { channels: 2 }),
		wav(pcm([1, 2]), { rate: 48000 }),
		wav(Buffer.from([1, 2]), { bits: 8 }),
		wav(Buffer.alloc(8), { format: 3, bits: 32 }),
		wav(Buffer.alloc(0)),
		wav(Buffer.from([1, 2, 3])),
		wav(pcm([1, 2]), { declared: 8 }),
		wav(pcm([1, 2, 3])).subarray(0, 48),
		wav(Buffer.alloc(300 * 48000 + 2)),
	];
	for (const [index, content] of invalid.entries()) {
		assert.deepEqual(run(record(content)), { status: 3, calls: [] }, `WAV ${index}`);
	}
	assert.equal(existsSync(directory), false);
});
