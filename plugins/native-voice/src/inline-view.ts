import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext, InteractiveMode } from "@oh-my-pi/pi-coding-agent";
import { buildInlineWords, type InlineWords } from "./inline-words.ts";

/**
 * The words of sent voice notes, inside their own messages in the main chat. Only the copy that OMP draws has them.
 * Call `refresh` after anything that can change the words, the branch or the view, also on the return from another
 * agent. `detach` gives OMP its own method back. What is on screen stays until the next redraw.
 */
export type InlineView = { refresh(): void; detach(): void };

type Present = InteractiveMode["presentMessage"];
type Prompt = Extract<Parameters<Present>[0], { role: "user" }>;

/** About one frame. A burst of events shares one read. */
const DELAY_MS = 20;
/** Each wait for OMP is twice as long, up to 41 seconds. After the last one, only a new `refresh` tries again. */
const RETRIES = 11;

/** For each mode: how its screen last showed each prompt, and how to take the current view off. */
const views = new WeakMap<object, { screen: WeakMap<object, Prompt>; detach(): void }>();

/**
 * OMP has no public way to add text to a sent message. This wraps `presentMessage` on this one mode, never on its
 * prototype. Undefined, with the mode untouched, if the feature is off or OMP's private interface changed.
 */
export function installInlineView(mode: InteractiveMode, ctx: ExtensionContext): InlineView | undefined {
	if (process.env.OMP_NATIVE_VOICE_INLINE === "0") return;
	try {
		const { sessionManager } = ctx;
		if (!ctx.hasUI || ctx.mode !== "tui" || ctx.agent?.kind !== "main" || !sessionManager || mode.sessionManager !== sessionManager
			|| ![mode.presentMessage, mode.rebuildChatFromMessages, ctx.setTimeout, ctx.clearTimer, sessionManager.getBranch,
				sessionManager.getEntry, sessionManager.getLeafId, sessionManager.getSessionId].every(fn => typeof fn === "function")) return;
		return wrap(mode, ctx);
	} catch {
		return;
	}
}

function wrap(mode: InteractiveMode, ctx: ExtensionContext): InlineView {
	// Two views on one mode would show the words twice.
	const previous = views.get(mode);
	previous?.detach();
	const screen = previous?.screen ?? new WeakMap<object, Prompt>();
	const own = Object.getOwnPropertyDescriptor(mode, "presentMessage");
	const original = mode.presentMessage;
	let live = true;
	let timer: Timer | undefined;
	let words: InlineWords | undefined;
	/** The chat that `words` was read from, its leaf at that time, and the newest leaf known to follow it. */
	let session: string | undefined;
	let base: string | null = null;
	let tip: string | null = null;
	/** The last leaf found on another branch. */
	let stray: string | null | undefined;

	/** Another agent or another session has the screen. */
	const elsewhere = () => !!mode.focusedAgentId || mode.viewSession !== mode.session
		|| mode.sessionManager !== ctx.sessionManager;

	/**
	 * A redraw now would mix with a replay that is still running, draw a prompt twice that OMP is about to announce,
	 * or drop the output of a running `!` command. A guest's screen shows the host's chat.
	 */
	const busy = () => mode.initialChatRendered === false || !!mode.collabGuest
		|| mode.optimisticUserMessageSignature !== undefined
		|| (!mode.session?.isStreaming && !!(mode.session?.isBashRunning || mode.session?.isEvalRunning));

	/** Whether `words` still belongs to the active branch. New entries after its leaf are fine, a rewind is not. */
	function current() {
		const { sessionManager } = ctx;
		if (!words || sessionManager.getSessionId() !== session) return false;
		const leaf = sessionManager.getLeafId();
		if (leaf === tip) return true;
		if (leaf === stray) return false;
		const seen = new Set<string>();
		for (let id = leaf; id && !seen.has(id); id = sessionManager.getEntry(id)?.parentId ?? null) {
			if (id === tip || id === base) {
				tip = leaf;
				return true;
			}
			seen.add(id);
		}
		stray = leaf;
		return false;
	}

	/** Reads the words of the active branch and returns its prompts. If it throws, nothing has changed. */
	function read() {
		const { sessionManager } = ctx;
		const branch = sessionManager.getBranch();
		const id = sessionManager.getSessionId();
		const leaf = sessionManager.getLeafId();
		const next = buildInlineWords(branch);
		const prompts = branch.flatMap(entry =>
			entry.type === "message" && entry.message?.role === "user" ? [entry.message] : []);
		// The first read. What OMP has yet to draw, or keeps out of view as compacted history, needs no redraw.
		if (!words && typeof mode.transcriptBlocks?.has === "function") {
			for (const prompt of prompts) {
				if (!screen.has(prompt) && !mode.transcriptBlocks.has(prompt)) screen.set(prompt, next.present(prompt));
			}
		}
		words = next;
		session = id;
		base = tip = leaf;
		stray = undefined;
		return prompts;
	}

	/** Redraws the chat only if a prompt would then look different. */
	function draw() {
		const prompts = read();
		// OMP can show a prompt through an object of its own. Without a record, it stands there as sent.
		const outdated = prompts.some(prompt => {
			const before = screen.get(prompt) ?? prompt;
			const after = words?.present(prompt) ?? prompt;
			return before !== after && !isDeepStrictEqual(before.richText, after.richText);
		});
		if (!outdated) return;
		try {
			mode.rebuildChatFromMessages();
		} catch {
			// The chat may be half drawn. Leave it to OMP alone.
			giveUp();
			mode.rebuildChatFromMessages();
		}
		// A prompt that the redraw left out is not on screen. It must not cause a redraw every time.
		for (const prompt of prompts) if (words) screen.set(prompt, words.present(prompt));
	}

	function later(tries = 0) {
		const waiting = timer;
		timer = undefined;
		if (waiting !== undefined) ctx.clearTimer(waiting);
		const token = ctx.setTimeout(() => {
			if (timer !== token) return;
			timer = undefined;
			try {
				if (elsewhere()) return;
				if (!busy()) draw();
				else if (tries < RETRIES) later(tries + 1);
			} catch { /* The chat stays as it is. */ }
		}, DELAY_MS * 2 ** tries);
		timer = token;
	}

	/** Runs for every message OMP draws: no file, no hash and no branch read here. */
	function decorate(message: Prompt) {
		try {
			if (live && words?.size && !elsewhere() && !mode.collabGuest && current()) return words.present(message);
		} catch { /* Draw it as sent. */ }
		return message;
	}

	const present = function (this: InteractiveMode, ...args: Parameters<Present>) {
		const [message, ...rest] = args;
		if (!live || this !== mode || message?.role !== "user") return original.apply(this, args);
		const shown = decorate(message);
		if (shown !== message) {
			try {
				const block = original.apply(this, [shown, ...rest]);
				screen.set(message, shown);
				return block;
			} catch {
				giveUp();
			}
		}
		const block = original.apply(this, args);
		screen.set(message, message);
		return block;
	};

	function detach() {
		if (!live) return;
		live = false;
		words = undefined;
		// If something else wrapped the method after this, this wrapper stays below it and only passes messages on.
		if (Object.getOwnPropertyDescriptor(mode, "presentMessage")?.value === present) {
			if (own) Object.defineProperty(mode, "presentMessage", own);
			else Reflect.deleteProperty(mode, "presentMessage");
		}
		const waiting = timer;
		timer = undefined;
		try {
			if (waiting !== undefined) ctx.clearTimer(waiting);
		} catch { /* It finds no work when it fires. */ }
	}

	/** OMP cannot draw the words. A later install starts without a record of this screen. */
	function giveUp() {
		detach();
		views.delete(mode);
	}

	Object.defineProperty(mode, "presentMessage", {
		configurable: true, enumerable: own?.enumerable ?? false, writable: true, value: present,
	});
	views.set(mode, { screen, detach });
	return {
		refresh() {
			if (!live) return;
			try {
				if (elsewhere()) return;
				// After a resume or a rewind, OMP draws the chat next. With the words read now, once is enough.
				if (!mode.collabGuest && !current()) read();
			} catch { /* The later read tries again. */ }
			try {
				later();
			} catch { /* The words wait for the next refresh or redraw. */ }
		},
		detach,
	};
}
