import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
	renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Clip } from "./recorder.ts";

/** Time saved in UTC, then the start of the content's SHA-256. Sorts by time and pastes without quotes. */
const CLIP_NAME = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{16}\.wav$/;

/** The session's archived clips, newest first. Leaves out files that are not readable WAVs. */
export function listClips(sessionId: string): Clip[] {
	const directory = sessionPath(sessionId);
	if (!existsSync(directory)) return [];
	const names = readdirSync(directory).filter(name => CLIP_NAME.test(name)).sort().reverse();
	return names.flatMap(name => {
		const path = join(directory, name);
		try {
			return [{ path, duration: wavDuration(path) }];
		} catch {
			return [];
		}
	});
}

/**
 * Copies a WAV into the session's archive, dated by its modification time. The source stays in place.
 * Audio that the session already has returns the existing clip.
 */
export function importClip(sessionId: string, source: string): Clip {
	const directory = sessionPath(sessionId);
	const stat = statSync(source);
	if (!stat.isFile()) throw new Error(`Not a file: ${source}`);
	const duration = wavDuration(source);
	const wav = readFileSync(source);
	const suffix = `-${contentId(wav)}.wav`;
	const known = existsSync(directory)
		&& readdirSync(directory).find(name => CLIP_NAME.test(name) && name.endsWith(suffix));
	return { path: known ? join(directory, known) : storeWav(sessionId, wav, stat.mtime), duration };
}

/** Writes a private file that appears in the archive only when it is complete and on disk. */
export function storeWav(sessionId: string, wav: Buffer, savedAt: Date): string {
	const directory = openSession(sessionId);
	const path = join(directory, `${savedAt.toISOString().replace(/[:.]/g, "-")}-${contentId(wav)}.wav`);
	const partial = join(directory, `.${randomUUID()}.partial`);
	try {
		const file = openSync(partial, "wx", 0o600);
		try {
			writeFileSync(file, wav);
			fsyncSync(file);
		} finally {
			closeSync(file);
		}
		renameSync(partial, path);
	} catch (error) {
		rmSync(partial, { force: true });
		throw error;
	}
	return path;
}

/** Creates the session's directory and returns its path. */
export function openSession(sessionId: string): string {
	const session = sessionPath(sessionId);
	mkdirSync(session, { recursive: true, mode: 0o700 });
	// mkdir does not change the mode of a directory that already exists.
	const recordings = dirname(session);
	for (const directory of [dirname(recordings), recordings, session]) chmodSync(directory, 0o700);
	return session;
}

function sessionPath(sessionId: string): string {
	// The id becomes a directory name, so it must not contain a path.
	if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error(`Invalid session id: ${JSON.stringify(sessionId)}`);
	const configured = process.env.XDG_DATA_HOME;
	// The XDG specification says to ignore a relative path.
	const data = configured && isAbsolute(configured) ? configured : join(homedir(), ".local", "share");
	return join(data, "omp-native-voice", "recordings", sessionId);
}

function contentId(wav: Buffer): string {
	return createHash("sha256").update(wav).digest("hex").slice(0, 16);
}

/** Seconds of audio, from the chunk headers only. Counts only the bytes present if the file is cut off. */
function wavDuration(path: string): number {
	const file = openSync(path, "r");
	try {
		const size = fstatSync(file).size;
		const read = (offset: number, length: number) => {
			const bytes = Buffer.alloc(length);
			if (readSync(file, bytes, 0, length, offset) < length) throw new Error(`Not a WAV file with audio: ${path}`);
			return bytes;
		};
		const riff = read(0, 12).toString("latin1");
		if (!riff.startsWith("RIFF") || !riff.endsWith("WAVE")) throw new Error(`Not a WAV file: ${path}`);
		let bytesPerSecond = 0;
		for (let offset = 12; ;) {
			const chunk = read(offset, 8);
			const id = chunk.toString("latin1", 0, 4);
			const length = chunk.readUInt32LE(4);
			offset += 8;
			if (id === "fmt ") bytesPerSecond = read(offset, 16).readUInt32LE(8);
			if (id === "data") {
				const audioBytes = Math.min(length, size - offset);
				if (!audioBytes || !bytesPerSecond) throw new Error(`Not a WAV file with audio: ${path}`);
				return audioBytes / bytesPerSecond;
			}
			offset += length + (length % 2); // chunks are padded to an even length
		}
	} finally {
		closeSync(file);
	}
}
