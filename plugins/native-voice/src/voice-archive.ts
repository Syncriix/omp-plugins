import { watch, type FSWatcher } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { IndexOutcome, VoiceIndex } from "./archive-index.ts";
import { voiceIndexPath, voiceSessionsRoot } from "./archive-paths.ts";
import { voiceProjections, voiceRows, type Projection } from "./archive-projection.ts";

const OFF = "Archive indexing is off. Start OMP with OMP_NATIVE_VOICE_ARCHIVE=1 to include voice notes in archive.search.";
const CLEARED = "Voice matches removed from Archive. Indexing paused in this process until restart.";
const BACKOFF = [1_000, 5_000, 30_000];
const REASON = {
	busy: "Archive is busy.",
	stale: "A session changed during indexing.",
	unsafe: "Archive storage is not private or safe. Check ownership and permissions.",
	unsupported: "This OMP index is not supported. No automatic updates.",
	pending: "Waiting for OMP to index the saved chats. Run archive.search, then /voice index.",
};
type Problem = keyof typeof REASON;
const failed = (outcome: IndexOutcome): outcome is Problem => outcome !== "updated" && outcome !== "unchanged";

/** OMP owns the ordinary index, its migrations, lock and byte offsets. Only its worker may create file records. */
async function syncHost(agentDir: string, signal: AbortSignal) {
	try {
		// Not every packaged host has this subpath. A static import would break recording there.
		const { TranscriptIndexer } = await import("@oh-my-pi/pi-coding-agent/session/transcript-index-client");
		signal.throwIfAborted();
		const worker = new TranscriptIndexer({ idleMs: 0 });
		const stop = () => worker.close();
		signal.addEventListener("abort", stop, { once: true });
		try {
			await worker.sync({ dbPath: voiceIndexPath(agentDir), sessionsRoot: voiceSessionsRoot(agentDir) });
		} finally {
			signal.removeEventListener("abort", stop);
			stop();
		}
	} catch {
		// Some OMP distributions don't expose this internal worker. Existing file records still work.
	}
}

/** A navigation can move the live leaf before OMP writes its next entry. Never add a live-only note. */
function visible(projection: Projection, ctx: ExtensionContext) {
	const manager = ctx.sessionManager;
	// The manager may have opened a session through a symlink. Match by header, not path spelling.
	if (!projection.rows.length || manager.getSessionId() !== projection.sessionId) return projection.rows;
	const active = new Map(voiceRows(manager.getBranch()).map(row => [`${row.entryId}:${row.index}`, row]));
	return projection.rows.filter(row => {
		const note = active.get(`${row.entryId}:${row.index}`);
		return note?.sha256 === row.sha256 && note.text === row.text;
	});
}

/** No SQLite import, directory traversal, timers or worker until the operator opts in. */
export function createVoiceArchive(pi: ExtensionAPI) {
	const enabled = process.env.OMP_NATIVE_VOICE_ARCHIVE === "1";
	let paused = false;
	let status = enabled ? "Archive indexing enabled." : OFF;
	let watcher: FSWatcher | undefined;
	let timer: (() => void) | undefined;
	let run: AbortController | undefined;
	let full = false;
	let attempts = 0;
	let chat: ExtensionContext | undefined;

	function cancel() {
		timer?.();
		timer = undefined;
		run?.abort();
		run = undefined;
	}

	function stop() {
		chat = undefined;
		cancel();
		watcher?.close();
		watcher = undefined;
		full = false;
	}

	function schedule(everywhere: boolean, delay: number) {
		const ctx = chat;
		if (!enabled || paused || !ctx) return;
		full ||= everywhere;
		timer?.();
		const token = ctx.setTimeout(() => {
			timer = undefined;
			if (chat === ctx && !paused) void refresh(ctx, full).catch(() => { status = REASON.unsupported; });
		}, delay);
		timer = () => ctx.clearTimer(token);
	}

	async function refresh(ctx: ExtensionContext, everywhere: boolean, clear = false) {
		cancel();
		const controller = new AbortController();
		const { signal } = controller;
		run = controller;
		full = everywhere;
		let file: string | undefined;
		let index: VoiceIndex | undefined;
		let issue: Problem | undefined;
		let notes = 0;
		let uncertain = 0;
		try {
			file = everywhere ? undefined : ctx.sessionManager.getSessionFile();
			if (!everywhere && !file) return "No saved chat to index.";
			// The writer uses bun:sqlite, unavailable in Node and not required for ordinary recording.
			const { openVoiceIndex } = await import("./archive-index.ts");
			signal.throwIfAborted();
			const sdk = pi.pi;
			const dir = sdk.getAgentDir();
			let opened = openVoiceIndex(dir);
			if (!clear && (opened === "pending" || (everywhere && typeof opened !== "string"))) {
				if (typeof opened !== "string") opened.close();
				await syncHost(dir, signal);
				signal.throwIfAborted();
				opened = openVoiceIndex(dir);
			}
			if (typeof opened === "string") {
				if (failed(opened) && !(clear && opened === "pending")) issue = opened;
			} else if (clear) {
				index = opened;
				const outcome = index.clear();
				if (failed(outcome)) issue = outcome;
			} else {
				index = opened;
				const identity = index.identity;
				for await (const item of voiceProjections(sdk, dir, signal, file)) {
					signal.throwIfAborted();
					const rows = visible(item, ctx);
					const outcome = index.replace(item.file, item.sessionId, rows, item.current);
					if (index.identity !== identity) {
						issue = "pending"; // The index was replaced mid-pass. Earlier writes are gone.
						break;
					}
					if (failed(outcome)) {
						issue = outcome;
						if (issue !== "pending" && issue !== "stale") break;
					} else if (item.uncertain) uncertain++;
					else notes += rows.length;
				}
			}
		} catch {
			if (!signal.aborted) issue = "unsupported";
		} finally {
			index?.close();
			if (run === controller) run = undefined;
		}
		if (signal.aborted) return "Archive update superseded.";
		if (!timer) full = false;
		if (issue) {
			status = REASON[issue];
			if (!clear && issue !== "unsafe" && issue !== "unsupported" && attempts < BACKOFF.length) {
				schedule(everywhere || issue === "pending", BACKOFF[attempts++]);
			}
		} else {
			attempts = 0;
			status = clear ? CLEARED : `Archive: ${notes} voice note${notes === 1 ? "" : "s"} indexed in ${file ? "this chat" : "this profile"}.`;
			if (uncertain) status += ` Withheld matches for ${uncertain} unreadable branch${uncertain === 1 ? "" : "es"}.`;
		}
		return status;
	}

	return {
		status: () => status,
		start(ctx: ExtensionContext) {
			if (!enabled || paused || ctx.agent?.kind !== "main" || !ctx.hasUI || ctx.mode !== "tui") return;
			const first = !chat;
			chat = ctx;
			attempts = 0;
			if (!watcher) {
				try {
					// Reconcile a replaced database, not normal writes to it or to its WAL.
					watcher = watch(dirname(voiceIndexPath(pi.pi.getAgentDir())), { persistent: false }, (event, name) => {
						if (event === "rename" && name === "transcripts.db" && !run) schedule(true, 600);
					});
					watcher.on("error", () => { watcher?.close(); watcher = undefined; });
				} catch { /* Startup and manual repair work without a watcher. */ }
			}
			schedule(first, 500);
		},
		changed() {
			attempts = 0;
			schedule(false, 200);
		},
		async command(ctx: ExtensionContext, clear: boolean) {
			if (ctx.agent?.kind !== "main" || !ctx.hasUI || ctx.mode !== "tui") return "Archive indexing needs the main TUI.";
			if (clear) {
				paused = true;
				stop();
			} else if (paused || !enabled) return status;
			attempts = 0;
			return refresh(ctx, true, clear);
		},
		stop,
	};
}
