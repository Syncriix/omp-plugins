/**
 * Optional local transcription of sent voice notes, in the background.
 *
 * The notes come from the active branch only. One Python worker at a time turns
 * their archived WAVs into private sidecars, each keyed by the full SHA-256 of
 * its content. It gets one note at a time and ends as soon as none is ready, so
 * that notes in a row load the model once and nothing stays loaded after them.
 * The session, the model's context and the audio that was sent stay as they
 * are. Nothing runs and nothing is scheduled until OMP_NATIVE_VOICE_MODEL
 * names a local OpenVINO model folder: Whisper or Qwen3-ASR, which the worker
 * tells apart. Model inference runs on the GPU only, under WSL optionally
 * through the Windows Python OMP_NATIVE_VOICE_GPU_PYTHON. The work around it,
 * such as reading and resampling the WAV, uses the CPU.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pendingVoiceJobs, readTranscript, transcriptDirectory } from "./transcripts.ts";

const WORKER = fileURLToPath(new URL("./transcribe.py", import.meta.url));
const LANGUAGES = ["auto", "en", "de"] as const;
type Language = (typeof LANGUAGES)[number];

// What became of a note. The worker acknowledges a finished one and stays; the others are its exit codes. Any other
// end of the worker, or the time limit, is a failure that may pass.
const DONE = 0;
const SETUP = 2;
const REFUSED = 3;
const BUSY = 4;
const NO_GPU = 5;
/** All that the worker ever writes to stdout, once per finished note. */
const ACKNOWLEDGMENT = `${DONE}\n`;

/** Failed runs per note before only /voice retry tries it again. */
const MAX_ATTEMPTS = 3;
/** Time the worker gets to exit by itself once it is told to stop or that no note follows. */
const KILL_AFTER_MS = 2_000;
/** All the worker inherits from OMP's environment. API keys and tokens stay behind. */
const PASSED_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT",
	// OpenVINO installed from an archive finds its libraries through this.
	"LD_LIBRARY_PATH",
	// WSL starts Windows programs through this. Without WSLENV, it hands them none of these variables.
	"WSL_INTEROP"];

const OFF = "Transcription is off. To transcribe sent voice notes on this machine, set OMP_NATIVE_VOICE_MODEL"
	+ " to an OpenVINO Whisper or Qwen3-ASR model folder and restart OMP."
	+ " Model inference needs a GPU that OpenVINO can use and has no CPU fallback.";
const PAUSED = "Transcription paused: the worker could not run with this Python environment, model or vocabulary.";
const PAUSED_NO_GPU = "Transcription paused: OpenVINO found no GPU, and model inference has no CPU fallback."
	+ " Check the GPU driver, then run /voice retry.";
const WSL_HINT = " Under WSL, you can instead set OMP_NATIVE_VOICE_GPU_PYTHON to the python.exe of a Windows venv"
	+ " and restart OMP.";
const STOPPED = Symbol("stopped");
const TIMED_OUT = Symbol("timed out");

/** What the worker reads from stdin. */
export interface WorkerRequest {
	sha256: string;
	sourcePath: string;
	directory: string;
	/** Absolute model folder. */
	model: string;
	language: Language;
	/** Absolute vocabulary file. */
	vocab?: string;
	/** Absolute WSL path of a Windows Python, which then runs the recognition. */
	gpuPython?: string;
}

export interface Transcriber {
	/** False without a usable setup; `status()` then says what to change. */
	readonly enabled: boolean;
	/**
	 * Replaces the queue with the notes of this branch and returns at once. Notes with a valid
	 * transcript are skipped. `retry` also tries again the notes that failed and resumes after a setup error.
	 */
	reconcile(branch: readonly unknown[], retry?: boolean): void;
	/** Stops the worker and empties the queue. The next `reconcile` starts again. */
	stop(): void;
	/**
	 * Sets the one callback for new transcripts: a worker saved one, or another process did while a note waited.
	 * It learns nothing about the note, runs after the queue has moved on, and its errors are dropped.
	 */
	setOnReady?(notify: () => void): void;
	/** One line for the user: counts for the queue, or a setup hint. Never a path or transcript text. */
	status(): string;
}

export interface TranscriberOptions {
	/** Source of the OMP_NATIVE_VOICE_* settings and of what the worker inherits. Defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/**
	 * Transcribes one note. Resolves to 0 once it is done, else to the worker's exit code, or undefined when the
	 * worker ended without one.
	 */
	run?: (request: WorkerRequest, signal: AbortSignal) => Promise<number | undefined>;
	/** The notes to transcribe. By default those without a valid transcript in the branch itself. */
	jobs?: typeof pendingVoiceJobs;
	read?: typeof readTranscript;
	directory?: typeof transcriptDirectory;
	/** Limit for one worker. */
	timeoutMs?: number;
	/** Wait before a failed note is tried again. Each later retry waits four times as long. */
	retryMs?: number;
	/** First wait while another OMP holds the worker's lock. Doubles, up to 12 times this. */
	busyMs?: number;
}

interface Settings {
	python: string;
	model: string;
	language: Language;
	vocab?: string;
	gpuPython?: string;
}

interface Failure {
	/** Failed runs. A busy lock or a refused file does not count. */
	attempts: number;
	/** `performance.now()` before which the note waits. */
	retryAt: number;
	/** Archive paths the worker refused: missing, not a WAV, or other content. */
	refused: Set<string>;
}

export function createTranscriber(options: TranscriberOptions = {}): Transcriber {
	const env = options.env ?? process.env;
	const found = settings(env);
	if (typeof found === "string") return { enabled: false, reconcile() {}, stop() {}, status: () => found };
	// The functions declared below do not see the narrowing above.
	const setup: Settings = found;
	const { jobs = pendingVoiceJobs, read = readTranscript, directory = transcriptDirectory } = options;
	const { timeoutMs = 15 * 60_000, retryMs = 30_000, busyMs = 10_000 } = options;
	const passed: Record<string, string> = {};
	for (const name of PASSED_ENV) {
		const value = env[name];
		if (value !== undefined) passed[name] = value;
	}
	const { run, close } = options.run ? { run: options.run, close() {} } : workers(setup.python, passed);

	/** The branch's notes, newest first, each with every archive path it was sent from. */
	let wanted = new Map<string, string[]>();
	const failures = new Map<string, Failure>();
	/**
	 * Notes found transcribed or without a WAV left to try since the last reconcile. The queue skips them
	 * without reading again. Holds the sha256 only. Each reconcile reads them afresh, so a deleted transcript
	 * or a restored WAV counts.
	 */
	const idle = new Set<string>();
	let current: { sha256: string; controller: AbortController } | undefined;
	let timer: NodeJS.Timeout | undefined;
	/** The hint for the user while a setup error stops the queue. */
	let paused: string | undefined;
	let onReady: (() => void) | undefined;
	/** Another process held the lock, and nothing has been found or done since. */
	let waited = false;
	let busy = 0;
	let resumeAt = 0;

	function transcribed(sha256: string): boolean {
		try {
			return read(sha256) !== undefined;
		} catch {
			return false;
		}
	}

	/** The path to try next; undefined when the note waits for /voice retry. */
	function source(sha256: string): string | undefined {
		const failed = failures.get(sha256);
		if (failed && failed.attempts >= MAX_ATTEMPTS) return;
		return wanted.get(sha256)?.find(path => !failed?.refused.has(path) && existsSync(path));
	}

	function failureOf(sha256: string): Failure {
		let failed = failures.get(sha256);
		if (!failed) failures.set(sha256, failed = { attempts: 0, retryAt: 0, refused: new Set() });
		return failed;
	}

	/** Later, so that a callback that reconciles or stops never meets a half-updated queue. */
	function ready() {
		void Promise.resolve().then(() => onReady?.()).catch(() => {});
	}

	function pump() {
		clearTimeout(timer);
		timer = undefined;
		if (current || paused) return;
		const now = performance.now();
		let wake = resumeAt > now ? resumeAt : Infinity;
		if (wake === Infinity) for (const sha256 of wanted.keys()) {
			if (idle.has(sha256)) continue;
			// A note waiting for its next try is not read on every pass. Its transcript is read once its turn
			// comes, so one that another process wrote meanwhile counts.
			const failed = failures.get(sha256);
			if (failed && failed.attempts < MAX_ATTEMPTS && failed.retryAt > now) {
				wake = Math.min(wake, failed.retryAt);
				continue;
			}
			const path = source(sha256);
			if (!path || transcribed(sha256)) {
				idle.add(sha256);
				// Another process finished this one while it waited for the lock or for its next try.
				if (path && (failures.delete(sha256) || waited)) {
					waited = false;
					ready();
				}
				continue;
			}
			void start(sha256, path);
			return;
		}
		// No note is ready now. The worker does not stay for one that waits or comes later.
		close();
		if (wake === Infinity) return;
		timer = setTimeout(pump, wake - now);
		timer.unref();
	}

	async function start(sha256: string, sourcePath: string) {
		const controller = new AbortController();
		current = { sha256, controller };
		const limit = setTimeout(() => controller.abort(TIMED_OUT), timeoutMs);
		let code: number | undefined;
		try {
			code = await run({
				sha256, sourcePath, directory: directory(), model: setup.model, language: setup.language,
				...(setup.vocab ? { vocab: setup.vocab } : {}),
				...(setup.gpuPython ? { gpuPython: setup.gpuPython } : {}),
			}, controller.signal);
		} catch {
			code = undefined;
		}
		clearTimeout(limit);
		current = undefined;
		const { aborted, reason } = controller.signal;
		if (!aborted || reason !== STOPPED) settle(sha256, sourcePath, aborted ? undefined : code);
		pump();
	}

	function settle(sha256: string, sourcePath: string, code: number | undefined) {
		if (code === BUSY) {
			waited = true;
			resumeAt = performance.now() + Math.min(busyMs * 2 ** busy++, 12 * busyMs);
			return;
		}
		busy = 0;
		waited = false;
		if (code === DONE && transcribed(sha256)) {
			failures.delete(sha256);
			idle.add(sha256);
			ready();
		} else if (code === SETUP) {
			const variable = setup.gpuPython ? "OMP_NATIVE_VOICE_GPU_PYTHON" : "OMP_NATIVE_VOICE_PYTHON";
			paused = `${PAUSED} Check that ${variable} names a Python whose openvino-genai supports this model,`
				+ " that the model folder is complete and that any vocabulary is a small UTF-8 file, then run /voice retry.";
		} else if (code === NO_GPU) paused = PAUSED_NO_GPU + (setup.gpuPython ? "" : WSL_HINT);
		else if (code === REFUSED) failureOf(sha256).refused.add(sourcePath);
		else {
			// One that reports success without a valid transcript cannot be trusted with the next note.
			close();
			const failed = failureOf(sha256);
			failed.attempts++;
			failed.retryAt = performance.now() + retryMs * 4 ** (failed.attempts - 1);
		}
	}

	return {
		enabled: true,
		reconcile(branch, retry = false) {
			const next = new Map<string, string[]>();
			try {
				for (const { sha256, sourcePath } of jobs(branch).toReversed()) {
					const paths = next.get(sha256);
					if (!paths) next.set(sha256, [sourcePath]);
					else if (!paths.includes(sourcePath)) paths.push(sourcePath);
				}
			} catch {
				// An unreadable branch must not break the session. The next reconciliation reads it again.
				next.clear();
			}
			wanted = next;
			idle.clear();
			if (retry) {
				for (const sha256 of wanted.keys()) failures.delete(sha256);
				paused = undefined;
				busy = 0;
				resumeAt = 0;
			}
			if (current && !wanted.has(current.sha256)) current.controller.abort(STOPPED);
			pump();
		},
		stop() {
			clearTimeout(timer);
			timer = undefined;
			wanted = new Map();
			idle.clear();
			current?.controller.abort(STOPPED);
		},
		setOnReady(notify) {
			onReady = notify;
		},
		status() {
			if (paused) return paused;
			if (!wanted.size) return "Transcription on · no voice notes awaiting transcription.";
			let done = 0, running = 0, queued = 0, failed = 0;
			for (const sha256 of wanted.keys()) {
				if (transcribed(sha256)) done++;
				else if (current?.sha256 === sha256) running++;
				else if (source(sha256)) queued++;
				else failed++;
			}
			const counts = [`${done} transcribed`];
			if (running) counts.push(`${running} running`);
			if (queued) counts.push(`${queued} queued`);
			if (failed) counts.push(`${failed} failed (/voice retry)`);
			const waiting = resumeAt > performance.now() ? " Waiting for another transcription to finish." : "";
			const total = `${wanted.size} voice note${wanted.size === 1 ? "" : "s"}`;
			return `Transcription on · ${total} in this branch's queue: ${counts.join(", ")}.${waiting}`;
		},
	};
}

/** The configuration, or why there is none. Names variables, never their values. */
function settings(env: Record<string, string | undefined>): Settings | string {
	const invalid = (problem: string) => `Transcription is off: ${problem}. Fix it and restart OMP.`;
	const model = env.OMP_NATIVE_VOICE_MODEL;
	if (!model) return OFF;
	if (!isAbsolute(model) || !inspect(model)?.isDirectory()) {
		return invalid("OMP_NATIVE_VOICE_MODEL must be the absolute path of a local model folder");
	}
	const python = env.OMP_NATIVE_VOICE_PYTHON || undefined;
	if (python && !(isAbsolute(python) && inspect(python)?.isFile())) {
		return invalid("OMP_NATIVE_VOICE_PYTHON must be the absolute path of a Python interpreter");
	}
	const gpuPython = env.OMP_NATIVE_VOICE_GPU_PYTHON || undefined;
	if (gpuPython && !(isAbsolute(gpuPython) && /\.exe$/i.test(gpuPython) && inspect(gpuPython)?.isFile())) {
		return invalid("OMP_NATIVE_VOICE_GPU_PYTHON must be the absolute WSL path of a Windows python.exe");
	}
	const language = (env.OMP_NATIVE_VOICE_LANGUAGE?.trim().toLowerCase() || "auto") as Language;
	if (!LANGUAGES.includes(language)) return invalid("OMP_NATIVE_VOICE_LANGUAGE must be auto, en or de");
	const vocab = env.OMP_NATIVE_VOICE_VOCAB || undefined;
	if (vocab && !(isAbsolute(vocab) && inspect(vocab)?.isFile())) {
		return invalid("OMP_NATIVE_VOICE_VOCAB must be the absolute path of a vocabulary file");
	}
	// A venv interpreter is used as given: Python finds its venv next to that path, not next to the target of a link.
	return {
		python: python ?? "python3", model: resolve(model), language,
		...(gpuPython ? { gpuPython: resolve(gpuPython) } : {}), ...(vocab ? { vocab: resolve(vocab) } : {}),
	};
}

function inspect(path: string) {
	try {
		return statSync(path);
	} catch {
		return undefined;
	}
}

interface WorkerProcess {
	/** Whether it can take another note. */
	readonly open: boolean;
	/** Resolves once the process is gone, to its exit code if that says why it failed. */
	readonly exit: Promise<number | undefined>;
	/** Hands over one note. Resolves on its acknowledgment, else once the process is gone. */
	run(request: WorkerRequest, signal: AbortSignal): Promise<number | undefined>;
	/** Closes stdin, which ends an idle worker. One that stays anyway is stopped. */
	close(): void;
}

/**
 * Runs one worker process at a time. It gets the next note only after it has acknowledged the one before. Any other
 * outcome ends it, and the next note gets a new process.
 */
function workers(python: string, env: Record<string, string>) {
	let worker: WorkerProcess | undefined;
	return {
		/** Runs one note. When `signal` aborts, resolves once the worker is gone. */
		async run(request: WorkerRequest, signal: AbortSignal): Promise<number | undefined> {
			if (!worker?.open) {
				// The last one holds the lock and its GPU memory until it is gone.
				await worker?.exit;
				if (signal.aborted) return undefined;
				try {
					worker = launch(python, env);
				} catch {
					return SETUP;
				}
			}
			return worker.run(request, signal);
		},
		/** Lets an idle worker end, since no note follows now. */
		close() {
			worker?.close();
		},
	};
}

/** Starts one worker process, which runs one note after another until it is closed, stopped or ends by itself. */
function launch(python: string, env: Record<string, string>): WorkerProcess {
	// -I ignores PYTHON* variables, user site packages and the working directory. -B leaves the plugin unchanged.
	// The requests go over stdin, so no note path shows up in the process list.
	const child: ChildProcess = spawn(python, ["-I", "-B", WORKER, "--batch"], {
		env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
	});
	const exit = Promise.withResolvers<number | undefined>();
	/** Completes the note the worker has now; undefined while it has none. */
	let acknowledge: (() => void) | undefined;
	let reply = "";
	let open = true;
	let stopped = false;
	let kill: NodeJS.Timeout | undefined;
	const stop = () => {
		open = false;
		acknowledge = undefined;
		if (stopped) return;
		stopped = true;
		// Nothing it still says counts, and a child of it that holds the pipe must not delay "close".
		child.stdout?.destroy();
		child.kill("SIGTERM");
		clearTimeout(kill);
		kill = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
	};
	const end = (code: number | undefined) => {
		open = false;
		stopped = true;
		clearTimeout(kill);
		exit.resolve(code);
	};
	// Without a pid, the interpreter did not start at all.
	child.on("error", () => { if (child.pid === undefined) end(SETUP); });
	// Comes after the last output. Exit code 0 is no success: only an acknowledgment completes a note.
	child.on("close", code => end(code || undefined));
	child.stdout?.on("data", (chunk: Buffer) => {
		reply += chunk.toString("latin1");
		if (acknowledge && reply === ACKNOWLEDGMENT) {
			reply = "";
			acknowledge();
			acknowledge = undefined;
		} else if (!acknowledge || !ACKNOWLEDGMENT.startsWith(reply)) stop();
	});
	child.stdout?.on("error", stop);
	// It no longer reads. If it has already exited, its exit code still counts.
	child.stdin?.on("error", stop);
	return {
		get open() { return open; },
		exit: exit.promise,
		run(request, signal) {
			const { promise, resolve } = Promise.withResolvers<number | undefined>();
			acknowledge = () => resolve(DONE);
			void exit.promise.then(resolve);
			signal.addEventListener("abort", stop, { once: true });
			child.stdin?.write(`${JSON.stringify(request)}\n`);
			return promise.finally(() => signal.removeEventListener("abort", stop));
		},
		close() {
			if (!open) return;
			open = false;
			child.stdin?.end();
			kill = setTimeout(stop, KILL_AFTER_MS);
		},
	};
}
