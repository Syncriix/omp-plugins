/**
 * Optional check of Archive indexing against an unmodified OMP. `node --test` does not pick it up. Run it with Bun:
 *   OMP_SDK_SRC=<absolute path of pi-coding-agent/src> bun --no-install test/archive-omp.smoke.ts
 * The plugin runs in two processes, one after the other, as before and after a restart. Each search runs in another
 * new process, which never loads the plugin. All of them share one temporary home, OMP profile and data directory.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { text as readAll } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const SELF = fileURLToPath(import.meta.url);
const AT = "2026-01-02T03:04:05.000Z";
const HERE = "00000000-0000-4000-8000-000000000001";
const THERE = "00000000-0000-4000-8000-000000000002";
const TYPED = "Typed before the note";
// Every clip has this word and nothing typed has it, so one search shows all the speech that Archive can find.
const WORD = "cobalt";
const SENT = ["The cobalt lantern opens the quiet gate.", "The cobalt compass points north."];
const REWOUND = ["The discarded cobalt marmot sings."];
const ELSEWHERE = ["A cobalt kite crosses the valley."];
/** The last entry of the turn that a rewind left behind. */
const OLD_LEAF = "c0000001-1";

/** One line for each session that answers typed words, and for each clip that answers spoken words. */
type Found = { typed: string[]; spoken: string[] };
type Hit = { id: string; project: string; messages: number; matches: { source: string; text: string; at: string | null }[] };

const folders = (root: string) => ({
	HOME: join(root, "home"),
	PI_CODING_AGENT_DIR: join(root, "agent"),
	OMP_AGENT_DIR: join(root, "agent"),
	OMP_DAEMON_DIR: join(root, "daemon"),
	XDG_CONFIG_HOME: join(root, "config"),
	XDG_DATA_HOME: join(root, "data"),
	XDG_STATE_HOME: join(root, "state"),
	XDG_CACHE_HOME: join(root, "cache"),
	XDG_RUNTIME_DIR: join(root, "runtime"),
	TMPDIR: join(root, "tmp"),
});

const isolated = process.env.NATIVE_VOICE_SMOKE_ROOT;
if (isolated) {
	const environment = folders(isolated);
	for (const [name, path] of Object.entries(environment)) assert.equal(process.env[name], path);
	assert.equal(homedir(), environment.HOME);
	assert.equal(tmpdir(), environment.TMPDIR);
	const [role] = process.argv.slice(2);
	const sdk = process.env.OMP_SDK_SRC!;
	if (role === "search") writeSync(1, `\n${JSON.stringify(await search(sdk))}`);
	else await smoke(sdk, role === "restart");
	process.exit(0); // OMP can keep handles open.
}

const sdk = process.env.OMP_SDK_SRC ?? "";
assert(isAbsolute(sdk), "Set OMP_SDK_SRC to the absolute path of pi-coding-agent/src.");
const root = realpathSync(mkdtempSync(join(tmpdir(), "native-voice-archive-")));
try {
	const environment = folders(root);
	for (const path of Object.values(environment)) mkdirSync(path, { recursive: true, mode: 0o700 });
	for (const role of ["start", "restart"]) {
		// Only these variables: no profile, credentials or voice settings of the user reach OMP.
		const { status } = spawnSync(process.execPath, ["--no-install", SELF, role], {
			cwd: environment.HOME,
			env: { ...environment, PATH: process.env.PATH ?? "", OMP_SDK_SRC: realpathSync(sdk), NATIVE_VOICE_SMOKE_ROOT: root },
			stdio: "inherit",
			timeout: 180_000,
			killSignal: "SIGKILL",
		});
		process.exitCode = status ?? 1;
		if (process.exitCode) break;
	}
	if (!process.exitCode) console.log("Native Voice works with the Archive of this OMP.");
} finally {
	rmSync(root, { recursive: true, force: true });
}

/** A sent message with typed text and voice notes, its reply, and the transcripts that are saved last. Starts at the root. */
function turn(entry: string, clips: string[]) {
	const notes = clips.map((said, position) => {
		const sha256 = createHash("sha256").update(said).digest("hex");
		return { said, sha256, index: position + 1 };
	});
	const lines = [
		{ type: "message", id: entry, message: { role: "user", timestamp: Date.parse(AT), content: [
			{ type: "text", text: TYPED },
			...notes.map(({ sha256 }) => ({
				type: "audio", mimeType: "audio/wav", data: `blob:sha256:${sha256}`,
				sourcePath: `/synthetic/omp-native-voice/recordings/synthetic/2026-01-02T03-04-05-000Z-${sha256.slice(0, 16)}.wav`,
			})),
		] } },
		{ type: "message", id: `${entry}-reply`, message: {
			role: "assistant", timestamp: Date.parse(AT), api: "synthetic", provider: "synthetic", model: "synthetic",
			stopReason: "stop", content: [{ type: "text", text: "Visible synthetic reply" }],
		} },
		...notes.map(({ said, sha256, index }) => ({
			type: "custom", customType: "native-voice-transcript", id: `${entry}-${index}`,
			data: { entryId: entry, index, transcript: {
				version: 1, sha256, kind: "machine", engine: "openvino-whisper", model: "synthetic", language: "en",
				createdAt: AT, text: said,
			} },
		})),
	];
	return lines.map((line, position) => ({ ...line, parentId: lines[position - 1]?.id ?? null, timestamp: AT }));
}

/** The `search` process: OMP updates its own index, then answers through the `archive` object that agents get. */
async function search(sdk: string): Promise<Found> {
	// The path of this OMP is known only at run time.
	const { syncTranscriptIndex } = await import(join(sdk, "session/transcript-index.ts"));
	const { createArchivePrelude } = await import(join(sdk, "archive/prelude-definition.ts"));
	// A finished sync also keeps `archive.search` from starting OMP's daemon. The plugin can ask for one at the same time.
	let outcome: string;
	while ((outcome = (await syncTranscriptIndex()).outcome) === "busy") await sleep(50);
	assert.equal(outcome, "synced");

	const prelude = createArchivePrelude({ cwd: process.cwd() });
	const agent = globalThis as unknown as {
		__omp_prelude__(name: string, parameters: object): Promise<unknown>;
		archive: { search(query: string, options: object): Promise<Hit[]> };
	};
	agent.__omp_prelude__ = (_name, parameters) => prelude.invoke(parameters, {});
	(0, eval)(prelude.javascript);
	const everywhere = { project: "*", silent: true };

	const typed = (await agent.archive.search("typed before", everywhere)).map(({ id, project, messages, matches }) => {
		assert(matches.every(({ source }) => source === "user"));
		return JSON.stringify({ session: id, project, messages, matches });
	});
	const spoken = (await agent.archive.search(WORD, everywhere)).flatMap(({ id, project, matches }) =>
		matches.map(({ source, text, at }) => {
			// Neither the source nor the text may pass for something that a person typed.
			assert.match(source, /^native-voice\b.*\bunverified$/);
			const said = /^\[[^\]]*\bunverified\b[^\]]*\] (.+)$/.exec(text)?.[1];
			return JSON.stringify({ session: id, project, said, at });
		}));
	return { typed: typed.sort(), spoken: spoken.sort() };
}

/** A search in a new process, from a directory that is not one of the projects. */
async function find(): Promise<Found> {
	const child = spawn(process.execPath, ["--no-install", SELF, "search"], {
		cwd: tmpdir(), stdio: ["ignore", "pipe", "inherit"], timeout: 60_000, killSignal: "SIGKILL",
	});
	const [output, [status]] = await Promise.all([readAll(child.stdout), once(child, "close")]);
	assert.equal(status, 0, "The search process failed");
	return JSON.parse(output.slice(output.lastIndexOf("\n") + 1));
}

async function smoke(sdk: string, restarted: boolean) {
	// OMP reads its directories on import, so nothing above may load it.
	const { SessionManager } = await import(join(sdk, "index.ts"));
	const { loadExtensions } = await import(join(sdk, "extensibility/extensions/loader.ts"));
	const agent = process.env.PI_CODING_AGENT_DIR!;
	const sessions = join(agent, "sessions");
	const project = join(homedir(), "project");
	const other = join(homedir(), "other");

	const save = (cwd: string, session: string, entries: object[]) => {
		mkdirSync(cwd);
		// OMP itself writes the first lines, so they have this version's format: a title slot, then the header.
		const started = SessionManager.createEmptySessionFile(cwd);
		assert.equal(dirname(dirname(started)), sessions, "OMP must use the temporary profile");
		const lines = readFileSync(started, "utf8").trimEnd().split("\n");
		const header = { ...JSON.parse(lines.pop()!), id: session, timestamp: AT };
		rmSync(started);
		lines.push(...[header, ...entries].map(entry => JSON.stringify(entry)));
		writeFileSync(join(dirname(started), `2026-01-02T03-04-05-000Z_${session}.jsonl`), `${lines.join("\n")}\n`);
	};
	if (!restarted) {
		// The second turn starts at the root again, so a rewind left the first one on an old branch.
		save(project, HERE, [...turn("c0000001", REWOUND), ...turn("a0000001", SENT)]);
		save(other, THERE, turn("b0000001", ELSEWHERE));
	}
	const stored = () => readdirSync(sessions, { recursive: true }).map(String).sort().map((name): [string, string?] => {
		const path = join(sessions, name);
		return statSync(path).isFile() ? [name, readFileSync(path, "utf8")] : [name];
	});
	const original = stored();
	const [name] = original.find(([path]) => path.endsWith(`_${HERE}.jsonl`))!;
	const chat = await SessionManager.open(join(sessions, name), undefined, undefined, {
		suppressBreadcrumb: true, throwIfMissing: true,
	});
	const modelSees = () => JSON.stringify(chat.buildSessionContext().messages);
	const context = modelSees();
	assert(context.includes(TYPED) && !context.includes(WORD));

	const lines = (session: string, cwd: string, clips: string[]) =>
		clips.map(said => JSON.stringify({ session, project: cwd, said, at: AT }));
	const elsewhere = lines(THERE, other, ELSEWHERE);
	const sent = [...lines(HERE, project, SENT), ...elsewhere].sort();
	const rewound = [...lines(HERE, project, REWOUND), ...elsewhere].sort();

	/** Without its index, OMP builds a new one at the next search. */
	const dropIndex = () => {
		for (const suffix of ["", "-wal", "-shm"]) rmSync(join(agent, `transcripts.db${suffix}`), { force: true });
	};
	dropIndex();
	// OMP alone finds only what was typed. That result must stay the same in every later search.
	const { typed, spoken: unaided } = await find();
	assert.equal(typed.length, 2);
	assert.deepEqual(unaided, []);
	const expect = async (spoken: string[]) => assert.deepEqual(await find(), { typed, spoken });
	/** For work that the plugin does in the background. */
	const eventually = async (spoken: string[]) => {
		const deadline = Date.now() + 30_000;
		let found = await find();
		while (!isDeepStrictEqual(found.spoken, spoken) && Date.now() < deadline) found = await find();
		assert.deepEqual(found, { typed, spoken });
	};

	const injected: string[] = [];
	const load = async () => {
		const notices: string[] = [];
		const ctx = {
			cwd: project, mode: "tui", hasUI: true, model: undefined, sessionManager: chat,
			agent: { kind: "main", id: "main", name: "main", depth: 0 },
			ui: { notify(text: string) { notices.push(text); } },
			setTimeout: (run: () => void, delay: number) => setTimeout(run, delay),
			clearTimer: (timer: NodeJS.Timeout) => clearTimeout(timer),
		};
		const { extensions: [extension], errors, runtime } =
			await loadExtensions([fileURLToPath(new URL("../src/native-voice.ts", import.meta.url))], project);
		assert.deepEqual(errors, []);
		for (const action of ["sendMessage", "sendUserMessage", "appendEntry"]) runtime[action] = () => { injected.push(action); };
		return {
			async emit(type: string) {
				for (const handler of extension.handlers.get(type) ?? []) await handler({ type }, ctx);
			},
			/** Runs `/voice` and returns what it told the user. */
			async voice(args: string) {
				notices.length = 0;
				await extension.commands.get("voice").handler(args, ctx);
				return notices.join("\n");
			},
		};
	};

	if (!restarted) {
		// Without the opt-in, not even the command writes to OMP's index.
		const standard = await load();
		await standard.emit("session_start");
		await standard.voice("index");
		await expect([]);
		await standard.emit("session_shutdown");
	}

	process.env.OMP_NATIVE_VOICE_ARCHIVE = "1";
	const voice = await load();
	await voice.emit("session_start");
	if (!restarted) {
		// Both clips of one message, the chat of another project, and nothing from the old branch. Twice changes nothing.
		for (let run = 0; run < 2; run++) {
			assert.match(await voice.voice("index"), /\b3 voice notes indexed\b/);
			await expect(sent);
		}
		assert.equal(modelSees(), context);

		// `/tree` moves the live chat at once, but its file only with the next entry. Until then, neither branch counts.
		chat.branch(OLD_LEAF);
		await voice.emit("session_tree");
		await eventually(elsewhere);
		assert.deepEqual(stored(), original);

		// Now OMP saves the move, so the old branch is the active one, also after a restart.
		chat.branchWithSummary(OLD_LEAF, "Synthetic summary");
		await chat.flush();
		await voice.emit("session_tree");
		await eventually(rewound);
	} else {
		// The start alone repairs an index that OMP built again, and so does a running plugin.
		await eventually(rewound);
		dropIndex();
		await eventually(rewound);

		await voice.voice("index clear");
		await expect([]);
		// Paused until the next restart.
		await voice.voice("index");
		await voice.emit("session_tree");
		await expect([]);
		assert.equal(modelSees(), context);
		assert.deepEqual(stored(), original);
	}
	await voice.emit("session_shutdown");
	assert.deepEqual(injected, []);
}
