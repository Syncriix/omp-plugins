import assert from "node:assert/strict";
import {
	chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { importClip, listClips } from "../src/archive.ts";

const environment = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, HOME: process.env.HOME };
let temp: string;
let recordings: string;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-archive-"));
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
