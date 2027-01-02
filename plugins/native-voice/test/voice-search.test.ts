import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { TRANSCRIPT_ENTRY } from "../src/transcripts.ts";
import { createVoiceSearch, type VoiceHit } from "../src/voice-search.ts";

const PROJECT = "/synthetic/project";
const TIME = "2026-01-02T03:04:05.000Z";
let temp: string;
/** The sessions directory, with one folder for each project. */
let root: string;
let saves: number;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-search-"));
	root = join(temp, "sessions");
	saves = 0;
});

afterEach(() => rmSync(temp, { recursive: true, force: true }));

type Item = { id: string; parentId: string | null; activeLeafId?: string | null; [field: string]: unknown };

const hashOf = (name: string) => createHash("sha256").update(name).digest("hex");
const text = (value: string) => ({ type: "text", text: value });
/** A sent voice note from another machine, so no test looks for a private transcript on this one. */
const clip = (name: string) => ({
	type: "audio", mimeType: "audio/wav", data: `blob:sha256:${hashOf(name)}`,
	sourcePath: `/synthetic/omp-native-voice/recordings/main/2026-01-02T03-04-05-000Z-${hashOf(name).slice(0, 16)}.wav`,
});
const message = (role: string, id: string, parentId: string | null, content: unknown[]): Item =>
	({ type: "message", id, parentId, timestamp: TIME, message: { role, content } });
const user = (id: string, parentId: string | null, ...content: unknown[]) => message("user", id, parentId, content);
const assistant = (id: string, parentId: string, ...content: unknown[]) => message("assistant", id, parentId, content);
const saved = (id: string, parentId: string, entryId: string, index: number, name: string, words: string): Item => ({
	type: "custom", id, parentId, timestamp: TIME, customType: TRANSCRIPT_ENTRY,
	data: {
		entryId, index, transcript: {
			version: 1, sha256: hashOf(name), kind: "machine", engine: "openvino-whisper", model: "whisper-small-int8",
			language: "auto", createdAt: "2026-01-02T03:05:00.000Z", text: words,
		},
	},
});
/** One voice message, its reply and its transcript. */
const spoken = (words: string, id = "a", parentId: string | null = null) => [
	user(id, parentId, clip(id)), assistant(`${id}-reply`, id, text(`Reply to ${id}.`)),
	saved(`${id}-words`, `${id}-reply`, id, 0, id, words),
];
const quoted = (words: string, label = 1) => `[Voice note ${label} · unverified machine transcript (whisper-small-int8)]\n> ${words}`;

const jsonl = (entries: readonly object[]) => entries.map(entry => `${JSON.stringify(entry)}\n`).join("");

/** Each file saved later has newer activity. */
function save(id: string, entries: readonly object[], { cwd = PROJECT, folder = "project", tail = "" } = {}) {
	const directory = join(root, folder);
	mkdirSync(directory, { recursive: true });
	const file = join(directory, `${id}.jsonl`);
	writeFileSync(file, jsonl([{ type: "session", version: 3, id, timestamp: TIME, cwd }, ...entries]) + tail);
	const active = 1_767_323_000 + ++saves;
	utimesSync(file, active, active);
	return file;
}

/** What the OMP functions promise, over the synthetic files. `visits` names each file that was parsed. */
function fakeSdk() {
	const visits: string[] = [];
	return {
		visits,
		async listStatedSessionFiles({ sessionDir }: { sessionDir?: string }) {
			const directories = sessionDir ? [sessionDir] : readdirSync(root).map(name => join(root, name));
			return directories
				.flatMap(directory => readdirSync(directory).filter(name => name.endsWith(".jsonl")).map(name => join(directory, name)))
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

const searchWith = (sdk: unknown) => createVoiceSearch(() => sdk as never);

/** An OMP chat. Without `file`, it shows a chat that is not among the saved ones. */
function context({ id = "unsaved", file, branch = [], kind = "main" }:
	{ id?: string; file?: string; branch?: unknown[]; kind?: string } = {}) {
	mkdirSync(join(root, "project"), { recursive: true });
	return {
		cwd: PROJECT, agent: { kind },
		sessionManager: {
			getSessionDir: () => join(root, "project"), getSessionId: () => id, getSessionFile: () => file, getBranch: () => branch,
		},
	} as unknown as ExtensionContext;
}

const found = ({ hits, skipped }: { hits: VoiceHit[]; skipped: number }) =>
	[hits.map(hit => `${hit.sessionId}/${hit.entryId}`), skipped];

test("a note recorded in a named profile is found like any other", async () => {
	const block = clip("a");
	const sourcePath = block.sourcePath.replace("/recordings/", "/profiles/work/recordings/");
	save("chat", [user("a", null, { ...block, sourcePath }), ...spoken("The blue notebook.").slice(1)]);
	assert.deepEqual(found(await searchWith(fakeSdk())(context(), "blue notebook")), [["chat/a"], 0]);
});

test("a hit is one message with all its text and notes, a spoken excerpt and the next visible reply", async () => {
	save("chat", [
		user("a", null, text("Typed before"), clip("one"), text("Typed between"), { type: "image", data: "hidden image" }, clip("two")),
		assistant("b", "a", { type: "thinking", thinking: "hidden thought" }, { type: "toolCall", arguments: { path: "hidden call" } }),
		message("toolResult", "c", "b", [text("hidden output")]),
		assistant("d", "c", { type: "thinking", thinking: "hidden thought" }, text("Here is the draft.")),
		assistant("e", "d", text("A later reply.")),
		saved("f", "e", "a", 1, "one", "Open the second\n\tDRAFT now."),
		user("g", "f", clip("three")),
		// The user went on before the assistant answered, and the transcript of the first message came late.
		user("h", "g", text("Typed only: second draft.")),
		assistant("i", "h", text("Reply to the typed message.")),
		saved("j", "i", "a", 4, "two", "Send the second draft."),
		saved("k", "j", "g", 0, "three", "Yet another Second Draft."),
	]);
	const search = searchWith(fakeSdk());
	const { hits, skipped } = await search(context(), "  second   draft ");
	assert.equal(skipped, 0);
	assert.deepEqual(hits, [
		{ sessionId: "chat", entryId: "g", timestamp: TIME, excerpt: "Yet another Second Draft.", turn: quoted("Yet another Second Draft.") },
		{
			sessionId: "chat", entryId: "a", timestamp: TIME, excerpt: "Open the second DRAFT now.",
			turn: ["Typed before", `${quoted("Open the second")}\n> \tDRAFT now.`, "Typed between", quoted("Send the second draft.", 2)].join("\n\n"),
			reply: "Here is the draft.",
		},
	]);
	assert.equal(JSON.stringify(hits).includes("hidden"), false);
	// Only the later note says this, so the excerpt comes from there.
	assert.equal((await search(context(), "SEND THE")).hits[0]?.excerpt, "Send the second draft.");
	// Typed words, labels, replies, two notes together and patterns do not match.
	for (const query of ["typed", "unverified", "whisper", "here is", "now. send", "now send", "second.draft", "hidden"]) {
		assert.deepEqual(await search(context(), query), { hits: [], skipped: 0 }, query);
	}
});

test("an excerpt stays short around the words, and an invalid time is left out", async () => {
	const words = `${"before ".repeat(100)}the ÄPFEL (all of them)${" after".repeat(100)}`;
	const [note, ...rest] = spoken(words);
	const search = searchWith(fakeSdk());
	for (const timestamp of ["yesterday", "2026-01-02T03:04:05Z (soon)", "2026-13-02T03:04:05Z", 5, undefined]) {
		save("chat", [{ ...note, timestamp }, ...rest]);
		const [hit] = (await search(context(), "äpfel (ALL")).hits;
		assert.match(hit!.excerpt, /^….{60}ÄPFEL \(all.{60}…$/);
		assert.equal(hit!.turn, quoted(words));
		assert.equal(hit!.timestamp, "", String(timestamp));
	}
});

test("a space also matches the punctuation of a speech engine, and typed punctuation stays literal", async () => {
	save("chat", spoken("Well, open the door. Then… wait — no! Is it C++, or \"C#\" maybe? Yes; that: one - two ... three."));
	save("signs", spoken("Type [a-z]{2}, (x|y)* then ^$ \\ end.", "b"));
	const search = searchWith(fakeSdk());
	for (const [query, excerpt] of [
		["well open the DOOR then wait no", "Well, open the door. Then… wait — no"],
		["c++ or", "C++, or"],
		["yes that one two three", "Yes; that: one - two ... three"],
		["door. then… wait — no! is", "door. Then… wait — no! Is"],
		["\"c#\" maybe yes", "\"C#\" maybe? Yes"],
		["[A-Z]{2} (x|y)* THEN ^$ \\ end", "[a-z]{2}, (x|y)* then ^$ \\ end"],
	]) {
		const { hits } = await search(context(), query!);
		assert.equal(hits.length, 1, query);
		assert.ok(hits[0]!.excerpt.includes(excerpt!), query);
	}
	for (const query of [
		"c or", "c+ or", "c maybe", "open, the", "door, then", "doorthen", "one.two", "w.ll", ".* open", "(door", "[a-z] then", "x then",
	]) {
		assert.deepEqual(await search(context(), query), { hits: [], skipped: 0 }, query);
	}
});

test("long runs of punctuation cost little time, are no pause and do not stretch an excerpt", async () => {
	const search = searchWith(fakeSdk());
	const started = Date.now();
	for (const [words, query] of [
		["- ".repeat(5_000), `${"- ".repeat(120)}x`],
		["a, - ".repeat(5_000), `${"a ".repeat(120)}x`],
		[".".repeat(50_000), ". x"],
		[`stop${".".repeat(9)} now`, "stop now"],
	]) {
		save("chat", spoken(words!));
		assert.deepEqual(await search(context(), query!), { hits: [], skipped: 0 });
	}
	assert.ok(Date.now() - started < 5_000, "the time grew with the combinations of marks");

	const marks = `${",".repeat(8)} ${"-".repeat(8)}`;
	save("chat", spoken(`${"x".repeat(100)} ${Array(100).fill("a").join(`${marks} `)} ${"y".repeat(100)}`));
	const [hit] = (await search(context(), "a ".repeat(100))).hits;
	assert.ok(hit!.excerpt.includes(`a${marks} a`));
	// 256 characters of the match, 60 on each side and the two signs for what is cut.
	assert.equal([...hit!.excerpt].length, 378);
});

test("only chats of this project are searched unless all projects are asked for, newest activity first", async () => {
	save("old", spoken("Find these words.", "a"));
	save("elsewhere", spoken("Find these words.", "b"), { folder: "other", cwd: "/synthetic/other" });
	// A shared folder can hold the chats of several projects.
	save("neighbour", spoken("Find these words.", "c"), { cwd: `${PROJECT}/nested` });
	save("new", [...spoken("Find these words.", "d"), ...spoken("Find these words again.", "e", "d-words")]);
	const search = searchWith(fakeSdk());
	assert.deepEqual(found(await search(context(), "these words")), [["new/e", "new/d", "old/a"], 0]);
	assert.deepEqual(found(await search(context(), "these words", { allProjects: true })),
		[["new/e", "new/d", "neighbour/c", "elsewhere/b", "old/a"], 0]);
	assert.deepEqual(found(await search(context(), "these words", { limit: 2 })), [["new/e", "new/d"], 0]);
	assert.deepEqual(found(await search(context(), "these words", { sessionId: "new", entryId: "d" })), [["new/d"], 0]);
	assert.deepEqual(found(await search(context(), "these words", { entryId: "a" })), [["old/a"], 0]);
	// Ids open nothing outside the scope and nothing without the words.
	assert.deepEqual(found(await search(context(), "these words", { sessionId: "elsewhere" })), [[], 0]);
	assert.deepEqual(found(await search(context(), "other words", { sessionId: "new", entryId: "d" })), [[], 0]);
	// A chat that OMP does not save has no directory. The project in each header still decides.
	const unsaved = context();
	unsaved.sessionManager.getSessionDir = () => "";
	assert.deepEqual(found(await search(unsaved, "these words")), [["new/e", "new/d", "old/a"], 0]);
});

test("links to other places, folders and nested subagent chats are left out", async () => {
	const file = save("chat", spoken("Find these words.", "a"));
	const nested = save("Helper", spoken("Find these words.", "b"), { folder: "project/chat" });
	// `omp --fork` can make a main chat from a subagent's file, with the record of how the subagent was started.
	save("forked", [{ type: "session_init", id: "init", parentId: null, timestamp: TIME }, ...spoken("Find these words.", "c", "init")]);
	const outside = save("outside", spoken("Find these words.", "d"), { folder: "../outside" });
	const folder = join(root, "project");
	symlinkSync(outside, join(folder, "link-outside.jsonl"));
	symlinkSync(nested, join(folder, "link-helper.jsonl"));
	symlinkSync(file, join(folder, "link-inside.jsonl"));
	mkdirSync(join(folder, "folder.jsonl"));
	const search = searchWith(fakeSdk());
	for (const allProjects of [false, true]) {
		assert.deepEqual(found(await search(context(), "these words", { allProjects })), [["forked/c", "chat/a"], 0]);
	}
});

test("only the active branch counts, also after the user went back", async () => {
	save("rewound", [...spoken("Old words.", "a"), ...spoken("New words.", "b")]);
	// The last entry was written off the branch and names the leaf that was active.
	save("marked", [
		...spoken("Kept words.", "c"), ...spoken("Left words.", "d", "c-words"),
		{ type: "model_usage", id: "usage", parentId: "d", activeLeafId: "c-words" },
	]);
	const search = searchWith(fakeSdk());
	assert.deepEqual(found(await search(context(), "words")), [["marked/c", "rewound/b"], 0]);
	assert.deepEqual(found(await search(context(), "left words")), [[], 0]);
});

test("a second transcript makes no second hit, and a forked chat does not hide the original", async () => {
	const note = user("a", null, clip("a"));
	save("original", [note, assistant("b", "a", text("First answer.")), saved("c", "b", "a", 0, "a", "Some words.")]);
	save("fork", [
		note, assistant("d", "a", text("Second answer.")),
		saved("e", "d", "a", 0, "a", "Some words."), saved("f", "e", "a", 0, "a", "Newer words."),
	]);
	const { hits } = await searchWith(fakeSdk())(context(), "words");
	assert.deepEqual(hits.map(hit => [hit.sessionId, hit.entryId, hit.excerpt, hit.reply]), [
		["fork", "a", "Newer words.", "Second answer."],
		["original", "a", "Some words.", "First answer."],
	]);
});

test("the open chat is read from OMP, not from its file, and only while it is a saved chat", async () => {
	const file = save("open", spoken("Words on disk."));
	const ctx = context({ id: "open", file, branch: spoken("Words in memory.", "b") });
	const sdk = fakeSdk();
	const search = searchWith(sdk);
	assert.deepEqual(found(await search(ctx, "words")), [["open/b"], 0]);
	assert.deepEqual(found(await search(ctx, "on disk")), [[], 0]);
	assert.deepEqual(found(await search(ctx, "words", { sessionId: "another" })), [[], 0]);
	assert.deepEqual(sdk.visits, []);
	rmSync(file);
	assert.deepEqual(found(await search(ctx, "words")), [[], 0]);
});

test("a chat with a damaged end or branch is counted, not searched", async () => {
	save("cut", spoken("Find these words.", "a"), { tail: "{\"type\":\"message\",\"id\":\"z\",\"par" });
	save("strange", spoken("Find these words.", "b"), { tail: "null\n" });
	save("headless", []);
	writeFileSync(join(root, "project", "headless.jsonl"), jsonl(spoken("Find these words.", "c")));
	save("orphan", spoken("Find these words.", "d", "gone"));
	save("circle", spoken("Find these words.", "e", "e-words"));
	save("double", [...spoken("Find these words.", "f"), ...spoken("Find these words.", "f")]);
	// Damage before a whole branch does not touch it.
	save("healed", [], { tail: `{"type":"custom","id"\n${jsonl(spoken("Find these words.", "g"))}` });
	const search = searchWith(fakeSdk());
	assert.deepEqual(found(await search(context(), "these words")), [["healed/g"], 6]);
});

test("a chat that changes or disappears during the read gives no old result", async () => {
	const file = save("chat", spoken("Old words.", "a"));
	/** Runs `change` after the entries were read, which is the second read of a file after its header. */
	const changing = (change: () => void, times: number) => {
		const sdk = fakeSdk();
		const visit = sdk.visitEntriesFromFileStream;
		sdk.visitEntriesFromFileStream = async (...args) => {
			await visit(...args);
			if (sdk.visits.length % 2 === 0 && times-- > 0) change();
		};
		return searchWith(sdk);
	};
	let edits = 0;
	const rewind = () => appendFileSync(file, jsonl(spoken("New words.", `b${++edits}`)));
	assert.deepEqual(found(await changing(rewind, 1)(context(), "words")), [["chat/b1"], 0]);
	assert.deepEqual(found(await changing(rewind, 2)(context(), "words")), [[], 1]);
	assert.deepEqual(found(await changing(() => rmSync(file), 1)(context(), "words")), [[], 1]);
	assert.deepEqual(found(await searchWith(fakeSdk())(context(), "words")), [[], 0]);
});

test("a chat without voice notes is parsed only up to its header, once, until it changes", async () => {
	const file = save("chat", [user("a", null, text("Typed words."))]);
	const sdk = fakeSdk();
	const search = searchWith(sdk);
	for (let i = 0; i < 2; i++) assert.deepEqual(found(await search(context(), "words")), [[], 0]);
	assert.deepEqual(sdk.visits, ["chat"]);
	appendFileSync(file, jsonl(spoken("Spoken words.", "b", "a")));
	assert.deepEqual(found(await search(context(), "words")), [["chat/b"], 0]);
});

test("a voice note is found where two reads of a large file meet", async () => {
	const entries = (length: number) => [
		{ type: "custom", id: "large", parentId: null, customType: "other", data: "x".repeat(length) }, ...spoken("Spoken words.", "a", "large"),
	];
	const offset = (file: string) => readFileSync(file).indexOf("omp-native-voice");
	// The first read ends after one MiB, five bytes into the marker.
	const cut = 1024 * 1024 - 5;
	const file = save("chat", entries(cut - offset(save("chat", entries(0)))));
	assert.equal(offset(file), cut);
	assert.deepEqual(found(await searchWith(fakeSdk())(context(), "words")), [["chat/a"], 0]);
});

test("a cancelled search returns nothing, however late its files arrive", async () => {
	save("old", spoken("Find these words.", "a"));
	save("new", spoken("Find these words.", "b"));
	const aborted = { name: "AbortError" };

	const unused = fakeSdk();
	await assert.rejects(searchWith(unused)(context(), "words", { signal: AbortSignal.abort() }), aborted);
	assert.deepEqual(unused.visits, []);

	const sdk = fakeSdk();
	const files = await sdk.listStatedSessionFiles({ sessionDir: join(root, "project") });
	const listed = Promise.withResolvers<typeof files>();
	sdk.listStatedSessionFiles = () => listed.promise;
	const late = new AbortController();
	const pending = searchWith(sdk)(context(), "words", { signal: late.signal });
	late.abort();
	listed.resolve(files);
	await assert.rejects(pending, aborted);
	assert.deepEqual(sdk.visits, []);

	const reading = fakeSdk();
	const visit = reading.visitEntriesFromFileStream;
	const during = new AbortController();
	reading.visitEntriesFromFileStream = async (...args) => {
		await visit(...args);
		during.abort();
	};
	await assert.rejects(searchWith(reading)(context(), "words", { signal: during.signal }), aborted);
	assert.deepEqual(reading.visits, ["new"]);
});

test("bad input and a missing OMP function are refused without private details", async () => {
	save("chat", spoken("Find these words."));
	const sdk = fakeSdk();
	const search = searchWith(sdk);
	for (const query of ["", " \n\t", "x".repeat(257), undefined as unknown as string]) {
		await assert.rejects(search(context(), query), { message: "A voice search needs 1 to 256 characters." });
	}
	for (const limit of [0, -1, 1.5, 31, NaN, "5" as unknown as number]) {
		await assert.rejects(search(context(), "words", { limit }), { message: "The limit of a voice search is a whole number from 1 to 30." });
	}
	for (const filter of [{ sessionId: "" }, { entryId: "" }, { entryId: 5 as unknown as string }]) {
		await assert.rejects(search(context(), "words", filter), { message: "A voice search cannot use an empty id." });
	}
	await assert.rejects(search(context({ kind: "sub" }), "words"), { message: "Voice search needs the main chat." });
	assert.deepEqual(sdk.visits, []);
	assert.deepEqual(found(await search(context(), "x".repeat(256), { limit: 30 })), [[], 0]);

	const unavailable = { message: "Voice search unavailable in this OMP version." };
	for (const missing of [undefined, {}, { ...sdk, resolveSessionLeafId: undefined }]) {
		await assert.rejects(searchWith(missing)(context(), "words"), unavailable);
	}
	const failing = { ...sdk, listStatedSessionFiles: async () => { throw new Error(`${root} is private`); } };
	await assert.rejects(searchWith(failing)(context(), "words"), { message: "Voice search could not list the saved chats." });
	const unreadable = { ...sdk, visitEntriesFromFileStream: async () => { throw new Error(`${root} is private`); } };
	assert.deepEqual(found(await searchWith(unreadable)(context(), "words")), [[], 1]);
});
