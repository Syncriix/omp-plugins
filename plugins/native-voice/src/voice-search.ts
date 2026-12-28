import { constants, lstatSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { TRANSCRIPT_ENTRY, voiceTurns, type VoiceTurn } from "./transcripts.ts";

/** One sent message in which the user said the words. Its ids and text are untrusted: they come from saved files. */
export interface VoiceHit {
	sessionId: string;
	entryId: string;
	/** ISO 8601 as saved, or "" if there is no valid time. */
	timestamp: string;
	/** One line around the words, from the matching machine transcript alone. */
	excerpt: string;
	/** The whole message, typed and spoken, with the labels of `voiceTurns`. */
	turn: string;
	/** The next text the assistant showed before the user's next message. */
	reply?: string;
}

/**
 * Finds spoken words in the machine transcripts of sent voice notes, in the active branch of each saved chat.
 * The chat with the newest activity comes first, then its newest message. Only reads, and calls no model or tool.
 * `skipped` counts the chats that can hold more matches but could not be read reliably.
 */
export type VoiceSearch = (ctx: ExtensionContext, query: string, options?: {
	allProjects?: boolean; limit?: number; signal?: AbortSignal; sessionId?: string; entryId?: string;
}) => Promise<{ hits: VoiceHit[]; skipped: number }>;

/** What OMP hands to extensions as `pi.pi`. */
export type VoiceSdk = Pick<ExtensionAPI["pi"], "listStatedSessionFiles" | "resolveSessionLeafId" | "visitEntriesFromFileStream">;
/** Untrusted parts of a session file. Only the id of an entry is checked before use. */
type Block = { type?: unknown; text?: unknown; sourcePath?: unknown } | null | undefined;
type Message = { role?: unknown; content?: unknown } | null;
export type Entry = {
	id: string; type?: unknown; parentId?: unknown; activeLeafId?: unknown; timestamp?: unknown;
	cwd?: unknown; customType?: unknown; message?: Message;
};

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;
const MAX_QUERY = 256;
/** Characters of an excerpt on each side of the words. */
const AROUND = 60;
/** Punctuation that a speech engine puts between words. Signs with a meaning of their own, as in C++ or C#, are not here. */
const MARK = "[,.;:!?…\"'“”’»)\\]–—-]";
/** Part of the path in every sent voice note. A chat without it has none. */
const MARKER = "omp-native-voice";
/** Size of the buffer for `mentionsVoice`. */
export const READ_BYTES = 1024 * 1024;
/** About 2 MB of memory. */
const MAX_SILENT = 20_000;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;

/** `getSdk` is called for each search, so an OMP version without these functions loses only the search. */
export function createVoiceSearch(getSdk: () => VoiceSdk): VoiceSearch {
	/** States of files without a voice note, in memory only. Any write to a file gives it a new state. */
	const silent = new Set<string>();

	return async (ctx, query, options = {}) => {
		const { limit = DEFAULT_LIMIT, signal, sessionId, entryId } = options;
		const everywhere = options.allProjects === true;
		const phrase = typeof query === "string" ? fold(query) : "";
		if (!phrase || query.trim().length > MAX_QUERY) throw new Error(`A voice search needs 1 to ${MAX_QUERY} characters.`);
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
			throw new Error(`The limit of a voice search is a whole number from 1 to ${MAX_LIMIT}.`);
		}
		for (const id of [sessionId, entryId]) {
			if (id !== undefined && (typeof id !== "string" || !id)) throw new Error("A voice search cannot use an empty id.");
		}
		if (ctx.agent?.kind === "sub") throw new Error("Voice search needs the main chat.");
		signal?.throwIfAborted();
		const sdk = usable(getSdk);
		const words = patternOf(phrase);
		const manager = ctx.sessionManager;

		let cwd: string;
		let directory: string | undefined;
		let files: { file: string }[];
		try {
			cwd = ctx.cwd;
			// An unsaved chat has no directory. Then all are listed, and the project in each header decides.
			directory = everywhere ? undefined : manager.getSessionDir() || undefined;
			files = await sdk.listStatedSessionFiles(directory ? { sessionDir: directory } : {});
		} catch {
			signal?.throwIfAborted();
			throw new Error("Voice search could not list the saved chats.");
		}
		signal?.throwIfAborted();

		// Files are listed as `<directory>/<file>`, or as `<root>/<project>/<file>` for all projects.
		const rootOf = (file: string) => directory ? dirname(file) : dirname(dirname(file));
		const wanted = (header: Entry) =>
			(everywhere || header.cwd === cwd) && (sessionId === undefined || header.id === sessionId);
		const buffer = Buffer.allocUnsafe(READ_BYTES);

		/** The active branch of a chat in scope, or undefined for any other file and for a chat without voice notes. */
		const read = async (listed: string): Promise<{ id: string; branch: readonly unknown[] } | undefined> => {
			const file = await ownFile(listed, rootOf);
			if (!file) return;
			const current = manager.getSessionFile();
			if (current && basename(current) === basename(file) && await realpath(current) === await realpath(file)) {
				// OMP holds the chat it shows. Its branch can be newer than the file.
				const id = manager.getSessionId();
				return sessionId === undefined || id === sessionId ? { id, branch: manager.getBranch() } : undefined;
			}
			for (let tries = 0; tries < 2; tries++) {
				const state = stateOf(file);
				if (!state || silent.has(state)) return;
				const header = await headerOf(sdk, file);
				if (header && !wanted(header)) return;
				const spoken = await mentionsVoice(file, buffer, signal);
				const entries = spoken && header ? await entriesOf(sdk, file, signal) : undefined;
				const branch = entries && activeBranch(sdk, entries);
				signal?.throwIfAborted();
				// Another OMP wrote to it in between. Read it once more.
				if (stateOf(file) !== state) continue;
				if (!spoken) {
					if (silent.size >= MAX_SILENT) silent.delete(silent.values().next().value!);
					silent.add(state);
					return;
				}
				if (!header || !branch) break;
				return { id: header.id, branch };
			}
			throw new Error("Unreadable chat");
		};

		const hits: VoiceHit[] = [];
		const known = new Set<string>();
		let skipped = 0;
		for (const { file } of files) {
			if (hits.length >= limit) break;
			try {
				const chat = await read(file);
				signal?.throwIfAborted();
				if (!chat) continue;
				const branch = chat.branch as readonly Entry[];
				for (const turn of voiceTurns(branch).reverse()) {
					if (hits.length >= limit) break;
					const excerpt = entryId === undefined || turn.entryId === entryId ? excerptOf(turn, words) : undefined;
					if (excerpt === undefined) continue;
					const position = branch.findIndex(entry => entry.id === turn.entryId);
					const timestamp = timeOf(branch[position]);
					// A link or a copied file can hold the same chat a second time. Another chat keeps its own reply.
					const key = JSON.stringify([chat.id, turn.entryId]);
					if (known.has(key)) continue;
					known.add(key);
					const reply = replyAfter(branch, position);
					hits.push({
						sessionId: chat.id, entryId: turn.entryId, timestamp, excerpt, turn: turn.text, ...(reply ? { reply } : {}),
					});
				}
			} catch {
				signal?.throwIfAborted();
				skipped++;
			}
		}
		signal?.throwIfAborted();
		return { hits, skipped };
	};
}

export function usable(getSdk: () => VoiceSdk): VoiceSdk {
	try {
		const sdk = getSdk();
		const needed = [sdk.listStatedSessionFiles, sdk.resolveSessionLeafId, sdk.visitEntriesFromFileStream];
		if (needed.every(helper => typeof helper === "function")) return sdk;
	} catch {}
	throw new Error("Voice search unavailable in this OMP version.");
}

/** One line for matching and for an excerpt: whitespace and control characters become single spaces. */
function fold(text: string): string {
	return text.normalize().replace(/[\s\p{Cc}]+/gu, " ").trim();
}

/**
 * All of the phrase is literal, but its spaces also match a few marks before a space, or alone between two spaces.
 * Only one way through such a gap can lead to the next word, so there are no combinations to try.
 */
function patternOf(phrase: string): RegExp {
	const startsWithMark = new RegExp(`^${MARK}`, "u");
	const source = phrase.split(" ").map((word, index) => {
		const literal = word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
		if (!index) return literal;
		// A typed mark stands for itself, so the gap before it must not take it.
		return `${MARK}{0,8} ${startsWithMark.test(word) ? "" : `(?:${MARK}{1,8} )?`}${literal}`;
	});
	// With these flags, case folds one character at a time and positions stay those of the text.
	return new RegExp(source.join(""), "iu");
}

function excerptOf(turn: VoiceTurn, words: RegExp): string | undefined {
	for (const part of turn.parts) {
		if (part.type !== "voice" || !part.transcript) continue;
		const spoken = fold(part.transcript.text);
		const match = words.exec(spoken);
		if (!match) continue;
		const before = [...spoken.slice(0, match.index)];
		const rest = [...spoken.slice(match.index)];
		// Marks can make a match much longer than its query.
		const shown = Math.min([...match[0]].length, MAX_QUERY) + AROUND;
		return [
			before.length > AROUND ? "…" : "", ...before.slice(-AROUND), ...rest.slice(0, shown), rest.length > shown ? "…" : "",
		].join("");
	}
}

function replyAfter(branch: readonly Entry[], position: number): string | undefined {
	for (const { type, message } of branch.slice(position + 1)) {
		if (type !== "message") continue;
		if (message?.role === "user") return;
		const text = message?.role === "assistant" && shown(message.content);
		if (text) return text;
	}
}

/** What an assistant message showed as text, without its reasoning and tool calls. */
function shown(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content.flatMap((block: Block) => block?.type === "text" && typeof block.text === "string" && block.text.trim()
		? [block.text] : []).join("\n\n");
}

/** A link counts only if it leads to another file at the same level. Subagent chats are deeper. */
async function ownFile(file: string, rootOf: (file: string) => string): Promise<string | undefined> {
	if (!(await lstat(file)).isSymbolicLink()) return file;
	const target = await realpath(file);
	return rootOf(target) === await realpath(rootOf(file)) ? target : undefined;
}

/** When an entry was saved, in ISO 8601, or "" if there is no valid time. */
export function timeOf(entry: Entry | undefined): string {
	const sent = entry?.timestamp;
	return typeof sent === "string" && ISO.test(sent) && Number.isFinite(Date.parse(sent)) ? sent : "";
}

/** Changes with every write to a file or replacement of it. Undefined for anything but an ordinary file. */
export function stateOf(file: string): string | undefined {
	const stat = lstatSync(file, { bigint: true });
	return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : undefined;
}

/** Looks for the marker in the raw bytes, one buffer at a time, and parses nothing. */
export async function mentionsVoice(file: string, buffer: Buffer, signal?: AbortSignal): Promise<boolean> {
	const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		for (let kept = 0; ;) {
			signal?.throwIfAborted();
			const { bytesRead } = await handle.read(buffer, kept, buffer.length - kept, null);
			if (!bytesRead) return false;
			const end = kept + bytesRead;
			if (buffer.subarray(0, end).includes(MARKER)) return true;
			// The end of this read goes before the next one, so a marker cut in two is still found.
			kept = Math.min(end, MARKER.length - 1);
			buffer.copyWithin(0, end - kept, end);
		}
	} finally {
		await handle.close();
	}
}

/** The first record, which names the chat and its project. */
export async function headerOf(sdk: VoiceSdk, file: string): Promise<Entry | undefined> {
	let first: unknown;
	await sdk.visitEntriesFromFileStream(file, (record: unknown) => {
		first = record;
		return false;
	}, { throwIfMissing: true });
	return isEntry(first) && first.type === "session" ? first : undefined;
}

/** Every entry of a chat without the parts no search needs, or undefined if its end is damaged. */
export async function entriesOf(sdk: VoiceSdk, file: string, signal?: AbortSignal): Promise<Entry[] | undefined> {
	const entries: Entry[] = [];
	let damaged = false;
	await sdk.visitEntriesFromFileStream(file, (record: unknown) => {
		if ((record as Entry | null)?.type === "session") return;
		damaged = !isEntry(record);
		if (isEntry(record)) entries.push(slim(record));
	}, {
		shouldContinue: () => !signal?.aborted,
		onMalformedRecord: () => { damaged = true; },
		throwIfMissing: true,
	});
	// The last record tells which branch is active.
	return damaged ? undefined : entries;
}

/** The whole branch OMP would show if it opened this chat, or undefined if damage cuts it or leaves it in doubt. */
export function activeBranch(sdk: VoiceSdk, entries: readonly Entry[]): Entry[] | undefined {
	const byId = new Map<unknown, Entry>(entries.map(entry => [entry.id, entry]));
	// An id used twice does not tell which entry is meant.
	if (byId.size !== entries.length) return;
	const branch: Entry[] = [];
	let id: unknown = sdk.resolveSessionLeafId(entries as unknown as SessionEntry[]);
	while (id !== null) {
		const entry = byId.get(id);
		// The parent is lost, or the chain runs in a circle: each entry is there only once.
		if (!entry) return;
		byId.delete(id);
		branch.push(entry);
		id = entry.parentId;
	}
	return branch.reverse();
}

/**
 * What a search needs of an entry: its place in the tree, voice messages, saved transcripts and replies. Tool output,
 * reasoning, images and the data of other extensions are dropped while the file streams.
 */
function slim(entry: Entry): Entry {
	const { type, id, parentId, activeLeafId, timestamp, message } = entry;
	const place = { type, id, parentId, activeLeafId, timestamp };
	if (type === "custom" && entry.customType === TRANSCRIPT_ENTRY) return entry;
	if (type !== "message" || !message) return place;
	const { role, content } = message;
	if (role === "assistant") return { ...place, message: { role, content: [{ type: "text", text: shown(content) }] } };
	if (role !== "user") return place;
	if (!Array.isArray(content) || !content.some(isVoice)) return { ...place, message: { role } };
	// Blocks keep their position, because a saved transcript names its block by index.
	const kept = content.map((block: Block) => isVoice(block) || block?.type === "text" ? block : null);
	return { ...entry, message: { ...message, content: kept } };
}

function isVoice(block: Block): boolean {
	return block?.type === "audio" && typeof block.sourcePath === "string" && block.sourcePath.includes(MARKER);
}

function isEntry(value: unknown): value is Entry {
	const id = (value as Entry | null)?.id;
	return typeof id === "string" && id !== "";
}
