import assert from "node:assert/strict";
import {
	chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { archivedClipId, archivePath, importClip, listClips, privateDirectories, storeWav } from "../src/archive.ts";

const environment = Object.fromEntries(["XDG_DATA_HOME", "HOME", "OMP_PROFILE", "PI_PROFILE"]
	.map(name => [name, process.env[name]]));
let temp: string;
let recordings: string;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-archive-"));
	delete process.env.OMP_PROFILE;
	delete process.env.PI_PROFILE;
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

interface Format { rate?: number; channels?: number; extra?: Buffer; declared?: number }

function wav(audio: Buffer, { rate = 24000, channels = 1, extra = Buffer.alloc(0), declared = audio.length }: Format = {}) {
	const format = Buffer.alloc(24);
	format.write("fmt ", 0);
	format.writeUInt32LE(16, 4);
	format.writeUInt16LE(1, 8);
	format.writeUInt16LE(channels, 10);
	format.writeUInt32LE(rate, 12);
	format.writeUInt32LE(rate * channels * 2, 16);
	format.writeUInt16LE(channels * 2, 20);
	format.writeUInt16LE(16, 22);
	const riff = Buffer.from("RIFF\0\0\0\0WAVE", "latin1");
	riff.writeUInt32LE(4 + format.length + extra.length + 8 + audio.length, 4);
	const data = Buffer.from("data\0\0\0\0", "latin1");
	data.writeUInt32LE(declared, 4);
	return Buffer.concat([riff, format, extra, data, audio]);
}

function source(name: string, content: Buffer | string, modified = "2026-01-02T03:04:05.678Z") {
	const path = join(temp, name);
	writeFileSync(path, content);
	chmodSync(path, 0o644);
	utimesSync(path, new Date(modified), new Date(modified));
	return path;
}

test("an import is a private, dated copy whose path needs no quotes", () => {
	const original = source("voice note.wav", wav(Buffer.alloc(24000, 1)));
	const clip = importClip("session-1", original);
	assert.equal(clip.duration, 0.5);
	assert.equal(dirname(clip.path), join(recordings, "session-1"));
	assert.match(basename(clip.path), /^2026-01-02T03-04-05-\d{3}Z-[0-9a-f]{16}\.wav$/);
	assert.deepEqual(readFileSync(clip.path), readFileSync(original));
	assert.equal(statSync(clip.path).mode & 0o777, 0o600);
	for (const directory of [dirname(clip.path), recordings, dirname(recordings)]) {
		assert.equal(statSync(directory).mode & 0o777, 0o700);
	}
	assert.deepEqual(readdirSync(dirname(clip.path)), [basename(clip.path)]);
});

test("importing the same audio again returns the clip already in the session", () => {
	const original = source("first.wav", wav(Buffer.alloc(48000, 1)));
	const clip = importClip("session-1", original);
	assert.deepEqual(importClip("session-1", original), clip);
	const copy = join(temp, "copy.wav");
	copyFileSync(original, copy);
	utimesSync(copy, new Date("2026-05-05T00:00:00Z"), new Date("2026-05-05T00:00:00Z"));
	assert.deepEqual(importClip("session-1", copy), clip);
	assert.deepEqual(importClip("session-1", clip.path), clip);
	assert.deepEqual(listClips("session-1"), [clip]);
	assert.notEqual(importClip("session-2", original).path, clip.path);
});

test("the list has one session's clips, newest first", () => {
	assert.deepEqual(listClips("session-1"), []);
	assert.equal(existsSync(recordings), false);
	const middle = importClip("session-1", source("b.wav", wav(Buffer.alloc(200, 1)), "2026-02-01T00:00:00Z"));
	const newest = importClip("session-1", source("c.wav", wav(Buffer.alloc(300, 1)), "2026-03-01T00:00:00Z"));
	const oldest = importClip("session-1", source("a.wav", wav(Buffer.alloc(100, 1)), "2026-01-01T00:00:00Z"));
	importClip("session-2", source("d.wav", wav(Buffer.alloc(400, 1)), "2026-04-01T00:00:00Z"));
	assert.deepEqual(listClips("session-1"), [newest, middle, oldest]);
});

test("unfinished, unrelated and damaged files do not hide the readable clips", () => {
	const clip = importClip("session-1", source("a.wav", wav(Buffer.alloc(100, 1))));
	const directory = dirname(clip.path);
	writeFileSync(join(directory, ".1234.partial"), "RIFF");
	writeFileSync(join(directory, "notes.wav"), wav(Buffer.alloc(100, 2)));
	writeFileSync(join(directory, "2026-09-09T00-00-00-000Z-0123456789abcdef.wav"), "damaged");
	assert.deepEqual(listClips("session-1"), [clip]);
});

test("imports accept other PCM layouts, extra chunks and cut-off audio", () => {
	const list = Buffer.from("LIST\x03\0\0\0abc\0", "latin1"); // Odd length, so one padding byte follows.
	const stereo = wav(Buffer.alloc(192000, 1), { rate: 48000, channels: 2, extra: list });
	assert.equal(importClip("session-1", source("stereo.wav", stereo)).duration, 1);
	const cutOff = wav(Buffer.alloc(24000, 1), { declared: 0xffffffff });
	assert.equal(importClip("session-1", source("cut-off.wav", cutOff)).duration, 0.5);
});

test("a source without audio is refused and leaves no trace", () => {
	assert.throws(() => importClip("session-1", source("text.wav", "This is not a sound file.")), /Not a WAV file/);
	assert.throws(() => importClip("session-1", source("zero.wav", "")), /Not a WAV file/);
	assert.throws(() => importClip("session-1", source("empty.wav", wav(Buffer.alloc(0)))), /Not a WAV file with audio/);
	assert.throws(() => importClip("session-1", temp), /Not a file/);
	assert.throws(() => importClip("session-1", join(temp, "missing.wav")), /ENOENT/);
	assert.equal(existsSync(recordings), false);
});

test("a session id cannot leave the archive", () => {
	const original = source("a.wav", wav(Buffer.alloc(100, 1)));
	for (const id of ["", ".", "..", "../other", "/tmp", "a/b", "a b", "a\nb", "x".repeat(129)]) {
		assert.throws(() => listClips(id), /Invalid session id/);
		assert.throws(() => importClip(id, original), /Invalid session id/);
	}
});

test("existing archive directories become private", () => {
	const directory = join(recordings, "session-1");
	mkdirSync(directory, { recursive: true });
	for (const path of [dirname(recordings), recordings, directory]) chmodSync(path, 0o755);
	importClip("session-1", source("a.wav", wav(Buffer.alloc(100, 1))));
	for (const path of [dirname(recordings), recordings, directory]) assert.equal(statSync(path).mode & 0o777, 0o700);
});

test("without an absolute XDG_DATA_HOME the archive is under the home directory", () => {
	const home = join(temp, "home");
	process.env.HOME = home;
	// Never write to the real archive if the runtime ignores the change of HOME.
	assert.equal(homedir(), home);
	const original = source("a.wav", wav(Buffer.alloc(100, 1)));
	const expected = join(home, ".local", "share", "omp-native-voice", "recordings", "session-1");
	process.env.XDG_DATA_HOME = "relative";
	const clip = importClip("session-1", original);
	assert.equal(dirname(clip.path), expected);
	delete process.env.XDG_DATA_HOME;
	assert.deepEqual(listClips("session-1"), [clip]);
});

test("an archive outside the current data directory has no private directory chain", () => {
	const oldArchive = archivePath();
	process.env.XDG_DATA_HOME = join(temp, "elsewhere");
	assert.throws(() => privateDirectories(oldArchive), /outside Native Voice storage/);
});

test("a named profile has a private archive of its own, and no profile sees another one's clips", () => {
	const data = dirname(recordings);
	const sound = (level: number) => wav(Buffer.alloc(100, level));
	const savedAt = new Date("2026-01-02T03:04:05.678Z");
	const standard = storeWav("session-1", sound(1), savedAt, sound(2));
	assert.equal(dirname(standard), join(recordings, "session-1"));
	const before = readdirSync(data, { recursive: true }).sort();

	process.env.OMP_PROFILE = "work";
	const archive = join(data, "profiles", "work");
	assert.equal(archivePath(), archive);
	assert.deepEqual(listClips("session-1"), []);
	assert.equal(archivedClipId(standard), undefined);
	assert.equal(existsSync(join(data, "profiles")), false);
	// Loose modes from elsewhere become private on the whole way down.
	mkdirSync(archive, { recursive: true });
	for (const directory of [data, dirname(archive), archive]) chmodSync(directory, 0o755);
	const work = storeWav("session-1", sound(1), savedAt, sound(3));
	assert.equal(work, join(archive, "recordings", "session-1", basename(standard)));
	assert.deepEqual(readFileSync(join(archive, "originals", "session-1", basename(work))), sound(3));
	for (const directory of [data, dirname(archive), archive, join(archive, "recordings"), dirname(work)]) {
		assert.equal(statSync(directory).mode & 0o777, 0o700, directory);
	}
	assert.deepEqual(listClips("session-1").map(clip => clip.path), [work]);
	assert.equal(archivedClipId(work), basename(work).slice(-20, -4));

	process.env.OMP_PROFILE = "home";
	assert.deepEqual(listClips("session-1"), []);
	assert.equal(archivedClipId(work), undefined);
	// The same audio is new to this profile.
	assert.equal(dirname(importClip("session-1", work).path), join(data, "profiles", "home", "recordings", "session-1"));

	delete process.env.OMP_PROFILE;
	assert.deepEqual(listClips("session-1").map(clip => clip.path), [standard]);
	assert.equal(archivedClipId(work), undefined);
	assert.deepEqual(readFileSync(join(data, "originals", "session-1", basename(standard))), sound(2));
	assert.deepEqual(readdirSync(data, { recursive: true }).filter(name => !String(name).startsWith("profiles")).sort(), before);
});

test("the profile is the one OMP selects, and the default one keeps the archive without a profile", () => {
	const data = dirname(recordings);
	const work = join(data, "profiles", "work");
	const cases: [string | undefined, string | undefined, string][] = [
		[undefined, undefined, data],
		["work", undefined, work],
		[" work ", "other", work],
		[undefined, "work", work],
		// An explicit choice of the default profile never falls through to the older variable.
		["", "work", data],
		[" ", "work", data],
		["default", "work", data],
		[undefined, "", data],
		[undefined, "default", data],
		["a", undefined, join(data, "profiles", "a")],
		["0.b_c-d", undefined, join(data, "profiles", "0.b_c-d")],
		["x".repeat(64), undefined, join(data, "profiles", "x".repeat(64))],
		["recordings", undefined, join(data, "profiles", "recordings")],
	];
	for (const [omp, pi, expected] of cases) {
		for (const [name, value] of [["OMP_PROFILE", omp], ["PI_PROFILE", pi]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		assert.equal(archivePath(), expected, JSON.stringify([omp, pi]));
	}
	// Without an absolute XDG_DATA_HOME, too.
	process.env.HOME = join(temp, "home");
	process.env.XDG_DATA_HOME = "relative";
	process.env.OMP_PROFILE = "work";
	assert.equal(archivePath(), join(temp, "home", ".local", "share", "omp-native-voice", "profiles", "work"));
});

test("a profile name cannot leave its folder or fall back to another archive", () => {
	const original = source("a.wav", wav(Buffer.alloc(100, 1)));
	const { path } = importClip("session-1", original);
	process.env.PI_PROFILE = "work";
	for (const name of [
		".", "..", "../..", "../work", "work/..", "work/../..", "/tmp", "a/b", "a\\b", ".hidden", "-a", "work.", "Work", "a b",
		"a\nb", "ä", "x".repeat(65),
	]) {
		process.env.OMP_PROFILE = name;
		assert.throws(() => archivePath(), /Invalid OMP profile/, name);
		assert.throws(() => listClips("session-1"), /Invalid OMP profile/, name);
		assert.throws(() => importClip("session-1", original), /Invalid OMP profile/, name);
		assert.equal(archivedClipId(path), undefined, name);
	}
	assert.deepEqual(readdirSync(temp).sort(), ["a.wav", "data"]);
	assert.deepEqual(readdirSync(dirname(recordings)), ["recordings"]);
	assert.deepEqual(readdirSync(join(recordings, "session-1")), [basename(path)]);
});
