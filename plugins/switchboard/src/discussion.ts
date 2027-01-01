import { InputError } from "./meeting.ts";
import { meetingPrompt, whisperPrompt, type Conversation, type ConversationLine } from "./prompts.ts";
import type { View } from "./types.ts";

export type { ConversationLine };

export type DiscussionTurn = {
	promptText: string;
	tools: false;
	dedupeReply: false;
	signal: AbortSignal;
	onTextDelta: (text: string) => void;
};

type Options = {
	run: (options: DiscussionTurn) => Promise<{ replyText: string }>;
	publish: (text: string) => void;
	typing: (active: boolean) => void;
	audit: (through: number, kind?: "private" | "room") => void;
	error: (message: string) => void;
	/** The private thread or its pending reply changed. Never called for room speech. */
	changed?: () => void;
	debounceMs?: number;
	extra?: string;
};

/** `after` counts the room messages this side had when the line was said. */
export type Aside = { after: number; line: ConversationLine };

const SAY = "SAY\n";

// Consent and private memory cover these identities and this topic, independent of display order.
export function audience({ phase, topic, self, members }: View): string | undefined {
	if (phase !== "live" || !members.some(member => member.id === self)) return;
	const recipients = members.map(({ id, human, agent }) => ({ id, human, agent }));
	recipients.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return JSON.stringify({ topic, self, recipients });
}

// The thread is drawn in a terminal, and neither pasted text nor a model reply has passed the room's checks.
export function clean(text: string) {
	return text.replace(/\r\n?/g, "\n").replaceAll("\t", "    ").replace(/[^\S\n ]|[\p{Bidi_Control}\p{Cc}]/gu, c => c === "\n" ? c : " ").trim();
}

/** One chronology of room and private lines, as this side experienced it. */
export function conversation({ topic, self, members, messages }: View, asides: readonly Aside[], guidance?: string): Conversation {
	const names = new Map(members.map(member => [member.id, member]));
	const { human: operator, agent: you } = names.get(self)!;
	const turns: ConversationLine[] = [];
	let next = 0;
	for (const { seq, author, kind, text } of messages) {
		while (next < asides.length && asides[next].after < seq) turns.push(asides[next++].line);
		turns.push({ audience: "room", from: names.get(author)![kind], text });
	}
	turns.push(...asides.slice(next).map(aside => aside.line));
	return { topic, operator, you, people: members.flatMap(member => [member.human, member.agent]), turns, guidance };
}

export type Discussion = {
	/** Let the agent speak in the live room. Whispers never need or grant this. */
	enable(): void;
	/** Withdraw public speech and cancel everything in progress, a private reply included. The thread stays. */
	stop(): void;
	update(view: View): void;
	/** Ask the agent privately. Throws outside a live room, so the caller can keep the text. */
	whisper(text: string): void;
	/** Leave for good: cancel everything and forget the private thread. */
	dispose(): void;
	readonly enabled: boolean;
	readonly privateLines: readonly ConversationLine[];
	/** Ordered public lines and this operator's private thread, for local display only. */
	readonly timeline?: readonly ConversationLine[];
	/** A private reply is on its way. */
	readonly whispering: boolean;
	readonly unread?: number;
	readonly native?: boolean;
	readonly activity?: string;
	readonly activityLog?: readonly string[];
	readPrivate?(): void;
};

export function createDiscussion(options: Options): Discussion {
	let enabled = false;
	let disposed = false;
	/** The latest snapshot, only while the room is live. */
	let room: View | undefined;
	/** The last live audience. It outlives a dropped link, so the private thread does too. */
	let scope: string | undefined;
	let asides: Aside[] = [];
	let seen = 0;
	/** A room contribution has no request yet. */
	let pending = false;
	let timer: NodeJS.Timeout | undefined;
	let draft: AbortController | undefined;
	/** The private request whose answer still counts. */
	let asking: AbortController | undefined;
	let speaking = false;

	function indicate(value: boolean) {
		if (speaking === value) return;
		speaking = value;
		try {
			options.typing(value);
		} catch {
			speaking = false;
			fail();
		}
	}

	function repaint() {
		if (disposed) return;
		try {
			options.changed?.();
		} catch {
			// A display error must neither lose the thread nor end the OMP process.
		}
	}

	function report(message: string) {
		try {
			options.error(message);
		} catch {
			// Reached from timers and settled requests, where an escaping error ends the OMP process.
		}
	}

	function cancel() {
		draft?.abort();
		indicate(false);
	}

	function stop() {
		enabled = false;
		pending = false;
		clearTimeout(timer);
		timer = undefined;
		cancel();
		if (!asking) return;
		asking.abort();
		asking = undefined;
		repaint();
	}

	function fail() {
		if (!enabled) return; // Already stopped: nothing left to revoke or report twice.
		stop();
		report("Discussion stopped: could not complete a valid meeting turn.");
	}

	function request(kind: "private" | "room", signal: AbortSignal, onTextDelta: DiscussionTurn["onTextDelta"]) {
		options.audit(room!.messages.length, kind);
		signal.throwIfAborted();
		const prompt = kind === "private" ? whisperPrompt : meetingPrompt;
		return options.run({
			promptText: prompt(conversation(room!, asides, options.extra)),
			tools: false, dedupeReply: false, signal, onTextDelta,
		});
	}

	async function drain() {
		// A private answer can change what the agent says next, so room speech waits for it.
		if (draft || asking || timer !== undefined || !pending) return;
		pending = false;
		const turn = new AbortController();
		draft = turn;
		const { signal } = turn;
		let prefix = "";
		try {
			const { replyText } = await request("room", signal, text => {
				if (draft !== turn || signal.aborted || prefix.length === SAY.length) return;
				// OMP trims the final reply but streams it untrimmed.
				prefix = (prefix + text).trimStart().slice(0, SAY.length);
				if (prefix === SAY) indicate(true);
			});
			if (signal.aborted || replyText === "PASS") return;
			const speech = replyText.slice(SAY.length).trim();
			if (!replyText.startsWith(SAY) || !speech) return fail();
			// The room rejects tabs. One space each keeps the length, as in the pane's draft.
			options.publish(speech.replaceAll("\t", " "));
		} catch {
			if (!signal.aborted) fail();
		} finally {
			// An aborted provider can still be running. Only settlement frees the slot.
			draft = undefined;
			indicate(false);
			void drain();
		}
	}

	function remember(who: "human" | "agent", text: string) {
		const { self, members, messages } = room!;
		const from = members.find(member => member.id === self)![who];
		asides.push({ after: messages.length, line: { audience: "private", from, text } });
	}

	// The operator waits for this one, so unlike room speech it does not queue behind an aborted provider.
	async function confide() {
		const turn = new AbortController();
		asking = turn;
		repaint();
		let answer = "";
		try {
			answer = clean((await request("private", turn.signal, () => {})).replyText);
		} catch {
			// Reported below, without details, unless nobody waits for the answer anymore.
		}
		if (asking !== turn) return; // Stopped, or superseded by a newer whisper.
		asking = undefined;
		if (answer) remember("agent", answer);
		repaint();
		// The room is not involved, so the agent keeps its permission to speak there.
		if (!answer) report("No private reply. Nothing was posted.");
		void drain();
	}

	function update(view: View) {
		if (disposed) return;
		const next = audience(view);
		const through = view.messages.length;
		const same = room !== undefined && next === scope;
		if (same && through < seen) return; // An older snapshot never rewinds the conversation.
		room = next === undefined ? undefined : view;
		if (!same) {
			seen = through;
			const forget = next !== undefined && next !== scope && asides.length > 0;
			if (forget) asides = [];
			scope = next ?? scope;
			stop();
			if (forget) repaint();
			return;
		}
		if (through <= seen) return;
		const incoming = view.messages.slice(seen);
		seen = through; // Includes messages received before consent. Sequence starts at one.
		if (!enabled) return;
		// A guest's own reply is echoed late: a waiting turn will read it, but it never triggers or delays one.
		if (!incoming.some(m => (m.kind === "human" || m.author !== view.self) && m.text.trim())) return;
		pending = true;
		clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			void drain();
		}, options.debounceMs ?? 500);
		cancel(); // A newer contribution supersedes an unfinished answer.
	}

	return {
		enable() { enabled = room !== undefined; },
		stop,
		update,
		whisper(text) {
			if (!room) throw new InputError("The meeting isn’t live. Your agent did not get this.");
			const body = clean(text);
			if (!body) return;
			asking?.abort();
			// The aside may change what the agent was about to say. Only a new contribution starts another
			// draft; one that has no request yet keeps waiting, and is answered after this whisper.
			cancel();
			remember("human", body);
			void confide();
		},
		dispose() {
			disposed = true;
			stop();
			room = scope = undefined;
			asides = [];
		},
		get enabled() { return enabled; },
		get privateLines() { return asides.map(aside => aside.line); },
		get timeline() { return room ? conversation(room, asides).turns : undefined; },
		get whispering() { return asking !== undefined; },
	};
}
