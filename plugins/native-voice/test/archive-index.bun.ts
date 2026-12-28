/**
 * Needs `bun:sqlite`, so `node --test` does not pick it up. Run it with Bun, from the plugin directory:
 *   bun test ./test/archive-index.bun.ts
 * With OMP_SDK_SRC=<absolute path of pi-coding-agent/src>, it also compares the schema here with that OMP.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, test } from "bun:test";
import assert from "node:assert/strict";
import {
	chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
	symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openVoiceIndex, type VoiceIndex, type VoiceRow } from "../src/archive-index.ts";

/** Copied from `session/transcript-index.ts` of OMP 19.8.11, and not taken from the plugin. */
const STOCK_DDL = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS files (
	id INTEGER PRIMARY KEY,
	path TEXT NOT NULL UNIQUE,
	session_id TEXT NOT NULL,
	cwd TEXT NOT NULL,
	indexed INTEGER NOT NULL,
	messages INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
	id INTEGER PRIMARY KEY,
	file INTEGER NOT NULL,
	role TEXT NOT NULL,
	at INTEGER NOT NULL,
	text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_file ON messages(file);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, content='messages', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
	INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
	INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
`;

const ROLE = "native-voice:unverified";
const LABEL = "[Voice note · unverified machine transcript] ";
const AT = Date.UTC(2026, 0, 2, 3, 4, 5);
const ONE = "/synthetic/sessions/project/one.jsonl";
const TWO = "/synthetic/sessions/project/two.jsonl";
const SIDECARS = ["-wal", "-shm", "-journal"];
const sdk = process.env.OMP_SDK_SRC;

/** If a directory above the temporary one keeps others out, no test here can make a store that they can reach. */
const sheltered = (() => {
	for (let path = realpathSync(tmpdir()); ; path = dirname(path)) {
		const { uid, mode } = statSync(path);
		if (uid === process.getuid?.() && !(mode & 0o077)) return true;
		if (path === dirname(path)) return false;
	}
})();

let temp: string;
let agent: string;
let store: string;
const kept: { close(): void }[] = [];

beforeEach(() => {
	temp = realpathSync(mkdtempSync(join(tmpdir(), "native-voice-index-")));
	agent = join(temp, "agent");
	store = join(agent, "transcripts.db");
	mkdirSync(agent, { mode: 0o700 });
});

afterEach(() => {
	for (const item of kept.splice(0)) item.close();
	rmSync(temp, { recursive: true, force: true });
});

function keep<T extends { close(): void }>(item: T): T {
	kept.push(item);
	return item;
}

/** A store as OMP makes it, with two chats of typed text. OMP does not limit the mode of the file. */
function stock(change = ""): Database {
	const db = keep(new Database(store));
	db.run(STOCK_DDL);
	for (const [id, path, session] of [[1, ONE, "one"], [2, TWO, "two"]] as const) {
		db.run("INSERT INTO files (id, path, session_id, cwd, indexed, messages) VALUES (?, ?, ?, '/project', 100, 2)", [
			id, path, session,
		]);
		for (const [role, text] of [["user", "A typed lantern"], ["assistant", "A visible reply"]] as const) {
			db.run("INSERT INTO messages (file, role, at, text) VALUES (?, ?, ?, ?)", [id, role, AT, text]);
		}
	}
	if (change) db.run(change);
	chmodSync(store, 0o644);
	return db;
}

function opened(): VoiceIndex {
	const index = openVoiceIndex(agent);
	assert(typeof index !== "string", `openVoiceIndex: ${index}`);
	return keep(index);
}

function row(words: string, change: Partial<VoiceRow> = {}): VoiceRow {
	return { entryId: "a0000001", index: 1, sha256: "0".repeat(64), at: AT, text: LABEL + words, ...change };
}

const yes = () => true;
const values = (db: Database, sql: string, ...bindings: string[]) => db.query<unknown, string[]>(sql).values(...bindings);
const files = (db: Database) => values(db, "SELECT * FROM files ORDER BY id");
const typed = (db: Database) => values(db, "SELECT * FROM messages WHERE role <> ? ORDER BY id", ROLE);
/** Id, chat, time and text of the plugin's rows. */
const spoken = (db: Database) => values(db, "SELECT id, file, at, text FROM messages WHERE role = ? ORDER BY id", ROLE);
const words = (db: Database) => spoken(db).map(([, file, , text]) => [file, String(text).replace(LABEL, "")]);

/** The joins of OMP's own search. */
function search(db: Database, query: string) {
	return values(db, `
SELECT f.session_id, m.role, m.at FROM messages_fts
JOIN messages m ON m.id = messages_fts.rowid
JOIN files f ON f.id = m.file
WHERE messages_fts MATCH ? ORDER BY m.at DESC, m.id DESC`, query);
}

/** Fails if the full-text table and the messages differ. */
function assertInStep(db: Database) {
	db.run("INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)");
}

function isLocked(db: Database): boolean {
	try {
		db.run("BEGIN IMMEDIATE");
	} catch {
		return true;
	}
	db.run("ROLLBACK");
	return false;
}

test.skipIf(!sdk)("the schema here is the one of this OMP", () => {
	assert(readFileSync(join(sdk!, "session/transcript-index.ts"), "utf8").includes(STOCK_DDL));
});

test("OMP's search finds the chat of spoken words, and its own rows stay", () => {
	const db = stock();
	const before = [files(db), typed(db)];
	assert.equal(opened().replace(ONE, "one", [row("The cobalt kite, over\n the valley. ")], yes), "updated");
	assert.deepEqual(search(db, "cobalt"), [["one", ROLE, AT]]);
	assert.deepEqual(search(db, "lantern").map(([, role]) => role), ["user", "user"]);
	assert.deepEqual(words(db), [[1, "The cobalt kite, over\n the valley. "]]);
	assert.deepEqual([files(db), typed(db)], before);
	assertInStep(db);
});

test("the same rows change nothing, also after the index is opened again", () => {
	const db = stock();
	const rows = [row("cobalt"), row("marmot", { index: 2 }), row("kite", { entryId: "a0000002", at: AT + 1 })];
	const index = opened();
	assert.equal(index.replace(ONE, "one", rows, yes), "updated");
	const saved = spoken(db);
	assert.equal(saved.length, 3);
	assert.equal(index.replace(ONE, "one", rows, yes), "unchanged");
	index.close();
	assert.equal(opened().replace(ONE, "one", rows.toReversed(), yes), "unchanged");
	assert.deepEqual(spoken(db), saved);
});

test("discarded words go, and the others keep their rows", () => {
	const db = stock();
	const before = [files(db), typed(db)];
	const index = opened();
	index.replace(TWO, "two", [row("other")], yes);
	index.replace(ONE, "one", [row("discarded"), row("kept", { index: 2 })], yes);
	const id = spoken(db).find(([, , , text]) => text === `${LABEL}kept`)![0];

	assert.equal(index.replace(ONE, "one", [row("kept", { index: 2 }), row("new", { index: 3 })], yes), "updated");
	assert.deepEqual(search(db, "discarded"), []);
	assert.deepEqual(words(db), [[2, "other"], [1, "kept"], [1, "new"]]);
	assert.equal(spoken(db)[1][0], id);

	assert.equal(index.replace(ONE, "one", [], yes), "updated");
	assert.equal(index.replace(ONE, "one", [], yes), "unchanged");
	assert.deepEqual(words(db), [[2, "other"]]);
	assert.deepEqual([files(db), typed(db)], before);
	assertInStep(db);
});

test("two notes with the same time and words are two rows, and one note is one row", () => {
	const db = stock();
	const index = opened();
	const twice = [row("again"), row("again", { index: 2 })];
	assert.equal(index.replace(ONE, "one", twice, yes), "updated");
	const saved = spoken(db);
	assert.equal(saved.length, 2);
	assert.equal(index.replace(ONE, "one", twice, yes), "unchanged");
	assert.equal(index.replace(ONE, "one", twice.slice(1), yes), "updated");
	assert.deepEqual(spoken(db), saved.slice(0, 1));
	assert.equal(index.replace(ONE, "one", [row("first"), row("again")], yes), "unchanged");
});

test("rows that are not a labeled note with words and a time are left out", () => {
	const db = stock();
	const invalid: Partial<VoiceRow>[] = [
		{ text: "cobalt" }, { text: ` ${LABEL}cobalt` }, { text: LABEL }, { text: `${LABEL}\n ` },
		{ text: `${LABEL}co\0balt` }, { text: `${LABEL}cobalt \ud800` },
		{ at: Number.NaN }, { at: -1 }, { at: 1.5 }, { at: 8.64e15 + 1 },
		{ entryId: "" }, { index: -1 }, { index: 0.5 }, { sha256: "0".repeat(63) }, { sha256: "G".repeat(64) },
	];
	// Each has a place of its own, unless the place is what is wrong with it.
	const rows = invalid.map((change, place) => row("cobalt", { index: place + 2, ...change }));
	const index = opened();
	assert.equal(index.replace(ONE, "one", rows, yes), "unchanged");
	assert.equal(index.replace(ONE, "one", [...rows, row("valid 🎙")], yes), "updated");
	assert.deepEqual(words(db), [[1, "valid 🎙"]]);
});

test("a chat that OMP has not indexed is pending and gets no record", () => {
	const db = stock();
	const before = [files(db), typed(db)];
	const index = opened();
	assert.equal(index.replace("/synthetic/sessions/project/three.jsonl", "one", [row("cobalt")], yes), "pending");
	assert.equal(index.replace(ONE, "two", [row("cobalt")], yes), "pending");
	assert.deepEqual([files(db), typed(db)], before);
	assert.deepEqual(spoken(db), []);
});

test("rows that are out of date, before or after the change, are not saved", () => {
	const db = stock();
	const index = opened();
	index.replace(ONE, "one", [row("saved")], yes);
	const saved = spoken(db);
	let asked = 0;
	const checks = [() => false, () => ++asked < 2, () => { throw new Error("synthetic"); }];
	for (const current of checks) assert.equal(index.replace(ONE, "one", [row("late")], current), "stale");
	assert.equal(asked, 2);
	assert.deepEqual(spoken(db), saved);
	assert(!isLocked(db));
	assertInStep(db);
});

test("both checks run while the store is locked", () => {
	const db = stock();
	const locked: boolean[] = [];
	assert.equal(opened().replace(ONE, "one", [row("cobalt")], () => {
		locked.push(isLocked(db));
		return true;
	}), "updated");
	assert.deepEqual(locked, [true, true]);
	assert(!isLocked(db));
});

test("a locked store is busy for a short time only, and works afterwards", () => {
	const db = stock();
	const index = opened();
	index.replace(ONE, "one", [row("saved")], yes);
	const saved = spoken(db);
	db.run("BEGIN IMMEDIATE");
	const started = performance.now();
	assert.equal(index.replace(ONE, "one", [row("late")], yes), "busy");
	assert.equal(index.clear(), "busy");
	assert(performance.now() - started < 3000);
	db.run("ROLLBACK");
	assert.deepEqual(spoken(db), saved);
	assert.equal(index.replace(ONE, "one", [row("late")], yes), "updated");
	assert.equal(index.clear(), "updated");
});

test("clear removes every voice row and nothing else", () => {
	const db = stock();
	const before = [files(db), typed(db)];
	const index = opened();
	index.replace(ONE, "one", [row("cobalt")], yes);
	// More than one lock can cover, and some for a chat without a record.
	db.run(`
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
INSERT INTO messages (file, role, at, text) SELECT 2 + i % 2, ?, i, ? || i FROM n`, [ROLE, LABEL]);
	assert.equal(index.clear(), "updated");
	assert.deepEqual(spoken(db), []);
	assert.deepEqual([files(db), typed(db)], before);
	assert.equal(index.clear(), "unchanged");
	assertInStep(db);
});

test("a missing store is pending and is not created", () => {
	assert.equal(openVoiceIndex(agent), "pending");
	assert.deepEqual(readdirSync(agent), []);
	assert.equal(openVoiceIndex(join(temp, "missing")), "unsafe");
	assert.equal(openVoiceIndex("agent"), "unsafe");
	for (const suffix of SIDECARS) {
		writeFileSync(store + suffix, "");
		assert.equal(openVoiceIndex(agent), "unsafe", suffix);
		rmSync(store + suffix);
	}
	symlinkSync(join(temp, "elsewhere.db"), store);
	assert.equal(openVoiceIndex(agent), "unsafe");
	assert.deepEqual(readdirSync(temp), ["agent"]);
});

test("a directory above the store can be the one that keeps others out", () => {
	stock();
	chmodSync(agent, 0o755);
	assert.equal(opened().replace(ONE, "one", [row("cobalt")], yes), "updated");
});

test("the directory of the store can be reached through a link", () => {
	const db = stock();
	symlinkSync(agent, join(temp, "link"));
	const index = openVoiceIndex(join(temp, "link"));
	assert(typeof index !== "string");
	assert.equal(keep(index).replace(ONE, "one", [row("cobalt")], yes), "updated");
	assert.equal(spoken(db).length, 1);
});

test.skipIf(sheltered)("a store that others can reach gets no words, also if it was private before", () => {
	for (const path of [temp, agent]) chmodSync(path, 0o755);
	assert.equal(openVoiceIndex(agent), "unsafe");
	const db = stock();
	assert.equal(openVoiceIndex(agent), "unsafe");
	chmodSync(agent, 0o700);
	const index = opened();
	chmodSync(agent, 0o750);
	assert.equal(index.replace(ONE, "one", [row("cobalt")], yes), "unsafe");
	assert.deepEqual(spoken(db), []);
	chmodSync(agent, 0o700);
	assert.equal(index.replace(ONE, "one", [row("cobalt")], yes), "updated");
});

test("links and other things in the place of a store file are refused", () => {
	stock().close();
	const real = join(temp, "real.db");
	const refused = (name: string) => assert.equal(openVoiceIndex(agent), "unsafe", name);

	linkSync(store, real);
	refused("a second name");
	rmSync(real);
	renameSync(store, real);
	symlinkSync(real, store);
	refused("a link");
	rmSync(store);
	mkdirSync(store);
	refused("a directory");
	rmSync(store, { recursive: true });
	renameSync(real, store);

	const target = join(temp, "target");
	writeFileSync(target, "");
	for (const suffix of SIDECARS) {
		rmSync(store + suffix, { force: true }); // On macOS, SQLite leaves them after the last close.
		symlinkSync(target, store + suffix);
		refused(`a link as ${suffix}`);
		rmSync(store + suffix);
		linkSync(target, store + suffix);
		refused(`a second name as ${suffix}`);
		rmSync(store + suffix);
	}
	assert.equal(readFileSync(target, "utf8"), "");
	assert.equal(opened().replace(ONE, "one", [row("cobalt")], yes), "updated");
});

for (const [name, change] of [
	["a version", "PRAGMA user_version = 1"],
	["another column", "ALTER TABLE messages ADD COLUMN note TEXT"],
	["another table", "CREATE TABLE extra (id INTEGER)"],
	["another trigger", "CREATE TRIGGER extra AFTER INSERT ON messages BEGIN DELETE FROM files; END"],
	["a missing trigger", "DROP TRIGGER messages_ad"],
	["a missing index", "DROP INDEX idx_messages_file"],
	["another journal mode", "PRAGMA journal_mode = DELETE"],
]) {
	test(`a store with ${name} is not supported and stays as it is`, () => {
		stock(change).close();
		const bytes = readFileSync(store);
		assert.equal(openVoiceIndex(agent), "unsupported");
		assert(readFileSync(store).equals(bytes));
	});
}

test("a file that is no store is not supported and stays as it is", () => {
	for (const content of ["", "This is not a database. ".repeat(500)]) {
		writeFileSync(store, content);
		assert.equal(openVoiceIndex(agent), "unsupported");
		assert.equal(readFileSync(store, "utf8"), content);
	}
});

test("the schema is checked again for each change", () => {
	const db = stock();
	const index = opened();
	index.replace(ONE, "one", [row("saved")], yes);
	const saved = spoken(db);
	db.run("ANALYZE"); // SQLite's own tables do not count.
	assert.equal(index.replace(ONE, "one", [row("saved")], yes), "unchanged");
	db.run("CREATE TABLE extra (id INTEGER)");
	assert.equal(index.replace(ONE, "one", [row("late")], yes), "unsupported");
	assert.equal(index.clear(), "unsupported");
	assert.deepEqual(spoken(db), saved);
	assert(!isLocked(db));
});

test("a store that OMP made anew is used, and shows by its identity", () => {
	const old = stock();
	const index = opened();
	const { identity } = index;
	index.replace(ONE, "one", [row("cobalt")], yes);
	assert.equal(index.identity, identity);

	old.close();
	for (const suffix of ["", ...SIDECARS]) rmSync(store + suffix, { force: true });
	assert.equal(index.replace(ONE, "one", [row("cobalt")], yes), "pending");
	assert.deepEqual(readdirSync(agent), []);

	const db = stock();
	assert.equal(index.replace(ONE, "one", [row("cobalt")], yes), "updated");
	assert.notEqual(index.identity, identity);
	assert.deepEqual(words(db), [[1, "cobalt"]]);
});

test("a closed index changes nothing", () => {
	const db = stock();
	const index = opened();
	index.replace(ONE, "one", [row("saved")], yes);
	index.close();
	index.close();
	assert.equal(index.replace(ONE, "one", [], yes), "stale");
	assert.equal(index.clear(), "stale");
	assert.equal(spoken(db).length, 1);
});
