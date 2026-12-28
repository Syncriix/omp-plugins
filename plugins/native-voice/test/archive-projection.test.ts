import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync,
	symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { archivePath } from "../src/archive.ts";
import { voiceProjections, voiceRows, type Projection } from "../src/archive-projection.ts";
import { TRANSCRIPT_ENTRY, transcriptDirectory } from "../src/transcripts.ts";

const TIME = "2026-01-02T03:04:05.000Z";
const LATER = "2026-01-02T04:05:06.789Z";
const LABEL = "[Voice note · unverified machine transcript] ";
const dataHome = process.env.XDG_DATA_HOME;
let temp: string;
let agent: string;
/** The sessions directory, with one folder for each project. */
let root: string;
let saves: number;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-projection-"));
	process.env.XDG_DATA_HOME = join(temp, "data");
	agent = join(temp, "agent");
	root = join(agent, "sessions");
	mkdirSync(root, { recursive: true });
	saves = 0;
});

afterEach(() => {
	if (dataHome === undefined) delete process.env.XDG_DATA_HOME;
	else process.env.XDG_DATA_HOME = dataHome;
	rmSync(temp, { recursive: true, force: true });
});

type Item = { id: string; parentId: string | null; activeLeafId?: string | null; [field: string]: unknown };

const hashOf = (name: string) => createHash("sha256").update(name).digest("hex");
const clipName = (name: string) => `2026-01-02T03-04-05-000Z-${hashOf(name).slice(0, 16)}.wav`;
const text = (value: string) => ({ type: "text", text: value });
/** A sent voice note from another machine. */
const clip = (name: string) => ({
	type: "audio", mimeType: "audio/wav", data: `blob:sha256:${hashOf(name)}`,
	sourcePath: `/synthetic/omp-native-voice/recordings/main/${clipName(name)}`,
});
/** A sent voice note from this machine's archive, which can have a private transcript. Its WAV does not exist. */
const ownClip = (name: string) => ({ ...clip(name), sourcePath: join(archivePath(), "recordings", "main", clipName(name)) });
const message = (role: string, id: string, parentId: string | null, content: unknown[], fields: object = {}): Item =>
	({ type: "message", id, parentId, timestamp: TIME, message: { role, content, ...fields } });
const user = (id: string, parentId: string | null, ...content: unknown[]) => message("user", id, parentId, content);
const transcriptOf = (name: string, words: string) => ({
	version: 1, sha256: hashOf(name), kind: "machine", engine: "openvino-whisper", model: "whisper-small-int8",
	language: "auto", createdAt: "2026-01-02T03:05:00.000Z", text: words,
});
const saved = (id: string, parentId: string, entryId: string, index: number, name: string, words: string): Item => ({
	type: "custom", id, parentId, timestamp: LATER, customType: TRANSCRIPT_ENTRY,
	data: { entryId, index, transcript: transcriptOf(name, words) },
});
/** One voice message, its reply and its transcript. */
const spoken = (words: string, id = "a", parentId: string | null = null) => [
	user(id, parentId, clip(id)), message("assistant", `${id}-reply`, id, [text(`Reply to ${id}.`)]),
	saved(`${id}-words`, `${id}-reply`, id, 0, id, words),
];

function sidecar(name: string, words: string) {
	mkdirSync(transcriptDirectory(), { recursive: true, mode: 0o700 });
	const path = join(transcriptDirectory(), `${hashOf(name)}.json`);
	writeFileSync(path, JSON.stringify(transcriptOf(name, words)), { mode: 0o600 });
	return path;
}

const jsonl = (entries: readonly object[]) => entries.map(entry => `${JSON.stringify(entry)}\n`).join("");

/** Each file saved later has newer activity. */
function save(id: string, entries: readonly object[], { folder = "project", tail = "", name = id } = {}) {
	const directory = join(root, folder);
	mkdirSync(directory, { recursive: true });
	const file = join(directory, `${name}.jsonl`);
	writeFileSync(file, jsonl([{ type: "session", version: 3, id, timestamp: TIME, cwd: "/synthetic/project" }, ...entries]) + tail);
	const active = 1_767_323_000 + ++saves;
	utimesSync(file, active, active);
	return file;
}

/** What the OMP functions promise, but the list also has links and hidden files. `visits` names each parsed file. */
function fakeSdk() {
	const visits: string[] = [];
	return {
		visits,
		async listStatedSessionFiles({ sessionsRoot }: { sessionsRoot?: string }): Promise<{ file: string }[]> {
			assert.equal(sessionsRoot, root);
			return readdirSync(root)
				.flatMap(project => readdirSync(join(root, project)).map(name => join(root, project, name)))
				.filter(file => file.endsWith(".jsonl"))
				.map(file => ({ file, stat: statSync(file) }))
				.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
		},
		async visitEntriesFromFileStream(file: string, visit: (entry: unknown) => void | boolean,
			options: { shouldContinue?: () => boolean; onMalformedRecord?: () => void } = {}) {
			visits.push(basename(file, ".jsonl"));
			for (const line of readFileSync(file, "utf8").split("\n").filter(line => line.trim())) {
				if (options.shouldContinue?.() === false) return;
				let entry: unknown;
				try {
					entry = JSON.parse(line);
				} catch {
					options.onMalformedRecord?.();
					continue;
				}
				if (visit(entry) === false) return;
			}
		},
		resolveSessionLeafId(entries: readonly Item[]) {
			const last = entries.at(-1);
			if (!last) return null;
			const leaf = last.activeLeafId === undefined ? last.id : last.activeLeafId;
			if (leaf === null || entries.some(entry => entry.id === leaf)) return leaf;
			return entries.findLast(entry => entry.activeLeafId === undefined)?.id ?? null;
		},
	};
}

const project = (sdk: unknown, onlyFile?: string, signal = new AbortController().signal) =>
	voiceProjections(sdk as never, agent, signal, onlyFile);
const all = (sdk: unknown = fakeSdk(), onlyFile?: string) => Array.fromAsync(project(sdk, onlyFile));
/** The transcripts in the rows, without the label that each of them must have. */
const words = ({ rows }: Projection) => rows.map(row => {
	assert.ok(row.text.startsWith(LABEL), row.text);
	return row.text.slice(LABEL.length);
});
/** Each projection as its path below the sessions directory and its words. */
const brief = (projections: Projection[]) =>
	projections.map(projection => [relative(root, projection.file), ...words(projection)]);

test("each transcribed note is one row with its message, block, audio and original time, and nothing is written", async () => {
	const entries = [
		user("a", null, text("Typed before"), clip("one"), text("Typed between"), clip("two"), { type: "image", data: "" }, clip("one")),
		message("assistant", "b", "a", [{ type: "thinking", thinking: "A thought" }, text("A reply")]),
		saved("c", "b", "a", 1, "one", "First words."),
		saved("d", "c", "a", 3, "two", "Second words."),
		saved("e", "d", "a", 5, "one", "First words."),
		// The latest transcript of a note replaces the earlier one.
		saved("f", "e", "a", 3, "two", "Better second words."),
		{ ...user("g", "f", clip("three")), timestamp: LATER },
		saved("h", "g", "g", 0, "three", "Third words."),
		{ ...user("i", "h", clip("four")), timestamp: "yesterday" },
		saved("j", "i", "i", 0, "four", " Fourth\n\twords. "),
		// A transcript of other audio, of another block and of no message at all.
		user("k", "j", clip("five"), text("Typed only")),
		saved("l", "k", "k", 0, "six", "Wrong audio."),
		saved("m", "l", "k", 1, "five", "Wrong block."),
		saved("n", "m", "gone", 0, "five", "Wrong message."),
	];
	const file = save("chat", entries);
	const stored = () => readdirSync(temp, { recursive: true }).map(String).sort().map(name => {
		const stat = statSync(join(temp, name));
		return [name, stat.mtimeMs, stat.isFile() ? readFileSync(join(temp, name), "utf8") : undefined];
	});
	const before = stored();
	const [projection, ...others] = await all();
	assert.deepEqual(others, []);
	assert.equal(projection!.file, file);
	assert.equal(projection!.sessionId, "chat");
	const at = Date.parse(TIME);
	assert.deepEqual(projection!.rows, [
		{ entryId: "a", index: 1, sha256: hashOf("one"), at, text: `${LABEL}First words.` },
		{ entryId: "a", index: 3, sha256: hashOf("two"), at, text: `${LABEL}Better second words.` },
		{ entryId: "a", index: 5, sha256: hashOf("one"), at, text: `${LABEL}First words.` },
		{ entryId: "g", index: 0, sha256: hashOf("three"), at: Date.parse(LATER), text: `${LABEL}Third words.` },
		{ entryId: "i", index: 0, sha256: hashOf("four"), at: 0, text: `${LABEL} Fourth\n\twords. ` },
	]);
	assert.equal(projection!.current(), true);
	assert.deepEqual(stored(), before);
	// The branch that OMP holds in memory gives the same rows.
	assert.deepEqual(voiceRows(entries), projection!.rows);
	assert.deepEqual(voiceRows([]), []);
});

test("a private transcript counts until it changes, and one in the chat goes first", async () => {
	save("chat", [user("a", null, ownClip("one"), ownClip("two")), saved("b", "a", "a", 1, "two", "Saved in the chat.")]);
	const path = sidecar("one", "Private words.");
	const [first] = await all();
	assert.deepEqual(words(first!), ["Private words.", "Saved in the chat."]);
	sidecar("one", "Private words.");
	sidecar("two", "Never used.");
	assert.equal(first!.current(), true);
	sidecar("one", "Other words.");
	assert.equal(first!.current(), false);

	const [second] = await all();
	assert.deepEqual(words(second!), ["Other words.", "Saved in the chat."]);
	rmSync(path);
	assert.equal(second!.current(), false);

	const [third] = await all();
	assert.deepEqual(words(third!), ["Saved in the chat."]);
	assert.equal(third!.current(), true);
	sidecar("one", "Late words.");
	assert.equal(third!.current(), false);
	// The recordings were never there.
	assert.equal(existsSync(join(archivePath(), "recordings")), false);
});

test("only the active branch counts, also after the user went back", async () => {
	save("siblings", [...spoken("Left words.", "a"), ...spoken("Kept words.", "b")]);
	save("rewound", [
		...spoken("Kept words.", "a"), ...spoken("Left words.", "b", "a-words"),
		{ type: "label", id: "back", parentId: "a-words" },
	]);
	// The last entry was written off the branch and names the leaf that was active.
	save("marked", [
		...spoken("Kept words.", "a"), ...spoken("Left words.", "b", "a-words"),
		{ type: "model_usage", id: "usage", parentId: "b", activeLeafId: "a-words" },
	]);
	save("cleared", [...spoken("Left words."), { type: "model_usage", id: "usage", parentId: "a", activeLeafId: null }]);
	// The user went back to before the transcript was saved.
	save("untold", [...spoken("Left words."), { type: "label", id: "back", parentId: "a-reply" }]);
	assert.deepEqual(brief(await all()), [
		["project/untold.jsonl"], ["project/cleared.jsonl"], ["project/marked.jsonl", "Kept words."],
		["project/rewound.jsonl", "Kept words."], ["project/siblings.jsonl", "Kept words."],
	]);
});

test("a readable chat without spoken words gives no rows, so that old ones can go", async () => {
	const file = save("chat", spoken("Old words."));
	assert.deepEqual(brief(await all()), [["project/chat.jsonl", "Old words."]]);
	const agentClip = (fields: object) =>
		[message("user", "a", null, [clip("a")], fields), saved("b", "a", "a", 0, "a", "Not said by the user.")];
	const started = (parentId: string | null) => ({ type: "session_init", id: "init", parentId, timestamp: TIME });
	for (const entries of [
		[],
		[user("a", null, text("Typed words about omp-native-voice."))],
		[user("a", null, clip("a"))],
		agentClip({ synthetic: true }),
		agentClip({ attribution: "agent" }),
		agentClip({ parentIrc: true }),
		[message("assistant", "a", null, [clip("a")]), saved("b", "a", "a", 0, "a", "Not said by the user.")],
		// The chat of a subagent, or a fork of it, wherever its start was recorded.
		[started(null), ...spoken("Subagent words.", "a", "init")],
		[...spoken("Subagent words."), started("a-words")],
		[started(null), ...spoken("Subagent words.")],
	]) {
		save("chat", entries);
		for (const onlyFile of [undefined, file]) {
			const [projection, ...others] = await all(fakeSdk(), onlyFile);
			assert.deepEqual([projection?.file, projection?.sessionId, projection?.rows, others], [file, "chat", [], []],
				JSON.stringify(entries));
			assert.equal(projection!.current(), true);
		}
	}
});

test("a chat without voice notes is parsed only up to its header", async () => {
	save("typed", [user("a", null, text("Typed words."))], { tail: "{\"cut" });
	save("voice", spoken("Spoken words."));
	const sdk = fakeSdk();
	assert.deepEqual(brief(await all(sdk)), [["project/voice.jsonl", "Spoken words."], ["project/typed.jsonl"]]);
	assert.deepEqual(sdk.visits, ["voice", "voice", "typed"]);
});

test("a damaged branch retracts old rows, but a file with no trustworthy header cannot target a chat", async () => {
	save("cut", spoken("Some words."), { tail: "{\"type\":\"message\",\"id\":\"z\",\"par" });
	save("strange", spoken("Some words."), { tail: "null\n" });
	save("orphan", spoken("Some words.", "a", "gone"));
	save("circle", spoken("Some words.", "a", "a-words"));
	save("double", [...spoken("Some words."), ...spoken("Some words.")]);
	const folder = join(root, "project");
	writeFileSync(join(folder, "headless.jsonl"), jsonl(spoken("Some words.")));
	writeFileSync(join(folder, "unnamed.jsonl"), jsonl([{ type: "session", version: 3 }, ...spoken("Some words.")]));
	writeFileSync(join(folder, "empty.jsonl"), "");
	const failing = save("failing", spoken("Some words."));
	// Damage before a whole branch does not touch it.
	save("healed", [], { tail: `{"type":"custom","id"\n${jsonl(spoken("Healed words."))}` });
	const sdk = fakeSdk();
	const visit = sdk.visitEntriesFromFileStream;
	sdk.visitEntriesFromFileStream = async (file, ...rest) => {
		if (file === failing) throw new Error("Synthetic failure");
		return visit(file, ...rest);
	};
	const result = await all(sdk);
	assert.deepEqual(brief(result.filter(p => !p.uncertain)), [["project/healed.jsonl", "Healed words."]]);
	const broken = result.filter(p => p.uncertain);
	assert.deepEqual(broken.map(p => p.sessionId).sort(), ["circle", "cut", "double", "orphan", "strange"]);
	assert(broken.every(p => p.rows.length === 0 && p.current()));
});

test("only chats directly in a project folder count, each once and under its own path", async () => {
	const file = save("chat", spoken("Some words."));
	const nested = save("Helper", spoken("Nested words."), { folder: "project/chat" });
	const outside = save("outside", spoken("Outside words."), { folder: "../../outside" });
	const hidden = save("hidden", spoken("Hidden words."), { name: ".hidden" });
	const folder = join(root, "project");
	const inside = join(folder, "link-inside.jsonl");
	const linked = {
		nested: join(folder, "link-nested.jsonl"), outside: join(folder, "link-outside.jsonl"),
		folder: join(root, "linked"), alias: join(root, "alias"),
	};
	symlinkSync(file, inside);
	symlinkSync(nested, linked.nested);
	symlinkSync(outside, linked.outside);
	symlinkSync(join(temp, "outside"), linked.folder);
	symlinkSync(folder, linked.alias);
	mkdirSync(join(folder, "folder.jsonl"));
	const other = join(folder, "chat.txt");
	cpSync(file, other);

	const expected = [["project/chat.jsonl", "Some words."]];
	assert.deepEqual(brief(await all()), expected);
	// OMP lists a chat with a second name only once, and that can be the link.
	const sdk = fakeSdk();
	sdk.listStatedSessionFiles = async () => [{ file: inside }];
	assert.deepEqual(brief(await all(sdk)), expected);

	for (const path of [file, inside, join(linked.alias, "chat.jsonl")]) {
		assert.deepEqual(brief(await all(fakeSdk(), path)), expected, path);
	}
	const unread = fakeSdk();
	for (const path of [
		nested, outside, hidden, other, linked.nested, linked.outside, join(linked.folder, "outside.jsonl"),
		join(folder, "folder.jsonl"), join(folder, "gone.jsonl"), folder, root, "",
	]) assert.deepEqual(await all(unread, path), [], path);
	assert.deepEqual(unread.visits, []);

	// The agent directory itself can be reached through a link. OMP then lists every chat that way.
	const home = join(temp, "home");
	symlinkSync(agent, home);
	const [projection] = await Array.fromAsync(
		voiceProjections(fakeSdk() as never, home, new AbortController().signal, file));
	assert.equal(projection!.file, join(home, "sessions", "project", "chat.jsonl"));
	assert.equal(projection!.current(), true);
});

test("copies and forks with the same session id are separate files", async () => {
	save("chat", spoken("Some words."));
	save("chat", [...spoken("Some words."), ...spoken("More words.", "b", "a-words")], { folder: "other" });
	const projections = await all();
	assert.deepEqual(brief(projections), [["other/chat.jsonl", "Some words.", "More words."], ["project/chat.jsonl", "Some words."]]);
	assert.deepEqual(projections.map(({ sessionId }) => sessionId), ["chat", "chat"]);
});

test("one chat is read without a list and without the others", async () => {
	const file = save("one", spoken("Some words."));
	save("two", spoken("Other words."));
	const sdk = fakeSdk();
	sdk.listStatedSessionFiles = () => assert.fail("no list is needed");
	assert.deepEqual(brief(await all(sdk, file)), [["project/one.jsonl", "Some words."]]);
	assert.deepEqual(sdk.visits, ["one", "one"]);
});

test("a chat that changes during the read is read once more, then left out", async () => {
	const file = save("chat", spoken("Old words."));
	/** Runs `change` after the entries were read, which is the second read of the file after its header. */
	const changing = (change: () => void, times: number) => {
		const sdk = fakeSdk();
		const visit = sdk.visitEntriesFromFileStream;
		sdk.visitEntriesFromFileStream = async (...args) => {
			await visit(...args);
			if (sdk.visits.length % 2 === 0 && times-- > 0) change();
		};
		return sdk;
	};
	let edits = 0;
	const rewind = () => appendFileSync(file, jsonl(spoken("New words.", `b${++edits}`)));
	const [projection] = await all(changing(rewind, 1));
	assert.deepEqual(projection!.rows.map(row => row.entryId), ["b1"]);
	assert.equal(projection!.current(), true);
	assert.deepEqual(await all(changing(rewind, 2)), []);
	assert.deepEqual(await all(changing(() => rmSync(file), 1)), []);
});

test("rows are out of date as soon as the file or its place changes", async () => {
	const file = join(root, "project", "chat.jsonl");
	const copy = join(temp, "copy.jsonl");
	const moved = join(temp, "moved");
	for (const [name, change] of Object.entries({
		append: () => appendFileSync(file, jsonl([{ type: "label", id: "z", parentId: "a-words" }])),
		remove: () => rmSync(file),
		// The same bytes and time in another file.
		replace() {
			cpSync(file, copy, { preserveTimestamps: true });
			renameSync(copy, file);
		},
		link() {
			renameSync(file, copy);
			symlinkSync(copy, file);
		},
		linkedFolder() {
			renameSync(join(root, "project"), moved);
			symlinkSync(moved, join(root, "project"));
		},
	})) {
		save("chat", spoken("Some words."));
		const [projection] = await all();
		assert.equal(projection!.current(), true, name);
		change();
		assert.equal(projection!.current(), false, name);
		for (const path of [join(root, "project"), copy, moved]) rmSync(path, { recursive: true, force: true });
	}
});

test("a cancelled pass stops with an error instead of an end", async () => {
	save("old", spoken("Some words."));
	save("new", spoken("Some words."));
	const aborted = { name: "AbortError" };

	const unused = fakeSdk();
	unused.listStatedSessionFiles = () => assert.fail("nothing is listed");
	await assert.rejects(project(unused, undefined, AbortSignal.abort()).next(), aborted);

	const sdk = fakeSdk();
	const between = new AbortController();
	const pass = project(sdk, undefined, between.signal);
	assert.equal((await pass.next()).value?.sessionId, "new");
	between.abort();
	await assert.rejects(pass.next(), aborted);
	assert.deepEqual(sdk.visits, ["new", "new"]);

	const reading = fakeSdk();
	const visit = reading.visitEntriesFromFileStream;
	const during = new AbortController();
	reading.visitEntriesFromFileStream = async (...args) => {
		await visit(...args);
		during.abort();
	};
	await assert.rejects(project(reading, undefined, during.signal).next(), aborted);
	assert.deepEqual(reading.visits, ["new"]);
});

test("an OMP without the needed functions is an error, not a history without voice", async () => {
	save("chat", spoken("Some words."));
	for (const missing of [null, {}, { ...fakeSdk(), visitEntriesFromFileStream: undefined }]) {
		await assert.rejects(all(missing), { message: "Voice search unavailable in this OMP version." });
	}
	assert.deepEqual(await Array.fromAsync(voiceProjections(
		{ ...fakeSdk(), listStatedSessionFiles: async () => [] } as never, join(temp, "nowhere"), new AbortController().signal)), []);
});
