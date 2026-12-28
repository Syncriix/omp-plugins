import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Transcriber } from "./transcription.ts";
import { countSaved, unsavedTranscripts, voiceTurns, type TranscriptEntry, type VoiceTurn } from "./transcripts.ts";
import type { VoiceHit, VoiceSearch } from "./voice-search.ts";

/** OMP can announce a sent message before it saves it. Read the branch a little later, and again after the turn. */
const SETTLE_MS = 500;
const EXCERPT = 60;
/** The most that one search can return. */
const MAX_ROWS = 30;
export const MAX_QUERY = 256;
// Typed text, transcripts and sidecar fields are untrusted. Keep line breaks, drop terminal
// controls (C0, DEL, C1) and bidirectional overrides that could disguise what is shown.
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const printable = (text: string) => text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, " ").replace(UNSAFE, "");
export const line = (text: string) => printable(text).replace(/\s+/g, " ").trim();
/** Opens every line with `mark`, so that quoted text cannot pass for Native Voice's own labels. */
export const quote = (text: string, mark: string) => printable(text).trim().split("\n").map(row => mark + row).join("\n");
/** Only what was said or typed, not labels or hashes, so a query finds words. */
const words = (turn: VoiceTurn) => turn.parts.map(part => part.type === "text" ? part.text : part.transcript?.text ?? "").join("\n");
const clipIds = (turn: VoiceTurn) => turn.parts.map(part => part.type === "voice" ? `${part.index}:${part.sha256}` : "").join();

/** A sent user message with a WAV attachment, judged by its shape alone. The branch read checks everything else. */
function voiceSend(event: unknown) {
	const message = (event as { message?: Record<string, unknown> } | undefined)?.message;
	const content = message?.content;
	return message?.role === "user" && !message.synthetic && !message.parentIrc && message.attribution !== "agent"
		&& Array.isArray(content) && content.some(block => block?.type === "audio" && block.mimeType === "audio/wav"
			&& typeof block.sourcePath === "string");
}

function row(turn: VoiceTurn) {
	const notes = turn.parts.filter(part => part.type === "voice").length;
	const missing = turn.parts.filter(part => part.type === "voice" && !part.transcript).length;
	const said = line(words(turn));
	const excerpt = !said ? "(no words yet)" : said.length > EXCERPT ? `${said.slice(0, EXCERPT - 1)}…` : said;
	return `${excerpt} · ${notes === 1 ? "1 voice note" : `${notes} voice notes`}${missing ? ` · ${missing} without transcript` : ""}`;
}

/**
 * The whole message in order. Each note shows the start of its SHA-256, which also ends its WAV's name.
 * A line's first character tells where it came from: `> ` opens every line of a machine transcript,
 * two spaces open every typed line, and anything else is Native Voice's own label.
 */
function render(turn: VoiceTurn, enabled: boolean) {
	let notes = 0;
	const blocks = turn.parts.map(part => {
		if (part.type === "text") return printable(part.text).trim() && quote(part.text, "  ");
		const id = `Voice note ${++notes} · ${part.sha256.slice(0, 16)}`;
		const { transcript } = part;
		if (!transcript) return `[${id} · transcript unavailable]`;
		return `[${id} · unverified machine transcript (${line(`${transcript.model}, ${transcript.language}`)})]\n`
			+ quote(transcript.text, "> ");
	}).filter(Boolean);
	if (turn.parts.some(part => part.type === "voice" && !part.transcript)) {
		blocks.push(enabled ? "/voice retry tries the missing notes again." : "Transcription is off. /voice help shows the setup.");
	}
	return [`Sent message · entry ${line(turn.entryId)}`, ...blocks].join("\n");
}

const when = (timestamp: string) => {
	const time = Date.parse(timestamp);
	return Number.isFinite(time) ? `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC` : "no time saved";
};

function renderHit(hit: VoiceHit) {
	return [
		`Chat ${line(hit.sessionId)} · entry ${line(hit.entryId)} · ${when(hit.timestamp)}`,
		"Sent message, with unverified machine transcripts:",
		quote(hit.turn, "  "),
		...(hit.reply?.trim() ? ["Next reply:", quote(hit.reply, "  ")] : ["No reply is saved for this message."]),
	].join("\n");
}

/**
 * Keeps machine transcripts of sent voice notes in step with the main chat's active branch.
 * Hooks and finished transcripts only note what happened. The branch read runs later on a timer, never on a
 * recording or attachment. `agentView` tells whether the TUI currently shows another agent instead of the main chat.
 * `append` saves one transcript at the end of the active branch, where the model never sees it.
 */
export function followVoice(transcriber: Transcriber, agentView: () => boolean,
	append: (data: TranscriptEntry) => void, saved: () => void, refreshWords: () => void) {
	let pending: { ctx: ExtensionContext; queue: boolean; clear(): void } | undefined;
	/** The chat to read when a transcript is ready. Unset between sessions, so a late worker writes nowhere. */
	let chat: ExtensionContext | undefined;
	let unsettled = false;

	const follows = (ctx: ExtensionContext) =>
		transcriber.enabled && ctx.mode === "tui" && ctx.hasUI && ctx.agent?.kind !== "sub";

	// Transcripts are private and a retry starts work: only the main chat's own TUI, whatever the model.
	function mainView(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || !ctx.hasUI || ctx.agent?.kind === "sub") {
			ctx.ui.notify("Voice transcripts need the main chat in interactive OMP.", "warning");
		} else if (agentView()) {
			ctx.ui.notify("Return to the main chat for voice transcripts.", "warning");
		} else return true;
		return false;
	}

	/** The queue's line and, for the main chat, what its branch holds. A note with a saved transcript leaves the queue. */
	function status(ctx: ExtensionContext) {
		const queue = line(transcriber.status());
		if (!follows(ctx) || agentView()) return queue;
		try {
			const { saved, total } = countSaved(ctx.sessionManager.getBranch());
			return total ? `${queue} Transcripts saved in this branch: ${saved} of ${total}.` : queue;
		} catch {
			return queue;
		}
	}

	/**
	 * Saves the finished transcripts this branch lacks and returns the branch with them. Read and write share one
	 * tick, so the branch cannot move in between. Only the branch tells what is saved: a repeated trigger, a
	 * restart or a return to this branch adds nothing twice, and a failed write is tried again on the next read.
	 */
	function save({ sessionManager }: ExtensionContext) {
		const branch = sessionManager.getBranch();
		const unsaved = unsavedTranscripts(branch);
		if (!unsaved.length) return branch;
		try {
			for (const data of unsaved) append(data);
		} catch {}
		// Even a failed append can leave a usable private transcript. The index checks the sent clip again.
		saved();
		return sessionManager.getBranch();
	}

	// One read for a burst of events, through the newest context. The queue already knows of a transcript it finished.
	function later(ctx: ExtensionContext, queue = true) {
		if (!follows(ctx)) return;
		chat = ctx;
		if (pending) {
			pending.ctx = ctx;
			pending.queue ||= queue;
			return;
		}
		const read = { ctx, queue, clear() {} };
		const timer = ctx.setTimeout(() => {
			if (pending !== read) return;
			pending = undefined;
			try {
				const branch = save(read.ctx);
				if (read.queue) transcriber.reconcile(branch);
			} catch {}
		}, SETTLE_MS);
		read.clear = () => ctx.clearTimer(timer);
		pending = read;
	}

	function forget() {
		const read = pending;
		pending = undefined;
		chat = undefined;
		unsettled = false;
		try {
			read?.clear();
		} finally {
			if (transcriber.enabled) transcriber.stop();
		}
	}

	// A transcript problem must never disturb the chat.
	const soft = <A extends unknown[]>(hook: (...args: A) => void) => (...args: A) => {
		try {
			hook(...args);
		} catch {}
	};

	// The signal names no note: whatever finished, only what the active branch then holds is saved.
	transcriber.setOnReady?.(soft(() => {
		if (chat) later(chat, false);
	}));

	return {
		/** A session starts, resumes or replaces the previous one. Nothing from before carries over. */
		start: soft((ctx: ExtensionContext) => {
			forget();
			later(ctx);
		}),
		// A leaf move may only reach disk with the next turn, even if that turn contains no audio.
		moved: soft((ctx: ExtensionContext) => {
			unsettled = true;
			later(ctx);
		}),
		/** A repeated clip can have a saved transcript even with the local recognizer off. */
		sent: soft((event: unknown, ctx: ExtensionContext) => {
			if (!voiceSend(event)) return;
			unsettled = true;
			// The same clip may already have words even when no recognition job is needed.
			refreshWords();
			later(ctx);
		}),
		/** turn_end or agent_end: by now OMP has saved the voice note. */
		settled: soft((ctx: ExtensionContext) => {
			if (!unsettled) return;
			unsettled = false;
			saved();
			later(ctx);
		}),
		/** Before a switch, on clear or shutdown. Stops work and drops the context. */
		forget: soft(forget),
		status,
		mainView,

		/** The caller makes sure no recording is running: a retry starts the worker. */
		retry(ctx: ExtensionContext) {
			if (!mainView(ctx)) return;
			if (transcriber.enabled) {
				chat = ctx;
				transcriber.reconcile(save(ctx), true);
			}
			ctx.ui.notify(status(ctx), "info");
		},

		/**
		 * This branch's voice notes, newest first. What was said or typed appears only in dialogs: OMP shows
		 * notifications in the chat's scrollback. Not private in a shared session: OMP can mirror `select` and
		 * `editor` dialogs to collaboration guests, who then see the list and the chosen note. Never writes to
		 * the chat or the draft.
		 */
		async transcripts(ctx: ExtensionContext, query: string) {
			if (!mainView(ctx)) return;
			const session = ctx.sessionManager.getSessionId();
			const turns = voiceTurns(ctx.sessionManager.getBranch()).reverse();
			if (!turns.length) return ctx.ui.notify("No sent voice notes on this branch.", "info");
			const needle = query.toLowerCase();
			const found = turns.filter(turn => words(turn).toLowerCase().includes(needle));
			if (!found.length) return ctx.ui.notify("No voice note on this branch contains that text.", "info");
			const rows = found.map((turn, index) => `${index + 1}. ${row(turn)}`);
			// OMP also reports a dialog's title to the terminal, so the query does not belong in it.
			const title = query ? "Matching voice notes on this branch" : "Voice notes on this branch";
			const selected = await ctx.ui.select(title, rows);
			const chosen = selected === undefined ? undefined : found[rows.indexOf(selected)];
			// Focus can move to another agent while the list is open. Its view must not show this chat's notes.
			if (!chosen || !mainView(ctx)) return;
			// The branch can move too. Show the note only if it is still there, with fresh transcripts.
			let fresh: VoiceTurn | undefined;
			try {
				if (ctx.sessionManager.getSessionId() === session) {
					fresh = voiceTurns(ctx.sessionManager.getBranch()).find(turn => turn.entryId === chosen.entryId);
				}
			} catch {}
			if (!fresh || clipIds(fresh) !== clipIds(chosen)) {
				return ctx.ui.notify("This branch changed. Run /voice transcripts again.", "warning");
			}
			// An editor dialog scrolls and closes with Esc. Whatever is typed into it is dropped.
			await ctx.ui.editor("Voice transcript · view only · Esc to close", render(fresh, transcriber.enabled));
		},
	};
}

/**
 * Rows of at most `width` cells. A line with characters that can be two cells wide gets half as many of them.
 * The rest of a long quoted line keeps its indent, so it cannot pass for a label either.
 */
function wrap(text: string, width: number) {
	return text.split("\n").flatMap(source => {
		const mark = source.startsWith("  ") ? "  " : "";
		const wide = /[\u1100-\u1fff\u2300-\u{10ffff}]/u.test(source);
		const most = Math.max(1, Math.floor((width - mark.length) / (wide ? 2 : 1)));
		const rows = source.slice(mark.length).match(new RegExp(`.{1,${most}}(?:\\s|$)|.{1,${most}}`, "gu"));
		return (rows ?? [""]).map(row => mark + row);
	});
}

/** A full-screen page of plain text that scrolls and takes no other input. `closes` tells which raw key ends it. */
function pager(text: string, height: () => number, closes: (raw: string) => boolean, close: () => void) {
	let top = 0;
	let last = 0;
	return {
		render(width: number) {
			const page = Math.max(1, height() - 4);
			const rows = wrap(text, width);
			last = Math.max(0, rows.length - page);
			top = Math.min(top, last);
			return ["Voice note · view only", "", ...rows.slice(top, top + page), "", "↑ ↓ PgUp PgDn scroll · Esc closes"];
		},
		handleInput(raw: string) {
			if (closes(raw)) return close();
			const [, code, end] = /^\x1b[[O](?:(\d+)(?:;[\d:]+)?)?([AB~])$/.exec(raw) ?? [];
			const page = Math.max(1, height() - 5);
			const step = end === "A" ? -1 : end === "B" ? 1 : code === "5" ? -page : code === "6" ? page : 0;
			top = Math.max(0, Math.min(last, top + step));
		},
	};
}

/**
 * The private view of `/voice search`. It needs no transcription setup and writes nothing to the chat or the draft.
 * Matches appear on this screen only: OMP mirrors `select` and `editor` dialogs to the guests of a shared session,
 * but not `searchSelect` and `custom`. `ready` tells whether the main chat can show a dialog now, and tells the user
 * if it cannot. `closes` tells which raw key ends the view of one match.
 */
export function voiceSearchDialog(search: VoiceSearch, ready: (ctx: ExtensionContext) => boolean,
	closes: (raw: string) => boolean) {
	let running: AbortController | undefined;

	/** Before a switch, on clear or shutdown. Stops the search and closes its dialog without a word. */
	function forget() {
		running?.abort();
		running = undefined;
	}

	async function show(ctx: ExtensionContext, query: string, allProjects: boolean, signal: AbortSignal) {
		const { ui, sessionManager } = ctx;
		const session = sessionManager.getSessionId();
		const project = sessionManager.getCwd();
		// Chat, project, focus or microphone can change during every wait.
		const unchanged = () => {
			if (signal.aborted || !ready(ctx)) return false;
			if (sessionManager.getSessionId() === session && sessionManager.getCwd() === project) return true;
			ui.notify("The chat changed. Run /voice search again.", "warning");
			return false;
		};

		const { hits, skipped } = await search(ctx, query, { allProjects, limit: MAX_ROWS, signal });
		if (!unchanged()) return;
		const scope = allProjects ? "all projects" : "this project";
		const unread = skipped ? `${skipped === 1 ? "1 chat" : `${skipped} chats`} could not be read` : "";
		if (!hits.length) return ui.notify(`No match in the voice notes of ${scope}.${unread && ` ${unread}.`}`, "info");
		const items = hits.map((value, index) => ({
			value,
			label: `${index + 1}. ${when(value.timestamp)}${value.sessionId === session ? " · this chat" : ""} · ${line(value.excerpt)}`,
		}));
		// OMP also reports a dialog's title to the terminal, so neither the query nor a match belongs in it.
		const title = [`Matching voice notes in ${scope}`, hits.length === MAX_ROWS && `first ${MAX_ROWS}`, unread];
		const chosen = await ui.searchSelect!(title.filter(Boolean).join(" · "), {
			noun: "voice notes",
			placeholder: "Filter these matches",
			debounceMs: 0,
			search: async typed => ({ items: items.filter(item => item.label.toLowerCase().includes(typed.toLowerCase())) }),
		}, { signal });
		if (!chosen || !unchanged()) return;

		// The saved chat can change while the list is open. Read the chosen message again before showing it.
		const { sessionId, entryId } = chosen;
		const again = await search(ctx, query, { allProjects, limit: 1, signal, sessionId, entryId });
		if (!unchanged()) return;
		const fresh = again.hits.find(hit => hit.sessionId === sessionId && hit.entryId === entryId);
		if (!fresh) return ui.notify("That voice note changed. Run /voice search again.", "warning");
		await ui.custom<void>((screen, _theme, _keys, done) => pager(renderHit(fresh), () => screen.size().rows, closes, done),
			{ overlay: true, fullscreen: true, signal });
	}

	return {
		forget,
		async open(ctx: ExtensionContext, query: string, allProjects: boolean) {
			if (!ready(ctx)) return;
			if (!query || query.length > MAX_QUERY) {
				return ctx.ui.notify(`Use /voice search [--all] with 1 to ${MAX_QUERY} characters to find.`, "info");
			}
			if (!ctx.ui.searchSelect) return ctx.ui.notify("Voice search needs a newer OMP.", "warning");
			forget();
			const { signal } = running = new AbortController();
			try {
				await show(ctx, query, allProjects, signal);
			} catch (error) {
				// The user left the chat or started another search. That is no error.
				if (!signal.aborted) throw error;
			}
		},
	};
}
