import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
	renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { selectedProfile } from "./archive-paths.ts";
import type { Clip } from "./recorder.ts";

/** Time saved in UTC, then the start of the content's SHA-256. Sorts by time and pastes without quotes. */
const CLIP_NAME = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{16}\.wav$/;
// The id becomes a directory name, so it must not contain a path.
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
// OMP's own rule, except that OMP also refuses the device names of Windows. The name becomes a directory name, too.
const PROFILE_NAME = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?$/;

/** The private data directory of Native Voice. It is the default profile's archive and has those of the named ones. */
function dataPath(): string {
	const configured = process.env.XDG_DATA_HOME;
	// The XDG specification says to ignore a relative path.
	const data = configured && isAbsolute(configured) ? configured : join(homedir(), ".local", "share");
	return join(data, "omp-native-voice");
}

/**
 * The private archive of the OMP profile in use. Not created here. It has `recordings/<session id>/<clip>` and
 * `transcripts/`. If long pauses were cut from a clip, `originals/<session id>/<clip>` is the full recording under the
 * same name, so the hash in that name is the clip's. A named profile has all of this in `profiles/<name>/`, and nothing
 * looks for its notes anywhere else. Throws for a name that OMP refuses, rather than use another profile's archive.
 */
export function archivePath(): string {
	const profile = selectedProfile();
	if (!profile) return dataPath();
	if (!PROFILE_NAME.test(profile)) throw new Error(`Invalid OMP profile: ${JSON.stringify(profile)}`);
	return join(dataPath(), "profiles", profile);
}

/** Every directory from the private data directory down to this one, which must be in an archive. */
export function privateDirectories(directory: string): string[] {
	const data = dataPath();
	const directories = [directory];
	while (directories[0] !== data) {
		const parent = dirname(directories[0]);
		if (parent === directories[0]) throw new Error("Directory outside Native Voice storage");
		directories.unshift(parent);
	}
	return directories;
}

/**
 * The 16 hex digits in the name of a clip at its exact place in this profile's archive, from the path alone.
 * A forked chat can send a clip from its parent's session. Callers still have to check the full hash.
 */
export function archivedClipId(path: string): string | undefined {
	const session = basename(dirname(path));
	const name = basename(path);
	if (!SESSION_ID.test(session) || !CLIP_NAME.test(name)) return;
	try {
		// Rejects relative paths, `..`, doubled separators and other spellings of the same file.
		if (path !== join(archivePath(), "recordings", session, name)) return;
	} catch {
		return; // An invalid profile has no archive.
	}
	return name.slice(-20, -4);
}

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

/**
 * Writes a private file that appears in the archive only when it is complete and on disk.
 * `original` is the full recording behind a shortened `wav`. It goes to `originals/`, which is never listed,
 * under the clip's name. Both files are on disk before either appears, the original first.
 */
export function storeWav(sessionId: string, wav: Buffer, savedAt: Date, original?: Buffer): string {
	const name = `${savedAt.toISOString().replace(/[:.]/g, "-")}-${contentId(wav)}.wav`;
	const files = [{ directory: openSession(sessionId), content: wav }];
	if (original) files.unshift({ directory: openSession(sessionId, "originals"), content: original });
	const partials: string[] = [];
	try {
		for (const { directory, content } of files) {
			const partial = join(directory, `.${randomUUID()}.partial`);
			partials.push(partial);
			const file = openSync(partial, "wx", 0o600);
			try {
				writeFileSync(file, content);
				fsyncSync(file);
			} finally {
				closeSync(file);
			}
		}
		for (const partial of partials) renameSync(partial, join(dirname(partial), name));
	} catch (error) {
		for (const partial of partials) rmSync(partial, { force: true });
		throw error;
	}
	return join(sessionPath(sessionId), name);
}

/** Creates the session's directory and returns its path. */
export function openSession(sessionId: string, folder?: "originals"): string {
	const session = sessionPath(sessionId, folder);
	mkdirSync(session, { recursive: true, mode: 0o700 });
	// mkdir does not change the mode of a directory that already exists.
	for (const directory of privateDirectories(session)) chmodSync(directory, 0o700);
	return session;
}

function sessionPath(sessionId: string, folder: "recordings" | "originals" = "recordings"): string {
	if (!SESSION_ID.test(sessionId)) throw new Error(`Invalid session id: ${JSON.stringify(sessionId)}`);
	return join(archivePath(), folder, sessionId);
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
