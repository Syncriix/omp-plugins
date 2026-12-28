import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { VoiceRow } from "./archive-index.ts";
import { voiceSessionsRoot } from "./archive-paths.ts";
import { voiceTurns } from "./transcripts.ts";
import {
	activeBranch, entriesOf, headerOf, mentionsVoice, READ_BYTES, stateOf, timeOf, usable, type Entry, type VoiceSdk,
} from "./voice-search.ts";

/** Keep the provenance visible in the snippet as well as the row's source. */
export const VOICE_LABEL = "[Voice note · unverified machine transcript] ";

/** All words that one saved chat should have in an index. */
export type Projection = {
	/** The path under which OMP lists the chat. */
	file: string;
	/** From the header of the file. Untrusted. */
	sessionId: string;
	/** In the order of the branch. Empty if the chat has no spoken words, so that a writer can remove old ones. */
	rows: VoiceRow[];
	/** A valid header but no trustworthy branch. Withdraw old matches rather than serve them indefinitely. */
	uncertain?: boolean;
	/** Whether the file and the private transcripts would still give these rows. Reads no chat and never throws. */
	current: () => boolean;
};

/**
 * The spoken words in the active branch of each saved chat, as its file has it, newest activity first. Only reads.
 * A chat with no trustworthy identity is skipped. A damaged branch with a known identity gets no speech.
 * With `onlyFile`, no other chat is listed or read. Without it, every chat is, so a caller must not pass the missing
 * file of an unsaved chat. `agentDir` is OMP's agent directory. Throws if `signal` aborts.
 */
export async function* voiceProjections(
	sdk: VoiceSdk, agentDir: string, signal: AbortSignal, onlyFile?: string,
): AsyncGenerator<Projection> {
	signal.throwIfAborted();
	const omp = usable(() => sdk);
	const sessions = voiceSessionsRoot(agentDir);
	const listed = onlyFile === undefined ? await omp.listStatedSessionFiles({ sessionsRoot: sessions }) : [{ file: onlyFile }];
	signal.throwIfAborted();
	const buffer = Buffer.allocUnsafe(READ_BYTES);
	const known = new Set<string>();
	for (const { file: name } of listed) {
		signal.throwIfAborted();
		let projection: Projection | undefined;
		try {
			const file = placeOf(sessions, name);
			if (!file || known.has(file)) continue;
			known.add(file);
			projection = await read(omp, sessions, file, buffer, signal);
		} catch {
			// It disappeared or cannot be read. The other chats still count.
		}
		signal.throwIfAborted();
		if (projection) yield projection;
	}
}

/**
 * One row for each voice note of this branch that has a transcript: the label, then the machine's words unchanged.
 * The branch can come from a file or from OMP's `getBranch()`. A message without a valid time gets 0, as in OMP's own index.
 */
export function voiceRows(branch: readonly unknown[]): VoiceRow[] {
	const entries = new Map((branch as readonly Entry[]).map(entry => [entry.id, entry]));
	return voiceTurns(branch).flatMap(({ entryId, parts }) => {
		const at = Date.parse(timeOf(entries.get(entryId))) || 0;
		return parts.flatMap(part => part.type === "voice" && part.transcript
			? [{ entryId, index: part.index, sha256: part.sha256, at, text: VOICE_LABEL + part.transcript.text }] : []);
	});
}

async function read(
	sdk: VoiceSdk, sessions: string, file: string, buffer: Buffer, signal: AbortSignal,
): Promise<Projection | undefined> {
	for (let tries = 0; tries < 2; tries++) {
		const state = stateOf(file);
		const header = state && await headerOf(sdk, file);
		if (!header) return;
		// Most chats have no voice note. Their entries are never parsed.
		const entries = await mentionsVoice(file, buffer, signal) ? await entriesOf(sdk, file, signal) : [];
		signal.throwIfAborted();
		// Another OMP wrote to it in between. Read it once more.
		if (stateOf(file) !== state) continue;
		// Only the chat of a subagent, or a fork of it, records how a subagent was started.
		const branch = entries?.some(({ type }) => type === "session_init") ? [] : entries && activeBranch(sdk, entries);
		// `current` needs these again, but not the replies.
		const sent = (branch ?? []).filter(({ type, message }) => type === "custom" || message?.role === "user");
		const rows = voiceRows(sent);
		return {
			file, sessionId: header.id, rows,
			...(!branch ? { uncertain: true } : {}),
			current() {
				try {
					return placeOf(sessions, file) === file && stateOf(file) === state && isDeepStrictEqual(voiceRows(sent), rows);
				} catch {
					return false;
				}
			},
		};
	}
}

/**
 * The path of a chat directly in a project folder of `sessions`, or undefined for anything else, such as the deeper
 * chats of subagents. OMP can list a chat by a link to it alone, so a link gives the chat's own path, and nothing is
 * read through the link. Only `sessions` and the folders above it may be links themselves.
 */
function placeOf(sessions: string, file: string): string | undefined {
	const path = realpathSync(file);
	const project = dirname(path);
	const name = basename(path);
	// OMP does not list hidden files.
	if (dirname(project) !== realpathSync(sessions) || name.startsWith(".") || !name.endsWith(".jsonl")) return;
	return join(sessions, basename(project), name);
}
