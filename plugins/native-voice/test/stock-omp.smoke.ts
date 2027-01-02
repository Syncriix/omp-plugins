/**
 * Optional check against an unmodified OMP. `node --test` does not pick it up. Run it with Bun:
 *   OMP_SDK_SRC=<absolute path of pi-coding-agent/src> bun --no-install test/stock-omp.smoke.ts
 * It runs in a child process whose home, OMP profile and data directories are one temporary folder. At its end, it
 * changes the profile with OMP's own function and checks that the recordings follow.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const AT = "2026-01-02T03:04:05.000Z";
const HERE = { session: "00000000-0000-4000-8000-000000000001", entry: "a0000001", said: "The cobalt, lantern opens the quiet gate." };
const THERE = { session: "00000000-0000-4000-8000-000000000002", entry: "b0000001", said: "A cobalt kite crosses the valley." };
const REWOUND = { entry: "c0000001", said: "The discarded marmot sings." };
const BEFORE = "Typed before the note";
const AFTER = "Typed after the note";
const REPLY = "Visible synthetic reply";
const THOUGHT = "Hidden synthetic thought";

const folders = (root: string) => ({
	HOME: join(root, "home"),
	PI_CODING_AGENT_DIR: join(root, "agent"),
	OMP_AGENT_DIR: join(root, "agent"),
	XDG_CONFIG_HOME: join(root, "config"),
	XDG_DATA_HOME: join(root, "data"),
	XDG_STATE_HOME: join(root, "state"),
	XDG_CACHE_HOME: join(root, "cache"),
	XDG_RUNTIME_DIR: join(root, "runtime"),
	TMPDIR: join(root, "tmp"),
});

const isolated = process.env.NATIVE_VOICE_SMOKE_ROOT;
if (isolated) {
	await smoke(isolated, process.env.OMP_SDK_SRC!);
	console.log("Native Voice works in this OMP.");
	process.exit(0); // OMP can keep handles open.
}

const sdk = process.env.OMP_SDK_SRC ?? "";
assert(isAbsolute(sdk), "Set OMP_SDK_SRC to the absolute path of pi-coding-agent/src.");
const root = realpathSync(mkdtempSync(join(tmpdir(), "native-voice-smoke-")));
try {
	const environment = folders(root);
	for (const path of Object.values(environment)) mkdirSync(path, { recursive: true, mode: 0o700 });
	// Only these variables: no profile, credentials or voice settings of the user reach OMP.
	const { status } = spawnSync(process.execPath, ["--no-install", fileURLToPath(import.meta.url)], {
		cwd: environment.HOME,
		env: { ...environment, PATH: process.env.PATH ?? "", OMP_SDK_SRC: realpathSync(sdk), NATIVE_VOICE_SMOKE_ROOT: root },
		stdio: "inherit",
		timeout: 120_000,
		killSignal: "SIGKILL",
	});
	process.exitCode = status ?? 1;
} finally {
	rmSync(root, { recursive: true, force: true });
}

/** A sent voice note between typed lines, its reply, and the transcript that is saved last. Starts at the root. */
function turn({ entry, said }: { entry: string; said: string }) {
	const sha256 = createHash("sha256").update(said).digest("hex");
	const sourcePath = `/synthetic/omp-native-voice/recordings/synthetic/2026-01-02T03-04-05-000Z-${sha256.slice(0, 16)}.wav`;
	const transcript = {
		version: 1, sha256, kind: "machine", engine: "openvino-whisper", model: "synthetic", language: "en", createdAt: AT, text: said,
	};
	return [
		{ type: "message", id: entry, parentId: null, message: { role: "user", content: [
			{ type: "text", text: BEFORE },
			{ type: "audio", mimeType: "audio/wav", data: `blob:sha256:${sha256}`, sourcePath },
			{ type: "text", text: AFTER },
		] } },
		{ type: "message", id: `${entry}-reply`, parentId: entry, message: { role: "assistant", stopReason: "stop", content: [
			{ type: "thinking", thinking: THOUGHT },
			{ type: "text", text: REPLY },
		] } },
		{
			type: "custom", customType: "native-voice-transcript", id: `${entry}-transcript`, parentId: `${entry}-reply`,
			data: { entryId: entry, index: 1, transcript },
		},
	].map(line => ({ ...line, timestamp: AT }));
}

/** The whole message, typed and spoken, then its reply, and no reasoning. */
function assertTurn(text: string) {
	const order = [BEFORE, HERE.said, AFTER, REPLY].map(part => text.lastIndexOf(part));
	assert(order[0] >= 0);
	assert.deepEqual(order, order.toSorted((a, b) => a - b));
	assert(!text.includes(THOUGHT));
}

async function smoke(root: string, sdk: string) {
	const environment = folders(root);
	for (const [name, path] of Object.entries(environment)) assert.equal(process.env[name], path);
	assert.equal(homedir(), environment.HOME);
	assert.equal(tmpdir(), environment.TMPDIR);

	// OMP reads its directories on import, so nothing above may load it.
	const { SessionManager } = await import(join(sdk, "index.ts"));
	const { loadExtensions } = await import(join(sdk, "extensibility/extensions/loader.ts"));
	const sessions = join(environment.PI_CODING_AGENT_DIR, "sessions");
	const project = join(environment.HOME, "project");
	const other = join(environment.HOME, "other");
	for (const path of [project, other]) mkdirSync(path);

	const chat = SessionManager.create(project);
	const save = (cwd: string, session: string, entries: object[]) => {
		// OMP itself writes the first lines, so they have this version's format: a title slot, then the header.
		const started = SessionManager.createEmptySessionFile(cwd);
		assert.equal(dirname(dirname(started)), sessions, "OMP must use the temporary profile");
		const lines = readFileSync(started, "utf8").trimEnd().split("\n");
		const header = { ...JSON.parse(lines.pop()!), id: session, timestamp: AT };
		rmSync(started);
		lines.push(...[header, ...entries].map(entry => JSON.stringify(entry)));
		writeFileSync(join(dirname(started), `2026-01-02T03-04-05-000Z_${session}.jsonl`), `${lines.join("\n")}\n`);
	};
	// The second turn starts at the root again, so a rewind left the first one on an old branch.
	save(project, HERE.session, [...turn(REWOUND), ...turn(HERE)]);
	save(other, THERE.session, turn(THERE));
	const stored = () => readdirSync(sessions, { recursive: true }).map(String).sort().map(name => {
		const path = join(sessions, name);
		return [name, statSync(path).isFile() ? readFileSync(path, "utf8") : undefined];
	});
	const original = stored();

	type Item = { label: string; value: { sessionId: string; entryId: string } };
	type Source = { search(typed: string, cursor: string | undefined, signal: AbortSignal): Promise<{ items: Item[] }> };
	type Page = { render(width: number): readonly string[]; handleInput(raw: string): void };
	const notices: string[] = [];
	const lists: { title: string; all: Item[]; filtered: Item[] }[] = [];
	const pages: { rows: readonly string[]; closed: boolean }[] = [];
	const ctx = {
		cwd: project, mode: "tui", hasUI: true, model: undefined, sessionManager: chat,
		agent: { kind: "main", id: "main", name: "main", depth: 0 },
		// OMP shares `select` and `editor` with guests of the session. Without them here, a search that calls one fails.
		ui: {
			notify(text: string) { notices.push(text); },
			async searchSelect(title: string, source: Source) {
				const { signal } = new AbortController();
				const [all, filtered] = await Promise.all(["", "LANTERN"].map(async typed =>
					(await source.search(typed, undefined, signal)).items));
				lists.push({ title, all, filtered });
				return filtered[0]?.value;
			},
			async custom(open: (screen: object, theme: unknown, keys: unknown, done: () => void) => Page | Promise<Page>) {
				let closed = false;
				const screen = { size: () => ({ columns: 100, rows: 40 }), requestRender() {} };
				const page = await open(screen, undefined, undefined, () => { closed = true; });
				const rows = page.render(100);
				page.handleInput("\x1b");
				pages.push({ rows, closed });
			},
		},
	};
	const load = async () => {
		const { extensions, errors } = await loadExtensions([fileURLToPath(new URL("../src/native-voice.ts", import.meta.url))], project);
		assert.deepEqual(errors, []);
		return extensions[0];
	};

	// Without the opt-in there is only the command for people. It needs neither a model nor a transcriber.
	const standard = await load();
	assert(!standard.tools.has("voice_search"));
	const voice = standard.commands.get("voice");
	assert(voice.getArgumentCompletions("se").some((item: { value: string }) => item.value === "search"));
	await voice.handler("help", ctx);
	assert.match(notices.join("\n"), /\/voice search/);

	notices.length = 0;
	await voice.handler("search --all cobalt", ctx);
	assert.deepEqual(notices, []);
	assert.equal(lists.length, 1);
	assert.equal(pages.length, 1);
	const [{ title, all, filtered }] = lists;
	const [{ rows, closed }] = pages;
	const [listed, narrowed] = [all, filtered].map(items =>
		items.map(({ value }) => `${value.sessionId} ${value.entryId}`).sort());
	assert.deepEqual(listed, [HERE, THERE].map(({ session, entry }) => `${session} ${entry}`));
	assert.deepEqual(narrowed, [`${HERE.session} ${HERE.entry}`]);
	for (const heading of [title, rows[0]]) assert.doesNotMatch(heading, /cobalt|lantern/i);
	assert(rows.length <= 40 && rows.every(row => row.length <= 100));
	assert(rows.some(row => row.includes(HERE.session) && row.includes(HERE.entry)));
	assert.match(rows.join("\n"), /unverified/i);
	assertTurn(rows.join("\n"));
	assert(closed);

	process.env.OMP_NATIVE_VOICE_SEARCH = "1";
	const tool = (await load()).tools.get("voice_search").definition;
	assert.equal(tool.approval, "read");
	const search = async (params: object) => {
		const result = await tool.execute("smoke", params, undefined, undefined, ctx);
		assert(!result.isError);
		// `all` also holds whatever the tool returns outside its readable text.
		return { text: result.content.map((part: { text: string }) => part.text).join("\n"), all: JSON.stringify(result) };
	};
	const found = ({ all }: { all: string }) => [HERE, THERE].filter(({ session }) => all.includes(session));

	const here = await search({ query: "COBALT  lantern" });
	assert.deepEqual(found(here), [HERE]);
	for (const part of [HERE.entry, AT, HERE.said]) assert(here.text.includes(part), part);
	assert.match(here.text, /unverified/i);
	for (const part of [BEFORE, AFTER, REPLY, THOUGHT]) assert(!here.all.includes(part), part);

	assert.deepEqual(found(await search({ query: "cobalt" })), [HERE]);
	const everywhere = await search({ query: "cobalt", allProjects: true });
	assert.deepEqual(found(everywhere), [HERE, THERE]);
	assert(everywhere.text.includes(THERE.entry));

	const context = await search({ query: "cobalt lantern", context: true });
	assertTurn(context.text);
	assert(!context.all.includes(THOUGHT));

	// Typed words, and speech that a rewind left behind, are not spoken words of any chat.
	for (const query of [BEFORE, REWOUND.said]) assert.deepEqual(found(await search({ query, allProjects: true })), []);

	assert.deepEqual(stored(), original);
	assert.deepEqual(chat.getEntries(), []);
	const archive = join(environment.XDG_DATA_HOME, "omp-native-voice");
	assert(!existsSync(archive));

	const { getActiveProfile, setProfile } = await import(Bun.resolveSync("@oh-my-pi/pi-utils", sdk));
	// This copy of the module is not the loaded plugin's. Like an exporter, it has only the variables that OMP sets.
	const { storeWav } = await import("../src/archive.ts");
	const session = chat.getSessionId();
	const profiles = [undefined, "work", "0.b_c-d", "x".repeat(64)];
	for (const [index, name] of profiles.entries()) {
		setProfile(name);
		assert.equal(getActiveProfile(), name);
		// One second for the first profile, two for the second and so on, at two bytes a second.
		const wav = Buffer.alloc(46 + 2 * index);
		wav.write("RIFF\0\0\0\0WAVEfmt \x10", "latin1");
		wav.writeUInt32LE(2, 28);
		wav.write("data", 36);
		wav.writeUInt32LE(2 + 2 * index, 40);
		const place = name ? join(archive, "profiles", name) : archive;
		assert.equal(dirname(storeWav(session, wav, new Date(AT))), join(place, "recordings", session));
	}
	// The plugin follows OMP's own function, not variables that a .env file changed later.
	for (const [index, name] of profiles.entries()) {
		setProfile(name);
		process.env.OMP_PROFILE = process.env.PI_PROFILE = "other";
		const shown: string[][] = [];
		await voice.handler("list", { ...ctx, ui: { ...ctx.ui, async select(_title: string, rows: string[]) { shown.push(rows); } } });
		assert.deepEqual(shown, [[`1. 2026-01-02 03:04:05 UTC · ${index + 1}.0 s`]], name);
	}
	for (const name of ["..", "../work", "a/b", ".hidden", "work.", "Work", "x".repeat(65)]) {
		assert.throws(() => setProfile(name), name);
		process.env.OMP_PROFILE = name;
		assert.throws(() => storeWav(session, Buffer.alloc(0), new Date(AT)), /Invalid OMP profile/, name);
	}
}
