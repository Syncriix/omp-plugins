/**
 * Puts the words of voice notes into OMP's own full-text index, so that its `archive.search` finds the chat.
 * OMP has no interface for this. So the writer touches only a store that has exactly the known schema and that only
 * this user can reach. It adds and removes rows under a role of its own, and never creates, changes or repairs a store.
 * Needs `bun:sqlite`: import it only when the index is in use.
 */
import { constants, Database } from "bun:sqlite";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { voiceIndexPath } from "./archive-paths.ts";
import { VOICE_LABEL } from "./archive-projection.ts";

/**
 * Marks this plugin's rows. OMP shows it as the source of a match, next to its own `user` and `assistant`.
 * It must never change: rows from earlier versions are found by it alone.
 */
const ROLE = "native-voice:unverified";

/** The words of one sent voice note. */
export interface VoiceRow {
	/** The user message. With `index` and `sha256` it names the note. OMP's table has no place for these three. */
	entryId: string;
	/** The position of the voice block in the message content. */
	index: number;
	/** The hash of the note's audio. */
	sha256: string;
	/** When the message was sent, in Unix milliseconds. */
	at: number;
	/** `[Voice note · unverified machine transcript]`, then the words. Stored unchanged. */
	text: string;
}

/**
 * - `updated`: rows were added or removed.
 * - `unchanged`: the store already was as asked.
 * - `pending`: OMP has no store yet, or has not indexed this chat.
 * - `busy`: another connection holds the store. Try again later.
 * - `unsafe`: others can reach the store, a file of it is not an ordinary file of this user, or it cannot be written.
 * - `unsupported`: the store is damaged or not the known one, or the system is Windows.
 * - `stale`: the rows are out of date, or the index is closed.
 *
 * After all but `updated`, the store is as it was. Only `clear` can stop halfway: then call it again.
 */
export type IndexOutcome = "updated" | "unchanged" | "pending" | "busy" | "unsafe" | "unsupported" | "stale";

export interface VoiceIndex {
	/** The store file in use. Another value after a call means that OMP made a new store, without any earlier row. */
	readonly identity: string;
	/**
	 * Makes `rows` the only voice rows of one chat. `file` and `sessionId` must be those that OMP indexed it under.
	 * Rows without a valid note, time, label or words are left out. Two notes with the same words stay two rows.
	 * `current` tells whether `rows` still stand for the chat. It is asked before the first change and before the
	 * commit, while the store is locked, so it must be quick and must not use this index.
	 */
	replace(file: string, sessionId: string, rows: readonly VoiceRow[], current: () => boolean): IndexOutcome;
	/** Removes the voice rows of all chats. Reads the whole table once. */
	clear(): IndexOutcome;
	close(): void;
}

interface Store { db: Database; path: string; identity: string }

/** How long a call waits for a lock. The calls run on OMP's UI thread. */
const BUSY_MS = 100;
/** Rows that `clear` removes under one lock. */
const BATCH = 500;
/** The last time a `Date` can hold. OMP's search fails on a later one. */
const MAX_TIME = 8.64e15;
const SHA256 = /^[0-9a-f]{64}$/;
/** SQLite does not keep a lone surrogate, and its text functions stop at a NUL. */
const UNSTORABLE = /[\0\p{Cs}]/u;

/** The schema of `transcripts.db` in OMP 19.8.11, copied exactly. SQLite keeps this text, so the whitespace counts. */
const STOCK_DDL = `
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

/** The index of the profile with this agent directory, or why there is none to use. Never throws. */
export function openVoiceIndex(agentDir: string): VoiceIndex | IndexOutcome {
	const first = connect(agentDir);
	if (typeof first === "string") return first;
	let store: Store | undefined = first;
	let { identity } = first;
	let closed = false;

	const disconnect = () => {
		store?.db.close();
		store = undefined;
	};

	const onStore = (work: (store: Store) => IndexOutcome): IndexOutcome => {
		if (closed) return "stale";
		try {
			if (store) {
				const found = inspect(store.path);
				if (typeof found === "string") return found;
				// OMP moves a damaged store away and starts a new one in its place.
				if (found.identity !== store.identity) disconnect();
			}
			if (!store) {
				const opened = connect(agentDir);
				if (typeof opened === "string") return opened;
				store = opened;
				identity = opened.identity;
			}
			return work(store);
		} catch (error) {
			// Whatever went wrong, no lock stays behind.
			disconnect();
			return outcomeOf(error);
		}
	};

	return {
		get identity() {
			return identity;
		},
		replace(file, sessionId, rows, current) {
			return onStore(open => change(open, () => {
				const { db } = open;
				const chat = db.query<{ id: number }, [string, string]>(
					"SELECT id FROM files WHERE path = ? AND session_id = ?",
				).get(file, sessionId);
				if (!chat) return "pending";
				if (!holds(current)) return "stale";
				// By note, because two notes can have the same time and words.
				const notes = new Map(rows.filter(isUsable).map(row => [`${row.index}:${row.entryId}`, row]));
				const missing = [...notes.values()];
				const surplus = db.query<{ id: number; at: number; text: string }, [number, string]>(
					"SELECT id, at, text FROM messages WHERE file = ? AND role = ?",
				).all(chat.id, ROLE).filter(row => {
					const place = missing.findIndex(({ at, text }) => at === row.at && text === row.text);
					if (place >= 0) missing.splice(place, 1);
					return place < 0;
				});
				if (!surplus.length && !missing.length) return "unchanged";
				remove(db, surplus);
				// OMP's triggers keep the full-text table in step. There is none for an UPDATE.
				for (const { at, text } of missing) {
					db.run("INSERT INTO messages (file, role, at, text) VALUES (?, ?, ?, ?)", [chat.id, ROLE, at, text]);
				}
				return holds(current) ? "updated" : "stale";
			}));
		},
		clear() {
			return onStore(open => {
				// Reads before it locks: the table can be large, and OMP can write to it meanwhile.
				const rows = open.db.query<{ id: number }, [string]>("SELECT id FROM messages WHERE role = ?").all(ROLE);
				for (let done = 0; done < rows.length; done += BATCH) {
					const outcome = change(open, () => {
						remove(open.db, rows.slice(done, done + BATCH));
						return "updated";
					});
					if (outcome !== "updated") return outcome;
				}
				return rows.length ? "updated" : "unchanged";
			});
		},
		close() {
			closed = true;
			disconnect();
		},
	};
}

function connect(agentDir: string): Store | IndexOutcome {
	let db: Database | undefined;
	try {
		// Windows makes up the mode and the owner, so nothing there shows who can read the store.
		if (!process.getuid) return "unsupported";
		if (!isAbsolute(agentDir)) return "unsafe";
		const stock = voiceIndexPath(agentDir);
		// A folder above the store can be a link. The files of the store cannot.
		const path = join(realpathSync(dirname(stock)), basename(stock));
		const found = inspect(path);
		if (typeof found === "string") return found;
		db = new Database(path, constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_NOFOLLOW);
		// Both hold for this connection only. OMP uses the same `synchronous`.
		db.run(`PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA synchronous = NORMAL`);
		if (isStock(db)) return { db, path, identity: found.identity };
		db.close();
		return "unsupported";
	} catch (error) {
		db?.close();
		return outcomeOf(error);
	}
}

/**
 * Whether the store is there and out of the reach of others. OMP gives its files the mode 0644, so a directory above
 * them must keep others out. Looks at metadata only: to open and close a file of a live store can drop SQLite's locks.
 */
function inspect(path: string): { identity: string } | "pending" | "unsafe" {
	const uid = process.getuid!();
	const directory = lstatSync(dirname(path));
	if (!directory.isDirectory() || directory.uid !== uid || !isEnclosed(dirname(path), uid)) return "unsafe";
	const [store, ...sidecars] = ["", "-wal", "-shm", "-journal"]
		.map(suffix => lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }));
	for (const file of [store, ...sidecars]) {
		if (file && (!file.isFile() || file.nlink !== 1 || file.uid !== uid)) return "unsafe";
	}
	if (store) return { identity: `${store.dev}:${store.ino}:${store.birthtimeMs}` };
	// SQLite would apply a leftover journal to the store that OMP creates next.
	return sidecars.some(Boolean) ? "unsafe" : "pending";
}

/** Whether this directory or one above it lets only its owner in. */
function isEnclosed(directory: string, uid: number): boolean {
	const { mode, uid: owner } = lstatSync(directory);
	if (owner === uid && !(mode & 0o077)) return true;
	const parent = dirname(directory);
	return parent !== directory && isEnclosed(parent, uid);
}

/**
 * Runs `work` under the write lock, on a store that is still the same, private and known.
 * Its changes stay only if it returns `updated`.
 */
function change({ db, path, identity }: Store, work: () => IndexOutcome): IndexOutcome {
	db.run("BEGIN IMMEDIATE");
	try {
		// SQLite has all its files open now, and no words are in them yet.
		const found = inspect(path);
		if (typeof found === "string") return found;
		if (found.identity !== identity) return "busy";
		if (!isStock(db)) return "unsupported";
		const outcome = work();
		if (outcome === "updated") db.run("COMMIT");
		return outcome;
	} finally {
		if (db.inTransaction) db.run("ROLLBACK");
	}
}

/** The role is checked again: OMP can remove a row and give its id to a message of its own. */
function remove(db: Database, rows: readonly { id: number }[]): void {
	for (const { id } of rows) db.run("DELETE FROM messages WHERE id = ? AND role = ?", [id, ROLE]);
}

let stockSchema: string | undefined;

/** Whether the store has all of OMP's tables, indexes and triggers, and nothing else. */
function isStock(db: Database): boolean {
	if (stockSchema === undefined) {
		// SQLite itself tells how it stores the known schema, in a database that is only in memory.
		const known = new Database(":memory:");
		try {
			known.run(STOCK_DDL);
			stockSchema = schemaOf(known);
		} finally {
			known.close();
		}
	}
	return schemaOf(db) === stockSchema
		&& db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version === 0
		&& db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode === "wal";
}

/** Without SQLite's own objects, such as the statistics that `ANALYZE` adds. */
function schemaOf(db: Database): string {
	return JSON.stringify(db.query<unknown, []>(
		"SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name",
	).all());
}

function isUsable({ entryId, index, sha256, at, text }: VoiceRow): boolean {
	return entryId !== "" && Number.isSafeInteger(index) && index >= 0 && SHA256.test(sha256)
		&& Number.isInteger(at) && at >= 0 && at <= MAX_TIME
		&& text.startsWith(VOICE_LABEL) && text.slice(VOICE_LABEL.length).trim() !== "" && !UNSTORABLE.test(text);
}

/** A check that fails proves nothing. */
function holds(current: () => boolean): boolean {
	try {
		return current() === true;
	} catch {
		return false;
	}
}

/** Names a failure without its message, which can hold a path or SQL. */
function outcomeOf(error: unknown): IndexOutcome {
	const code = String((error as { code?: unknown } | null)?.code);
	if (/^SQLITE_(?:BUSY|LOCKED)/.test(code)) return "busy";
	// A table is missing, the file is damaged, or it is no database.
	return /^SQLITE_(?:ERROR|SCHEMA|CORRUPT|NOTADB)/.test(code) ? "unsupported" : "unsafe";
}
