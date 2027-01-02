import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { archivedClipId, archivePath, privateDirectories } from "./archive.ts";

/** A machine transcript of the WAV with this SHA-256. Unverified: nobody has checked it against the audio. */
export interface Transcript {
	version: 1;
	sha256: string;
	kind: "machine";
	engine: "openvino-whisper" | "openvino-qwen3-asr";
	/** Name of the model folder, without its path. */
	model: string;
	/** The requested language, not a detected one. */
	language: "auto" | "en" | "de";
	/** UTC, ISO 8601. */
	createdAt: string;
	text: string;
}

/** A Native Voice note in a sent user message. The full hash comes from the sent bytes or OMP's blob reference. */
export type VoiceJob = { sha256: string; sourcePath: string };

/** Blocks of one message in order. `index` is the voice block's position in the message content. */
export type VoicePart =
	| { type: "text"; text: string }
	| { type: "voice"; index: number; sha256: string; transcript?: Transcript };

/**
 * One sent user message with Native Voice notes. `text` labels every machine transcript, or its absence,
 * and quotes each line of machine words with `> `, so that typed text after them stands apart.
 */
export type VoiceTurn = { entryId: string; role: "user"; text: string; parts: VoicePart[] };

/** The `customType` of a transcript saved in the session. OMP keeps such an entry on its branch and out of the model's context. */
export const TRANSCRIPT_ENTRY = "native-voice-transcript";

/**
 * The data of such an entry: `entryId` names the user message and `index` the voice block in its content.
 * It counts only after that message on the same branch, and only for the exact audio of that block.
 */
export type TranscriptEntry = { entryId: string; index: number; transcript: Transcript };

/** A voice block of a sent message, with the transcript that its branch holds for it. */
type Note = VoiceJob & { index: number; embedded?: Transcript };
/** A sent user message with at least one note: its typed text and its notes, in order. */
type SentMessage = { entryId: string; blocks: (string | Note)[] };

const SHA256 = /^[0-9a-f]{64}$/;
const BLOB = /^blob:sha256:([0-9a-f]{64})$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Larger than any recording or likely upload; bounds the work for one block. */
const MAX_BASE64 = Math.ceil(64 * 1024 * 1024 / 3) * 4;
const MAX_SIDECAR_BYTES = 1024 * 1024;
/** OMP cuts longer strings when it saves a session, and adds its own words to them. */
const MAX_ENTRY_TEXT = 500_000;
const FIELDS = ["createdAt", "engine", "kind", "language", "model", "sha256", "text", "version"].join();
const MODEL = /^[^/\\\x00-\x1f\x7f]{1,255}$/;
const CREATED_AT = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|\+00:00)$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });
/** Every line break a reader of the export might honour. */
const LINE_BREAK = /\r\n|[\n\v\f\r\x85\u2028\u2029]/;
/**
 * A clip in any archive: `<data>/omp-native-voice/recordings/<session id>/<clip>`, absolute, without `.`, `..` or
 * empty parts. A named OMP profile has `profiles/<name>/` before `recordings/`. A sent block keeps the path of the
 * machine, data directory and profile it was recorded on.
 */
const CLIP_PATH = /^(?:[A-Za-z]:|\\)?[\\/](?:(?!\.{1,2}[\\/])[^\\/]+[\\/])*omp-native-voice[\\/](?:profiles[\\/][a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?[\\/])?recordings[\\/][\w-]{1,128}[\\/]\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-([0-9a-f]{16})\.wav$/;

/** Inline audio is hashed once per block object, as long as its data stays the same string. */
const hashes = new WeakMap<object, { data: string; sha256?: string }>();

/** Private transcripts of all sessions of this profile, one `<sha256>.json` per WAV content. Not created here. */
export function transcriptDirectory(): string {
	return join(archivePath(), "transcripts");
}

/**
 * Every note sent by the user in this branch whose path is in this profile's archive, in order, repeats included.
 * Reads no files.
 */
export function voiceJobs(branch: readonly unknown[]): VoiceJob[] {
	return jobs(branch, () => true);
}

/** The voice jobs without a valid transcript in the branch itself. Some can still have a private one. Reads no files. */
export function pendingVoiceJobs(branch: readonly unknown[]): VoiceJob[] {
	return jobs(branch, note => !note.embedded);
}

/** How many notes this branch holds, repeats included, and how many of them have their transcript in it. Reads no files. */
export function countSaved(branch: readonly unknown[]): { saved: number; total: number } {
	const sent = sentMessages(branch).flatMap(message => notes(message.blocks));
	return { saved: sent.filter(note => note.embedded).length, total: sent.length };
}

/** What to add to this branch: one entry for each note that has a private transcript but none in the branch yet. */
export function unsavedTranscripts(branch: readonly unknown[]): TranscriptEntry[] {
	const read = sidecars();
	return sentMessages(branch).flatMap(({ entryId, blocks }) => notes(blocks).flatMap(note => {
		const transcript = note.embedded ? undefined : read(note);
		return transcript && transcript.text.length <= MAX_ENTRY_TEXT ? [{ entryId, index: note.index, transcript }] : [];
	}));
}

/**
 * Every voice turn of this branch, in order. A note's transcript comes from the branch itself, so it needs neither
 * this machine's archive nor the recording. Without one there, a note from this archive can have a private one.
 */
export function voiceTurns(branch: readonly unknown[]): VoiceTurn[] {
	const read = sidecars();
	return sentMessages(branch).map(message => turnOf(message, read));
}

/**
 * The user's text and Native Voice notes in their original order, with the private transcripts of this archive's notes.
 * Other blocks, such as images, other audio or malformed blocks, are left out: nothing in them is shown or
 * names a transcript. Undefined for every other entry, including a user message without a Native Voice note.
 * One entry cannot show the transcripts saved in its branch: `voiceTurns` reads those.
 */
export function voiceTurn(entry: unknown): VoiceTurn | undefined {
	const message = sentMessage(entry);
	return message && turnOf(message, sidecars());
}

/** The saved transcript of this content hash, or undefined if there is none or it is not trustworthy. Never throws. */
export function readTranscript(sha256: string): Transcript | undefined {
	if (typeof sha256 !== "string" || !SHA256.test(sha256)) return;
	try {
		// Only this user's own private files. Windows has no getuid, reports owner 0 and makes up the mode.
		const uid = process.getuid?.() ?? 0;
		const directory = transcriptDirectory();
		// Neither the archive nor its transcripts may be a link to files written for something else.
		for (const path of privateDirectories(directory)) {
			const folder = lstatSync(path);
			if (!folder.isDirectory() || folder.uid !== uid) return;
		}
		// A link could point to a file that was never written for this hash. A FIFO must not block the open.
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		const file = openSync(join(directory, `${sha256}.json`), flags);
		try {
			const stat = fstatSync(file);
			if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.size > MAX_SIDECAR_BYTES) return;
			if (process.getuid && (stat.mode & 0o077)) return;
			const bytes = Buffer.alloc(stat.size + 1);
			const length = readSync(file, bytes, 0, bytes.length, 0);
			if (length !== stat.size) return;
			return parseTranscript(JSON.parse(utf8.decode(bytes.subarray(0, length))), sha256);
		} finally {
			closeSync(file);
		}
	} catch {
		return;
	}
}

function parseTranscript(value: unknown, sha256: string): Transcript | undefined {
	if (!isRecord(value) || Object.keys(value).sort().join() !== FIELDS) return;
	const { version, kind, engine, model, language, createdAt, text } = value;
	if (version !== 1 || value.sha256 !== sha256 || kind !== "machine") return;
	if (engine !== "openvino-whisper" && engine !== "openvino-qwen3-asr") return;
	if (typeof model !== "string" || !MODEL.test(model) || model === "." || model === "..") return;
	if (language !== "auto" && language !== "en" && language !== "de") return;
	if (typeof createdAt !== "string" || !CREATED_AT.test(createdAt) || typeof text !== "string" || !text.trim()) return;
	return { version, sha256, kind, engine, model, language, createdAt, text };
}

/** The branch's messages with notes, each note with its embedded transcript. The latest valid one counts. */
function sentMessages(branch: readonly unknown[]): SentMessage[] {
	const messages: SentMessage[] = [];
	const sent = new Map<string, Note>();
	for (const entry of branch) {
		const message = sentMessage(entry);
		if (message) {
			messages.push(message);
			for (const note of notes(message.blocks)) sent.set(`${note.index}:${message.entryId}`, note);
			continue;
		}
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== TRANSCRIPT_ENTRY) continue;
		const { data } = entry;
		if (!isRecord(data) || Object.keys(data).length !== 3) continue;
		const { entryId, index, transcript } = data;
		if (typeof entryId !== "string" || !Number.isSafeInteger(index)) continue;
		// Only a note sent before, at this very position and with this very audio, takes the words.
		const note = sent.get(`${index}:${entryId}`);
		if (note) note.embedded = parseTranscript(transcript, note.sha256) ?? note.embedded;
	}
	return messages;
}

function sentMessage(entry: unknown): SentMessage | undefined {
	const message = userMessage(entry);
	if (!message) return;
	const blocks = message.content.flatMap((block, index): (string | Note)[] => {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") return [block.text];
		const voice = nativeVoice(block);
		return voice ? [{ ...voice, index }] : [];
	});
	return notes(blocks).length ? { entryId: message.id, blocks } : undefined;
}

function notes(blocks: SentMessage["blocks"]): Note[] {
	return blocks.filter(block => typeof block !== "string");
}

function jobs(branch: readonly unknown[], wanted: (note: Note) => boolean): VoiceJob[] {
	return sentMessages(branch).flatMap(message => notes(message.blocks))
		// The worker reads WAVs from this profile's archive only.
		.filter(note => archivedClipId(note.sourcePath) && wanted(note))
		.map(({ sha256, sourcePath }) => ({ sha256, sourcePath }));
}

/**
 * Reads private transcripts, each once for a whole pass, however often its audio was sent. Only a note from this
 * profile's archive has one: private words never join another path, not even one that names the same audio.
 */
function sidecars() {
	const known = new Map<string, Transcript | undefined>();
	return ({ sha256, sourcePath }: VoiceJob) => {
		if (!archivedClipId(sourcePath)) return;
		if (!known.has(sha256)) known.set(sha256, readTranscript(sha256));
		return known.get(sha256);
	};
}

function turnOf({ entryId, blocks }: SentMessage, read: (note: VoiceJob) => Transcript | undefined): VoiceTurn {
	const parts = blocks.map((block): VoicePart => {
		if (typeof block === "string") return { type: "text", text: block };
		const { index, sha256 } = block;
		const transcript = block.embedded ?? read(block);
		return transcript ? { type: "voice", index, sha256, transcript } : { type: "voice", index, sha256 };
	});
	return { entryId, role: "user", text: render(parts), parts };
}

/** A message the user sent. Not one that OMP, another agent or a parent's IRC put in the user's place. */
function userMessage(entry: unknown): { id: string; content: unknown[] } | undefined {
	if (!isRecord(entry) || entry.type !== "message" || typeof entry.id !== "string" || !entry.id) return;
	const { message } = entry;
	if (!isRecord(message) || message.role !== "user" || !Array.isArray(message.content)) return;
	for (const source of [entry, message]) {
		if (source.synthetic || source.parentIrc || source.attribution === "agent") return;
	}
	return { id: entry.id, content: message.content };
}

/** A WAV block whose source is an archived clip named for the same content as the sent bytes. */
function nativeVoice(block: unknown): VoiceJob | undefined {
	if (!isRecord(block) || block.type !== "audio" || block.mimeType !== "audio/wav") return;
	const { data, sourcePath } = block;
	if (typeof data !== "string" || typeof sourcePath !== "string") return;
	// Foreign audio is never decoded or hashed.
	const id = CLIP_PATH.exec(sourcePath)?.[1];
	if (!id) return;
	const sha256 = contentHash(block, data);
	return sha256?.startsWith(id) ? { sha256, sourcePath } : undefined;
}

function contentHash(block: object, data: string): string | undefined {
	const blob = BLOB.exec(data);
	if (blob) return blob[1];
	const known = hashes.get(block);
	if (known?.data === data) return known.sha256;
	let sha256: string | undefined;
	if (data.length <= MAX_BASE64 && data.length % 4 === 0 && BASE64.test(data)) {
		const wav = Buffer.from(data, "base64");
		if (wav.toString("latin1", 0, 4) === "RIFF" && wav.toString("latin1", 8, 12) === "WAVE") {
			sha256 = createHash("sha256").update(wav).digest("hex");
		}
	}
	hashes.set(block, { data, sha256 });
	return sha256;
}

function render(parts: readonly VoicePart[]): string {
	let notes = 0;
	return parts.flatMap(part => {
		if (part.type === "text") return part.text.trim() ? [part.text] : [];
		const label = `Voice note ${++notes}`;
		const { transcript } = part;
		if (!transcript) return [`[${label} · transcript unavailable]`];
		const quoted = transcript.text.trim().split(LINE_BREAK).map(line => line ? `> ${line}` : ">");
		return [[`[${label} · unverified machine transcript (${transcript.model})]`, ...quoted].join("\n")];
	}).join("\n\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
