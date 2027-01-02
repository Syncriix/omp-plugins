import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { storeWav } from "../src/archive.ts";
import {
	countSaved, pendingVoiceJobs, readTranscript, TRANSCRIPT_ENTRY, transcriptDirectory, unsavedTranscripts, voiceJobs,
	voiceTurn, voiceTurns, type Transcript,
} from "../src/transcripts.ts";

const environment = Object.fromEntries(["XDG_DATA_HOME", "OMP_PROFILE", "PI_PROFILE"].map(name => [name, process.env[name]]));
let temp: string;
let recordings: string;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-transcripts-"));
	for (const name of Object.keys(environment)) delete process.env[name];
	process.env.XDG_DATA_HOME = join(temp, "data");
	recordings = join(temp, "data", "omp-native-voice", "recordings");
});

afterEach(() => {
	for (const [name, value] of Object.entries(environment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(temp, { recursive: true, force: true });
});

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function wav(level: number, samples = 240) {
	const header = Buffer.alloc(44);
	header.write("RIFFxxxxWAVEfmt ", 0, "latin1");
	header.writeUInt32LE(36 + samples * 2, 4);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(24000, 24);
	header.writeUInt32LE(48000, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36, "latin1");
	header.writeUInt32LE(samples * 2, 40);
	return Buffer.concat([header, Buffer.alloc(samples * 2, level)]);
}

interface Note { bytes: Buffer; sha256: string; path: string }

function note(level: number, session = "session-1"): Note {
	const bytes = wav(level);
	return { bytes, sha256: sha256(bytes), path: storeWav(session, bytes, new Date(Date.UTC(2026, 0, 2, 3, 4, level))) };
}

const inline = (voice: Note) => ({
	type: "audio", mimeType: "audio/wav", data: voice.bytes.toString("base64"), sourcePath: voice.path, durationSeconds: 0.01,
});
const blob = (voice: Note) => ({ ...inline(voice), data: `blob:sha256:${voice.sha256}` });
const job = (voice: Note) => ({ sha256: voice.sha256, sourcePath: voice.path });
const text = (value: string) => ({ type: "text", text: value });

function user(id: string, parentId: string | null, content: unknown, message: object = {}) {
	return {
		type: "message", id, parentId, timestamp: "2026-01-02T03:04:05.000Z",
		message: { role: "user", content, timestamp: 1767323045000, ...message },
	};
}

function assistant(id: string, parentId: string | null) {
	return {
		type: "message", id, parentId, timestamp: "2026-01-02T03:04:06.000Z",
		message: { role: "assistant", content: [text("Noted.")], stopReason: "stop", timestamp: 1767323046000 },
	};
}

/** What OMP's getBranch() returns for a leaf: the path from the root, in order. */
function branch(entries: readonly { id: string; parentId: string | null }[], leaf: string) {
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	const path = [];
	for (let entry = byId.get(leaf); entry; entry = entry.parentId ? byId.get(entry.parentId) : undefined) path.unshift(entry);
	return path;
}

function sidecar(voice: { sha256: string }, fields: object = {}, name = voice.sha256) {
	mkdirSync(transcriptDirectory(), { recursive: true, mode: 0o700 });
	const path = join(transcriptDirectory(), `${name}.json`);
	writeFileSync(path, JSON.stringify(transcriptOf(voice, fields)), { mode: 0o600 });
	return path;
}

function transcriptOf(voice: { sha256: string }, fields: object = {}): Transcript {
	return {
		version: 1, sha256: voice.sha256, kind: "machine", engine: "openvino-whisper", model: "whisper-small-int8",
		language: "auto", createdAt: "2026-01-02T03:05:00.000Z", text: " Please check the second draft. ", ...fields,
	} as Transcript;
}

/** A transcript saved in the session: a custom entry after the note, on the note's branch. */
const saved = (id: string, parentId: string, entryId: unknown, index: unknown, transcript: unknown) => ({
	type: "custom", id, parentId, timestamp: "2026-01-02T03:05:01.000Z",
	customType: TRANSCRIPT_ENTRY, data: { entryId, index, transcript },
});

test("jobs are every note the user sent on the active branch, in order and with repeats", () => {
	const first = note(1);
	const second = note(2);
	const forked = note(3, "parent-session");
	const sibling = note(4);
	const entries = [
		user("root", null, "Text only, before any note."),
		user("a", "root", [text("First"), inline(first)]),
		assistant("b", "a"),
		user("c", "b", [text(" "), blob(second), blob(first), inline(forked)]),
		user("d", "b", [inline(sibling), inline(first)]),
	];
	assert.deepEqual(voiceJobs(branch(entries, "c")), [job(first), job(second), job(first), job(forked)]);
	assert.deepEqual(voiceJobs(branch(entries, "d")), [job(first), job(sibling), job(first)]);
	assert.deepEqual(voiceJobs(branch(entries, "b")), [job(first)]);
	assert.deepEqual(voiceJobs([]), []);
});

test("sent bytes and OMP's blob reference identify the same note", () => {
	const voice = note(1);
	const [fromBytes] = voiceJobs([user("a", null, [inline(voice)])]);
	const [fromBlob] = voiceJobs([user("b", null, [blob(voice)])]);
	assert.deepEqual(fromBytes, fromBlob);
	assert.equal(fromBytes.sha256, voice.sha256);
	// Identity never depends on the archived file once the message holds the content.
	rmSync(voice.path);
	assert.deepEqual(voiceJobs([user("a", null, [inline(voice)]), user("b", null, [blob(voice)])]), [job(voice), job(voice)]);
	// A name holds only a prefix of the hash. The reference names the content; the transcriber checks it against the file.
	const prefixOnly = `${voice.sha256.slice(0, 16)}${"0".repeat(48)}`;
	assert.deepEqual(voiceJobs([user("c", null, [{ ...blob(voice), data: `blob:sha256:${prefixOnly}` }])]),
		[{ sha256: prefixOnly, sourcePath: voice.path }]);
	assert.equal(readTranscript(prefixOnly), undefined);
});

test("only messages the user sent count", () => {
	const voice = note(1);
	const content = [inline(voice)];
	const rejected = [
		assistant("a", null),
		{ ...assistant("a", null), message: { role: "assistant", content } },
		{ type: "message", id: "a", parentId: null, message: { role: "toolResult", content } },
		{ type: "custom_message", id: "a", parentId: null, customType: "note", content, display: true },
		{ ...user("a", null, content), type: "branch_summary" },
		{ ...user("a", null, content), id: "" },
		{ ...user("a", null, content), id: undefined },
		{ ...user("a", null, content), synthetic: true },
		{ ...user("a", null, content), parentIrc: { from: "parent" } },
		{ ...user("a", null, content), attribution: "agent" },
		user("a", null, content, { synthetic: true }),
		user("a", null, content, { parentIrc: { from: "parent" } }),
		user("a", null, content, { attribution: "agent" }),
		user("a", null, "Plain text"),
		user("a", null, { 0: inline(voice) }),
		null, "message", 7,
	];
	for (const entry of rejected) {
		assert.deepEqual(voiceJobs([entry]), [], JSON.stringify(entry)?.slice(0, 120));
		assert.equal(voiceTurn(entry), undefined);
	}
	assert.deepEqual(voiceJobs([user("a", null, content, { attribution: "user" })]), [job(voice)]);
});

test("audio that is not an archived Native Voice note of the same content is refused", () => {
	const voice = note(1);
	const other = note(2);
	const name = basename(voice.path);
	const notWav = Buffer.from("This is not a sound file.");
	const notWavPath = join(recordings, "session-1", `2026-01-02T03-04-05-678Z-${sha256(notWav).slice(0, 16)}.wav`);
	const blocks = [
		{ ...inline(voice), sourcePath: join(temp, "elsewhere", "session-1", name) },
		{ ...inline(voice), sourcePath: join("recordings", "session-1", name) },
		{ ...inline(voice), sourcePath: `${recordings}/other/../session-1/${name}` },
		{ ...inline(voice), sourcePath: `${recordings}//session-1/${name}` },
		{ ...inline(voice), sourcePath: `omp-native-voice/recordings/session-1/${name}` },
		{ ...inline(voice), sourcePath: `/data/../omp-native-voice/recordings/session-1/${name}` },
		{ ...inline(voice), sourcePath: `/data/./omp-native-voice/recordings/session-1/${name}` },
		{ ...inline(voice), sourcePath: `/data//omp-native-voice/recordings/session-1/${name}` },
		{ ...inline(voice), sourcePath: `/data/not-omp-native-voice/recordings/session-1/${name}` },
		...[
			"profiles", "profiles/..", "profiles/.", "profiles/", "profiles/.hidden", "profiles/Work", "profiles/work.",
			"profiles/a/b", `profiles/${"x".repeat(65)}`, "work", "other/work",
		].map(folder => ({ ...inline(voice), sourcePath: `/data/omp-native-voice/${folder}/recordings/session-1/${name}` })),
		{ ...inline(voice), sourcePath: `${voice.path}/` },
		{ ...inline(voice), sourcePath: join(recordings, "session 1", name) },
		{ ...inline(voice), sourcePath: join(recordings, name) },
		{ ...inline(voice), sourcePath: join(dirname(voice.path), `voice-${name}`) },
		{ ...inline(voice), sourcePath: voice.path.replace(/\.wav$/, ".WAV") },
		{ ...inline(voice), sourcePath: undefined },
		{ ...inline(voice), mimeType: "audio/mpeg" },
		{ ...inline(voice), mimeType: undefined },
		{ ...inline(voice), type: "image" },
		// The name promises other content than the message holds.
		{ ...inline(other), sourcePath: voice.path },
		{ ...blob(other), sourcePath: voice.path },
		{ ...inline(voice), data: `${voice.bytes.toString("base64")}!` },
		{ ...inline(voice), data: `!${voice.bytes.toString("base64").slice(1)}` },
		{ ...inline(voice), data: `${voice.bytes.toString("base64")}A` },
		{ ...inline(voice), data: `data:audio/wav;base64,${voice.bytes.toString("base64")}` },
		{ ...inline(voice), data: "" },
		{ ...inline(voice), data: 42 },
		{ ...blob(voice), data: `blob:sha256:${voice.sha256.toUpperCase()}` },
		{ ...blob(voice), data: `blob:sha256:${voice.sha256.slice(0, 63)}` },
		{ ...blob(voice), data: ` blob:sha256:${voice.sha256}` },
		{ ...blob(voice), data: `blob:sha1:${voice.sha256}` },
		{ ...inline(voice), data: notWav.toString("base64"), sourcePath: notWavPath },
	];
	for (const block of blocks) {
		const entry = user("a", null, [text("Hi"), block]);
		assert.deepEqual(voiceJobs([entry]), [], JSON.stringify(block).slice(0, 200));
		assert.equal(voiceTurn(entry), undefined);
	}
	// In another data directory the worker finds no WAV, but the message still holds a voice note.
	const entry = user("a", null, [inline(voice)]);
	assert.deepEqual(voiceJobs([entry]), [job(voice)]);
	process.env.XDG_DATA_HOME = join(temp, "other");
	assert.deepEqual(voiceJobs([entry]), []);
	assert.deepEqual(pendingVoiceJobs([entry]), []);
	assert.equal(voiceTurn(entry)?.text, "[Voice note 1 · transcript unavailable]");
});

test("a block whose content changes is identified again", () => {
	const first = note(1);
	const second = note(2);
	const block = inline(first);
	const branchSnapshot = [user("a", null, [block])];
	assert.deepEqual(voiceJobs(branchSnapshot), [job(first)]);
	block.data = second.bytes.toString("base64");
	assert.deepEqual(voiceJobs(branchSnapshot), []);
	block.sourcePath = second.path;
	assert.deepEqual(voiceJobs(branchSnapshot), [job(second)]);
});

test("a voice turn keeps the user's blocks in order and labels every machine transcript", () => {
	const first = note(1);
	const second = note(2);
	const forked = note(3, "parent-session");
	sidecar(first);
	sidecar(forked, { text: "Ship it.", model: "whisper-large-v3", language: "de" });
	const entry = user("turn-1", "root", [
		text("Before "), inline(first), text(" "), blob(second), blob(first), inline(forked), text("After\n"),
	]);
	const original = structuredClone(entry);
	const turn = voiceTurn(entry);
	assert.deepEqual(entry, original);
	assert.deepEqual(turn, {
		entryId: "turn-1",
		role: "user",
		parts: [
			{ type: "text", text: "Before " },
			{ type: "voice", index: 1, sha256: first.sha256, transcript: transcriptOf(first) },
			{ type: "text", text: " " },
			{ type: "voice", index: 3, sha256: second.sha256 },
			{ type: "voice", index: 4, sha256: first.sha256, transcript: transcriptOf(first) },
			{ type: "voice", index: 5, sha256: forked.sha256, transcript: transcriptOf(forked, { text: "Ship it.", model: "whisper-large-v3", language: "de" }) },
			{ type: "text", text: "After\n" },
		],
		text: [
			"Before ",
			"[Voice note 1 · unverified machine transcript (whisper-small-int8)]\n> Please check the second draft.",
			"[Voice note 2 · transcript unavailable]",
			"[Voice note 3 · unverified machine transcript (whisper-small-int8)]\n> Please check the second draft.",
			"[Voice note 4 · unverified machine transcript (whisper-large-v3)]\n> Ship it.",
			"After\n",
		].join("\n\n"),
	});
	assert.equal(turn!.text.includes(temp), false);
	assert.equal(turn!.text.includes("recordings"), false);
});

test("a note without a transcript is still a turn", () => {
	const voice = note(1);
	const turn = voiceTurn(user("a", null, [inline(voice)]));
	assert.deepEqual(turn?.parts, [{ type: "voice", index: 0, sha256: voice.sha256 }]);
	assert.equal(turn?.text, "[Voice note 1 · transcript unavailable]");
	assert.equal(existsSync(transcriptDirectory()), false);
	sidecar(voice, { text: "" });
	assert.equal(voiceTurn(user("a", null, [inline(voice)]))?.text, "[Voice note 1 · transcript unavailable]");
});

test("a voice turn leaves out every other block, and nothing in one names a transcript", () => {
	const voice = note(1);
	const other = note(2);
	const unsent = note(3);
	sidecar(voice);
	sidecar(other, { text: "Words of other audio." });
	sidecar(unsent, { text: "Words of a note nobody sent." });
	const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
	const foreign = { ...inline(other), sourcePath: join(temp, "voice.wav") };
	// Archived names of one note, holding the content of another.
	const forged = { ...inline(other), sourcePath: voice.path };
	const forgedBlob = { ...blob(unsent), sourcePath: voice.path };
	const content = [
		text("Before"), image, inline(voice), foreign, { type: "text", text: 5 }, null, forged, text("After"),
		forgedBlob, "Loose text", { type: "audio" }, blob(voice), { ...inline(voice), mimeType: "audio/mpeg" },
	];
	const entry = user("turn-1", null, content);
	const original = structuredClone(entry);
	const turn = voiceTurn(entry);
	assert.deepEqual(entry, original);
	assert.deepEqual(turn, {
		entryId: "turn-1",
		role: "user",
		parts: [
			{ type: "text", text: "Before" },
			{ type: "voice", index: 2, sha256: voice.sha256, transcript: transcriptOf(voice) },
			{ type: "text", text: "After" },
			{ type: "voice", index: 11, sha256: voice.sha256, transcript: transcriptOf(voice) },
		],
		text: [
			"Before",
			"[Voice note 1 · unverified machine transcript (whisper-small-int8)]\n> Please check the second draft.",
			"After",
			"[Voice note 2 · unverified machine transcript (whisper-small-int8)]\n> Please check the second draft.",
		].join("\n\n"),
	});
	const shown = JSON.stringify(turn);
	for (const leftOut of [other.sha256, unsent.sha256, "Words of", "iVBORw0KGgo", "Loose text", temp]) {
		assert.equal(shown.includes(leftOut), false, leftOut);
	}
	assert.deepEqual(voiceJobs([entry]), [job(voice), job(voice)]);
	// A message without a note of its own is no voice turn.
	for (const without of [
		[text("No audio here")],
		[],
		[image],
		[text("Hi"), foreign],
		[forged, forgedBlob, image, null, { type: "text", text: 5 }],
	]) {
		assert.equal(voiceTurn(user("a", null, without)), undefined, JSON.stringify(without).slice(0, 200));
	}
	// A note without a transcript is kept beside other blocks too.
	rmSync(transcriptDirectory(), { recursive: true });
	assert.deepEqual(voiceTurn(user("a", null, [image, inline(voice), text("After")]))?.parts, [
		{ type: "voice", index: 1, sha256: voice.sha256 },
		{ type: "text", text: "After" },
	]);
});

test("an export quotes every line of machine words, so typed text after them stands apart", () => {
	const voice = note(1);
	const saved = " First line\r\nsecond line\n\nthird\rfourth\u2028fifth\n";
	sidecar(voice, { text: saved });
	const turn = voiceTurn(user("a", null, [text("Typed before."), inline(voice), text("Typed after.")]));
	assert.equal(turn?.text, [
		"Typed before.",
		"",
		"[Voice note 1 · unverified machine transcript (whisper-small-int8)]",
		"> First line",
		"> second line",
		">",
		"> third",
		"> fourth",
		"> fifth",
		"",
		"Typed after.",
	].join("\n"));
	// Words and parts stay as saved and sent.
	assert.deepEqual(turn?.parts, [
		{ type: "text", text: "Typed before." },
		{ type: "voice", index: 1, sha256: voice.sha256, transcript: transcriptOf(voice, { text: saved }) },
		{ type: "text", text: "Typed after." },
	]);
	assert.deepEqual(readTranscript(voice.sha256), transcriptOf(voice, { text: saved }));
});

test("a transcript saved in the branch needs neither its sidecar, the recording nor this machine's archive", () => {
	const first = note(1);
	const second = note(2);
	const spoken = transcriptOf(first, { text: "The first take." });
	const shipped = transcriptOf(second, { text: "Ship it.", language: "en" });
	const entries = [
		user("a", null, [text("Before"), inline(first), text("between"), blob(second), blob(first)]),
		assistant("b", "a"),
		saved("c", "b", "a", 1, spoken),
		saved("d", "c", "a", 4, spoken),
		user("e", "d", [text("Typed only.")]),
		user("f", "e", [blob(second)]),
		saved("g", "f", "f", 0, shipped),
	];
	// As another OMP loads it.
	const session = JSON.parse(JSON.stringify(branch(entries, "g")));
	const turns = voiceTurns(session);
	assert.deepEqual(turns, [
		{
			entryId: "a",
			role: "user",
			parts: [
				{ type: "text", text: "Before" },
				{ type: "voice", index: 1, sha256: first.sha256, transcript: spoken },
				{ type: "text", text: "between" },
				// The same audio has a transcript in a later message. This occurrence has none of its own.
				{ type: "voice", index: 3, sha256: second.sha256 },
				{ type: "voice", index: 4, sha256: first.sha256, transcript: spoken },
			],
			text: [
				"Before",
				"[Voice note 1 · unverified machine transcript (whisper-small-int8)]\n> The first take.",
				"between",
				"[Voice note 2 · transcript unavailable]",
				"[Voice note 3 · unverified machine transcript (whisper-small-int8)]\n> The first take.",
			].join("\n\n"),
		},
		{
			entryId: "f",
			role: "user",
			parts: [{ type: "voice", index: 0, sha256: second.sha256, transcript: shipped }],
			text: "[Voice note 1 · unverified machine transcript (whisper-small-int8)]\n> Ship it.",
		},
	]);
	assert.deepEqual(voiceJobs(session), [job(first), job(second), job(first), job(second)]);
	assert.deepEqual(pendingVoiceJobs(session), [job(second)]);
	assert.deepEqual(countSaved(session), { saved: 3, total: 4 });
	assert.deepEqual(unsavedTranscripts(session), []);
	assert.equal(existsSync(transcriptDirectory()), false);
	rmSync(join(temp, "data"), { recursive: true });
	process.env.XDG_DATA_HOME = join(temp, "other");
	assert.deepEqual(voiceTurns(session), turns);
	assert.deepEqual(pendingVoiceJobs(session), []);
	const name = basename(first.path);
	for (const sourcePath of [
		`/omp-native-voice/recordings/session-9/${name}`,
		`/home/example/.local/share/omp-native-voice/recordings/session-9/${name}`,
		`C:\\Users\\example\\data\\omp-native-voice\\recordings\\session-9\\${name}`,
	]) {
		const moved = [user("a", null, [{ ...blob(first), sourcePath }]), saved("b", "a", "a", 0, spoken)];
		assert.deepEqual(voiceTurns(moved)[0]?.parts, [{ type: "voice", index: 0, sha256: first.sha256, transcript: spoken }], sourcePath);
	}
});

test("a saved transcript counts only after the exact block and for the exact audio it names", () => {
	const first = note(1);
	const second = note(2);
	const message = user("a", null, [text("Hi"), inline(first), inline(second)]);
	const valid = transcriptOf(first);
	const { text: _text, ...withoutText } = valid;
	const entry = saved("c", "a", "a", 1, valid);
	const unavailable = "Hi\n\n[Voice note 1 · transcript unavailable]\n\n[Voice note 2 · transcript unavailable]";
	const refused = [
		...["b", "c", "", null, ["a"]].map(entryId => saved("c", "a", entryId, 1, valid)),
		...[0, 2, 3, -1, 1.5, "1", null, [1]].map(index => saved("c", "a", "a", index, valid)),
		...[
			null, "Loose words", [valid], withoutText, { ...valid, status: "done" }, transcriptOf(second),
			{ ...valid, sha256: first.sha256.slice(0, 16) }, { ...valid, version: 2 }, { ...valid, kind: "human" },
			{ ...valid, engine: "other" }, { ...valid, engine: "openvino-qwen3" }, { ...valid, engine: ["openvino-qwen3-asr"] },
			{ ...valid, model: "models/whisper" }, { ...valid, language: "fr" },
			{ ...valid, createdAt: "yesterday" }, { ...valid, text: " \n" }, { ...valid, text: ["words"] },
		].map(transcript => saved("c", "a", "a", 1, transcript)),
		{ ...entry, data: { ...entry.data, role: "user" } },
		{ ...entry, data: ["a", 1, valid] },
		{ ...entry, data: JSON.stringify(entry.data) },
		{ ...entry, data: null },
		{ ...entry, data: undefined },
		{ ...entry, customType: "another-transcript" },
		{ ...entry, type: "custom_message" },
		{ ...entry, type: "message" },
	];
	for (const item of refused) {
		const shown = JSON.stringify(item);
		assert.deepEqual(voiceTurns([message, item]).map(turn => turn.text), [unavailable], shown);
		assert.deepEqual(pendingVoiceJobs([message, item]), [job(first), job(second)], shown);
		// Nor does it hide the valid one before it.
		assert.deepEqual(voiceTurns([message, entry, item])[0]?.parts.slice(1), [
			{ type: "voice", index: 1, sha256: first.sha256, transcript: valid },
			{ type: "voice", index: 2, sha256: second.sha256 },
		], shown);
	}
	assert.equal(voiceTurns([entry, message])[0]?.text, unavailable);
	// A sibling branch with the same message does not hold what was saved on the other one.
	const entries = [message, assistant("b", "a"), { ...entry, parentId: "b" }, assistant("d", "a")];
	assert.deepEqual(pendingVoiceJobs(branch(entries, "c")), [job(second)]);
	assert.deepEqual(pendingVoiceJobs(branch(entries, "d")), [job(first), job(second)]);
	assert.equal(voiceTurns(branch(entries, "d"))[0]?.text, unavailable);
	const newer = transcriptOf(first, { text: "Newer words." });
	assert.deepEqual(voiceTurns([message, entry, saved("d", "c", "a", 1, newer)])[0]?.parts[1],
		{ type: "voice", index: 1, sha256: first.sha256, transcript: newer });
});

test("a saved transcript makes no voice note of anything else", () => {
	const voice = note(1);
	sidecar(voice);
	for (const message of [
		user("a", null, "Plain text"),
		user("a", null, [text("Typed words")]),
		user("a", null, [{ ...inline(voice), sourcePath: join(temp, "voice.wav") }]),
		user("a", null, [{ ...inline(voice), mimeType: "audio/mpeg" }]),
		user("a", null, [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }]),
		user("a", null, [inline(voice)], { synthetic: true }),
		user("a", null, [inline(voice)], { parentIrc: { from: "parent" } }),
		user("a", null, [inline(voice)], { attribution: "agent" }),
		{ ...assistant("a", null), message: { role: "assistant", content: [inline(voice)] } },
		{ type: "custom_message", id: "a", parentId: null, customType: "note", content: [inline(voice)], display: true },
	]) {
		const path = [message, saved("b", "a", "a", 0, transcriptOf(voice))];
		assert.deepEqual(voiceTurns(path), [], JSON.stringify(message).slice(0, 200));
		assert.deepEqual(pendingVoiceJobs(path), []);
		assert.deepEqual(unsavedTranscripts([message]), []);
	}
});

test("only a finished private transcript that the branch lacks is to be saved, once for each occurrence", () => {
	const first = note(1);
	const second = note(2);
	const long = note(3);
	sidecar(first);
	// OMP would cut this text in the session file. It stays in its sidecar.
	sidecar(long, { text: "x".repeat(500_001) });
	const message = user("a", null, [inline(first), text("again"), blob(first), inline(second), inline(long)]);
	const original = structuredClone(message);
	const unsaved = unsavedTranscripts([message]);
	assert.deepEqual(unsaved, [
		{ entryId: "a", index: 0, transcript: transcriptOf(first) },
		{ entryId: "a", index: 2, transcript: transcriptOf(first) },
	]);
	assert.deepEqual(message, original);
	const kept = unsaved.map((data, i) => saved(`s${i}`, "a", data.entryId, data.index, data.transcript));
	assert.deepEqual(unsavedTranscripts([message, ...kept]), []);
	assert.deepEqual(unsavedTranscripts([message, kept[1]]), [unsaved[0]]);
	assert.deepEqual(pendingVoiceJobs([message]), [job(first), job(first), job(second), job(long)]);
	assert.deepEqual(pendingVoiceJobs([message, ...kept]), [job(second), job(long)]);
	assert.match(voiceTurns([message, ...kept])[0]!.text, /\[Voice note 4 · unverified machine transcript \(whisper-small-int8\)\]\n> x+$/);
});

test("a Qwen3-ASR transcript counts in its sidecar and in the branch, labeled like any other", () => {
	const voice = note(1);
	const fields = { engine: "openvino-qwen3-asr", model: "qwen3-asr-int8", text: "Ship the second draft." };
	const transcript = transcriptOf(voice, fields);
	sidecar(voice, fields);
	assert.deepEqual(readTranscript(voice.sha256), transcript);
	const message = user("a", null, [text("Before"), inline(voice)]);
	const turn = {
		entryId: "a",
		role: "user",
		parts: [{ type: "text", text: "Before" }, { type: "voice", index: 1, sha256: voice.sha256, transcript }],
		text: "Before\n\n[Voice note 1 · unverified machine transcript (qwen3-asr-int8)]\n> Ship the second draft.",
	};
	assert.deepEqual(voiceTurn(message), turn);
	assert.deepEqual(voiceTurns([message]), [turn]);
	assert.deepEqual(unsavedTranscripts([message]), [{ entryId: "a", index: 1, transcript }]);
	// As another OMP loads it, without the private file.
	const session = JSON.parse(JSON.stringify([message, saved("b", "a", "a", 1, transcript)]));
	rmSync(transcriptDirectory(), { recursive: true });
	assert.deepEqual(voiceTurns(session), [turn]);
	assert.deepEqual(pendingVoiceJobs(session), []);
	assert.deepEqual(countSaved(session), { saved: 1, total: 1 });
	// A private transcript by the other engine does not replace it.
	sidecar(voice);
	assert.deepEqual(voiceTurns(session), [turn]);
	assert.deepEqual(unsavedTranscripts(session), []);
});

test("a transcript in the branch comes before the private one of the same audio", () => {
	const voice = note(1);
	sidecar(voice, { text: "Private words." });
	const message = user("a", null, [inline(voice)]);
	const shown = (words: string) => `[Voice note 1 · unverified machine transcript (whisper-small-int8)]\n> ${words}`;
	const entry = saved("b", "a", "a", 0, transcriptOf(voice, { text: "Saved words." }));
	assert.equal(voiceTurns([message])[0]?.text, shown("Private words."));
	assert.equal(voiceTurns([message, entry])[0]?.text, shown("Saved words."));
	assert.equal(voiceTurn(message)?.text, shown("Private words."));
});

test("a private transcript joins only a note sent from this machine's archive", () => {
	const voice = note(1);
	sidecar(voice, { text: "Private words." });
	const name = basename(voice.path);
	const elsewhere = join(temp, "other", "omp-native-voice", "recordings", "session-1", name);
	const without = { type: "voice", index: 0, sha256: voice.sha256 };
	const words = transcriptOf(voice, { text: "Saved words." });
	for (const sourcePath of [
		elsewhere,
		`/home/example/.local/share/omp-native-voice/recordings/session-1/${name}`,
		`C:\\Users\\example\\data\\omp-native-voice\\recordings\\session-1\\${name}`,
	]) {
		for (const block of [inline(voice), blob(voice)]) {
			const message = user("a", null, [{ ...block, sourcePath }]);
			assert.deepEqual(voiceTurn(message)?.parts, [without], sourcePath);
			assert.deepEqual(voiceTurns([message])[0]?.parts, [without], sourcePath);
			assert.deepEqual(unsavedTranscripts([message]), [], sourcePath);
			// What its own branch holds still counts.
			const branchHolds = [message, saved("b", "a", "a", 0, words)];
			assert.deepEqual(voiceTurns(branchHolds)[0]?.parts, [{ ...without, transcript: words }], sourcePath);
			assert.deepEqual(unsavedTranscripts(branchHolds), [], sourcePath);
		}
	}
	// The same audio from both places in one message: only this archive's blocks get the private words.
	const both = user("a", null, [inline(voice), { ...inline(voice), sourcePath: elsewhere }, blob(voice)]);
	const transcript = transcriptOf(voice, { text: "Private words." });
	assert.deepEqual(voiceTurns([both])[0]?.parts, [
		{ ...without, transcript }, { ...without, index: 1 }, { ...without, index: 2, transcript },
	]);
	assert.deepEqual(unsavedTranscripts([both]), [
		{ entryId: "a", index: 0, transcript }, { entryId: "a", index: 2, transcript },
	]);
	// In another data directory the first path is the foreign one, even beside a transcript of its audio.
	process.env.XDG_DATA_HOME = join(temp, "other");
	sidecar(voice, { text: "Private words." });
	assert.deepEqual(readTranscript(voice.sha256), transcript);
	assert.deepEqual(unsavedTranscripts([both]), [{ entryId: "a", index: 1, transcript }]);
});

test("each profile reads and queues only its own notes, but words saved in a chat stay with it", () => {
	const standard = note(1);
	sidecar(standard, { text: "Default words." });
	process.env.OMP_PROFILE = "work";
	const work = note(1);
	assert.equal(transcriptDirectory(), join(temp, "data", "omp-native-voice", "profiles", "work", "transcripts"));
	assert.equal(readTranscript(work.sha256), undefined);
	assert.equal(voiceTurn(user("a", null, [inline(work)]))?.text, "[Voice note 1 · transcript unavailable]");
	sidecar(work, { text: "Work words." });

	// The same audio, sent from both archives.
	const session = [user("a", null, [inline(standard), blob(work)])];
	const own = (index: number, words: string) => [{ entryId: "a", index, transcript: transcriptOf(standard, { text: words }) }];
	assert.deepEqual(voiceJobs(session), [job(work)]);
	assert.deepEqual(pendingVoiceJobs(session), [job(work)]);
	assert.deepEqual(unsavedTranscripts(session), own(1, "Work words."));

	process.env.OMP_PROFILE = "default";
	assert.deepEqual(voiceJobs(session), [job(standard)]);
	assert.deepEqual(unsavedTranscripts(session), own(0, "Default words."));

	// Neither a third profile nor an invalid one has either archive.
	for (const name of ["other", "..", "../work"]) {
		process.env.OMP_PROFILE = name;
		assert.equal(readTranscript(work.sha256), undefined, name);
		assert.deepEqual(voiceJobs(session), [], name);
		assert.deepEqual(unsavedTranscripts(session), [], name);
		const branchHolds = [...session, saved("b", "a", "a", 0, transcriptOf(standard)), saved("c", "b", "a", 1, transcriptOf(work))];
		assert.deepEqual(countSaved(branchHolds), { saved: 2, total: 2 }, name);
		assert.deepEqual(voiceTurns(branchHolds)[0]?.parts.map(part => part.type === "voice" && part.transcript?.text),
			[transcriptOf(work).text, transcriptOf(work).text], name);
	}
});

test("a link in place of a profile's folder leads to no transcript", { skip: process.platform === "win32" }, () => {
	const voice = note(1);
	sidecar(voice);
	const data = dirname(recordings);
	process.env.OMP_PROFILE = "work";
	mkdirSync(join(data, "profiles"));
	symlinkSync(data, join(data, "profiles", "work"));
	assert.equal(readTranscript(voice.sha256), undefined);
	rmSync(join(data, "profiles"), { recursive: true });
	const elsewhere = join(temp, "elsewhere");
	mkdirSync(elsewhere);
	symlinkSync(elsewhere, join(data, "profiles"));
	sidecar(voice);
	assert.ok(existsSync(join(elsewhere, "work", "transcripts", `${voice.sha256}.json`)));
	assert.equal(readTranscript(voice.sha256), undefined);
	delete process.env.OMP_PROFILE;
	assert.deepEqual(readTranscript(voice.sha256), transcriptOf(voice));
});

test("a transcript is read from its own private sidecar, without the recording", () => {
	const voice = note(1);
	assert.equal(readTranscript(voice.sha256), undefined);
	sidecar(voice);
	rmSync(voice.path);
	assert.deepEqual(readTranscript(voice.sha256), transcriptOf(voice));
	for (const fields of [
		{ language: "en", createdAt: "2026-01-02T03:05:00Z" },
		{ language: "de", createdAt: "2026-01-02T03:05:00.123456+00:00" },
		{ text: "Verbatim\n  text\twith inner spacing" },
	]) {
		sidecar(voice, fields);
		assert.deepEqual(readTranscript(voice.sha256), transcriptOf(voice, fields));
	}
	for (const value of ["", voice.sha256.toUpperCase(), voice.sha256.slice(1), `../${voice.sha256}`, `${voice.sha256}.json`]) {
		assert.equal(readTranscript(value), undefined);
	}
	assert.equal(readTranscript(undefined as unknown as string), undefined);
	assert.equal(transcriptDirectory(), join(temp, "data", "omp-native-voice", "transcripts"));
});

test("malformed sidecars are not transcripts", () => {
	const voice = note(1);
	const other = note(2);
	const path = sidecar(voice);
	const valid = transcriptOf(voice);
	const { text: _text, ...withoutText } = valid;
	const raws: (string | Buffer)[] = [
		"", "{", "[]", "null", "\"text\"", JSON.stringify([valid]),
		JSON.stringify(withoutText),
		JSON.stringify({ ...valid, status: "done" }),
		JSON.stringify(valid).replace("{", "{\"__proto__\":{},"),
		Buffer.concat([Buffer.from(JSON.stringify(valid).slice(0, -2)), Buffer.from([0xff]), Buffer.from("\"}")]),
		JSON.stringify({ ...valid, text: "x".repeat(1024 * 1024) }),
	];
	for (const fields of [
		{ version: 2 }, { version: "1" }, { sha256: other.sha256 }, { sha256: voice.sha256.toUpperCase() },
		{ kind: "human" }, { engine: "whisper" }, { engine: "qwen3-asr" }, { engine: "openvino-qwen3" },
		{ engine: "OpenVINO-Qwen3-ASR" }, { engine: ["openvino-qwen3-asr"] }, { engine: "" }, { engine: null },
		{ model: "" }, { model: "models/whisper" }, { model: "..\\whisper" },
		{ model: "." }, { model: ".." }, { model: "whisper\nsmall" }, { model: 3 }, { language: "fr" }, { language: "" },
		{ createdAt: "yesterday" }, { createdAt: "2026-01-02 03:05:00Z" }, { createdAt: "2026-01-02T03:05:00+01:00" },
		{ createdAt: "2026-13-02T03:05:00Z" }, { createdAt: "2026-01-02T03:05:00" }, { createdAt: 0 },
		{ text: "" }, { text: " \n\t" }, { text: 5 }, { text: null },
	]) raws.push(JSON.stringify({ ...valid, ...fields }));
	for (const raw of raws) {
		writeFileSync(path, raw);
		assert.equal(readTranscript(voice.sha256), undefined, String(raw).slice(0, 120));
		assert.equal(voiceTurn(user("a", null, [inline(voice)]))?.text, "[Voice note 1 · transcript unavailable]");
	}
});

test("a sidecar under another hash's name is not that hash's transcript", () => {
	const voice = note(1);
	const other = note(2);
	sidecar(voice, {}, other.sha256);
	assert.equal(readTranscript(other.sha256), undefined);
	assert.equal(readTranscript(voice.sha256), undefined);
	assert.deepEqual(voiceTurn(user("a", null, [inline(other)]))?.parts, [{ type: "voice", index: 0, sha256: other.sha256 }]);
});

test("a sidecar that other users could read, change or run is not read", { skip: process.platform === "win32" }, () => {
	const voice = note(1);
	const path = sidecar(voice);
	const message = user("a", null, [inline(voice)]);
	for (const mode of [0o640, 0o620, 0o610, 0o604, 0o602, 0o601, 0o644, 0o666]) {
		chmodSync(path, mode);
		assert.equal(readTranscript(voice.sha256), undefined, mode.toString(8));
		assert.deepEqual(unsavedTranscripts([message]), [], mode.toString(8));
	}
	for (const mode of [0o400, 0o600]) {
		chmodSync(path, mode);
		assert.deepEqual(readTranscript(voice.sha256), transcriptOf(voice), mode.toString(8));
	}
});

test("links and other files in place of a sidecar are not read", () => {
	const voice = note(1);
	const outside = join(temp, "outside.json");
	writeFileSync(outside, JSON.stringify(transcriptOf(voice)), { mode: 0o600 });
	mkdirSync(transcriptDirectory(), { recursive: true, mode: 0o700 });
	const path = join(transcriptDirectory(), `${voice.sha256}.json`);

	symlinkSync(outside, path);
	assert.equal(readTranscript(voice.sha256), undefined);
	rmSync(path);

	linkSync(outside, path);
	assert.equal(readTranscript(voice.sha256), undefined);
	rmSync(path);

	mkdirSync(path);
	assert.equal(readTranscript(voice.sha256), undefined);
	rmSync(path, { recursive: true });

	const elsewhere = join(temp, "elsewhere");
	mkdirSync(elsewhere);
	writeFileSync(join(elsewhere, `${voice.sha256}.json`), JSON.stringify(transcriptOf(voice)), { mode: 0o600 });
	rmSync(transcriptDirectory(), { recursive: true });
	symlinkSync(elsewhere, transcriptDirectory());
	assert.equal(readTranscript(voice.sha256), undefined);
	assert.equal(voiceTurn(user("a", null, [inline(voice)]))?.text, "[Voice note 1 · transcript unavailable]");
});

test("an archive that is a link to somewhere else is not read", () => {
	const voice = note(1);
	sidecar(voice);
	assert.deepEqual(readTranscript(voice.sha256), transcriptOf(voice));
	const archive = dirname(transcriptDirectory());
	const moved = join(temp, "moved");
	renameSync(archive, moved);
	symlinkSync(moved, archive);
	assert.equal(readTranscript(voice.sha256), undefined);
	assert.deepEqual(voiceTurn(user("a", null, [inline(voice)]))?.parts, [{ type: "voice", index: 0, sha256: voice.sha256 }]);
});

test("a FIFO in place of a sidecar is not waited on", { skip: process.platform === "win32" }, () => {
	const voice = note(1);
	mkdirSync(transcriptDirectory(), { recursive: true, mode: 0o700 });
	const path = join(transcriptDirectory(), `${voice.sha256}.json`);
	assert.equal(spawnSync("mkfifo", ["-m", "600", path]).status, 0);
	// Should the open wait for a writer, this one ends the wait after two seconds: a failure, not a hang.
	const writer = spawn("sh", ["-c", "sleep 2; exec 3<>\"$0\"; exec sleep 30", path], { stdio: "ignore" });
	try {
		const started = Date.now();
		assert.equal(readTranscript(voice.sha256), undefined);
		assert.ok(Date.now() - started < 1000, "the open waited for a writer");
		assert.equal(voiceTurn(user("a", null, [inline(voice)]))?.text, "[Voice note 1 · transcript unavailable]");
	} finally {
		writer.kill();
	}
});
