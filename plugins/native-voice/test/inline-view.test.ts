import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import type { ExtensionContext, InteractiveMode } from "@oh-my-pi/pi-coding-agent";
import { installInlineView } from "../src/inline-view.ts";
import { TRANSCRIPT_ENTRY } from "../src/transcripts.ts";

const setting = process.env.OMP_NATIVE_VOICE_INLINE;
before(() => { delete process.env.OMP_NATIVE_VOICE_INLINE; });
after(() => {
	if (setting === undefined) delete process.env.OMP_NATIVE_VOICE_INLINE;
	else process.env.OMP_NATIVE_VOICE_INLINE = setting;
});

type Message = { role: string; content: unknown[]; richText?: unknown[]; timestamp: number };
type Entry = { type: string; id: string; parentId: string | null; message?: Message };

/** Every spoken word of these tests. Nothing typed has one of them. */
const SPOKEN = ["cobalt", "lantern", "harbor"];
const digest = (clip: number) => createHash("sha256").update(`synthetic clip ${clip}`).digest("hex");

/** A session tree as OMP keeps it. New entries follow the leaf. */
class Chat {
	id = "main";
	leaf: string | null = null;
	entries = new Map<string, Entry>();
	/** How often the view asked for the branch. */
	reads = 0;
	fails = false;

	getSessionId() { return this.id; }
	getLeafId() { return this.leaf; }
	getEntry(id: string) { return this.entries.get(id); }
	getBranch() {
		this.reads++;
		if (this.fails) throw new Error("synthetic read failure");
		return this.path();
	}

	path() {
		const path: Entry[] = [];
		for (let entry = this.entries.get(this.leaf ?? ""); entry; entry = this.entries.get(entry.parentId ?? "")) path.unshift(entry);
		return path;
	}
	messages() { return this.path().flatMap(({ message }) => message ? [message] : []); }

	add(entry: object) {
		const id = `e${this.entries.size + 1}`;
		this.entries.set(id, { type: "message", ...entry, id, parentId: this.leaf });
		this.leaf = id;
		return id;
	}
	/** A sent message with a typed word and a voice note, which nothing may change. */
	note(clip: number) {
		const link = `/synthetic/omp-native-voice/recordings/main/2026-01-02T03-04-05-00${clip}Z-${digest(clip).slice(0, 16)}.wav`;
		return this.add({ message: Object.freeze({
			role: "user", timestamp: 1767323045000 + this.entries.size,
			content: [
				{ type: "text", text: "Typed " },
				{ type: "audio", mimeType: "audio/wav", data: `blob:sha256:${digest(clip)}`, sourcePath: link, durationSeconds: 1 },
			],
			richText: ["Typed ", { type: "audio", n: 1, duration: 1, link }],
		}) });
	}
	reply() {
		return this.add({ message: {
			role: "assistant", timestamp: 1767323045000 + this.entries.size, content: [{ type: "text", text: "Noted." }],
		} });
	}
	/** The saved transcript of the note in this message. */
	says(entryId: string, clip: number, text: string) {
		return this.add({ type: "custom", customType: TRANSCRIPT_ENTRY, data: { entryId, index: 1, transcript: {
			version: 1, sha256: digest(clip), kind: "machine", engine: "openvino-whisper", model: "synthetic",
			language: "en", createdAt: "2026-01-02T03:05:00.000Z", text,
		} } });
	}
}

/** The parts of OMP's InteractiveMode that the view uses. Like there, a call with another receiver fails. */
class Mode {
	#draws = 0;
	screen: Message[] = [];
	rebuilds = 0;
	initialChatRendered = true;
	focusedAgentId: string | undefined;
	collabGuest: object | undefined;
	optimisticUserMessageSignature: string | undefined;
	session = { isStreaming: false, isBashRunning: false };
	viewSession: object = this.session;
	transcriptBlocks = new WeakMap<object, object>();
	sessionManager: Chat;
	constructor(chat: Chat) { this.sessionManager = chat; }

	presentMessage(message: Message, options?: object) {
		this.#draws++;
		this.screen.push(message);
		return { message, options };
	}
	rebuildChatFromMessages() {
		this.rebuilds++;
		this.replay();
	}
	/** OMP draws the chat by itself: a resume, a rewind or a changed setting. */
	replay(messages = this.sessionManager.messages()) {
		this.screen = [];
		this.transcriptBlocks = new WeakMap();
		for (const message of messages) this.transcriptBlocks.set(message, this.presentMessage(message));
	}
	/** The spoken words inside each prompt on screen. */
	said() {
		return this.screen.filter(message => message.role === "user")
			.map(message => SPOKEN.filter(word => JSON.stringify(message.richText).includes(word)).join(" "));
	}
}

function fixture(chat = new Chat(), mode = new Mode(chat)) {
	const timers = new Map<number, { run(): void; ms: number }>();
	let count = 0;
	const ctx = {
		agent: { kind: "main" }, mode: "tui", hasUI: true, sessionManager: chat,
		setTimeout(run: () => void, ms: number) { timers.set(++count, { run, ms }); return count; },
		clearTimer(timer: number) { timers.delete(timer); },
	};
	const install = () => installInlineView(mode as unknown as InteractiveMode, ctx as unknown as ExtensionContext);
	return {
		chat, mode, ctx, timers, install,
		view() {
			const view = install();
			assert.ok(view);
			return view;
		},
		/** Runs the timers that are waiting now, not those they start. */
		flush() {
			for (const [timer, { run }] of [...timers]) {
				timers.delete(timer);
				run();
			}
		},
	};
}

/** One note with its transcript, in a chat that OMP has drawn without the plugin. */
function spoken() {
	const f = fixture();
	const note = f.chat.note(1);
	const reply = f.chat.reply();
	const transcript = f.chat.says(note, 1, "cobalt");
	f.mode.replay();
	return { ...f, note, reply, transcript };
}

const stock = Mode.prototype.presentMessage;
const untouched = (mode: Mode) => {
	assert.ok(!Object.hasOwn(mode, "presentMessage"));
	assert.equal(mode.presentMessage, stock);
};

test("a new transcript appears inside its own prompt, and nowhere but on screen", () => {
	const { chat, mode, timers, flush, view: open } = fixture();
	const first = chat.note(1);
	chat.reply();
	chat.note(2);
	mode.replay();
	const view = open();
	view.refresh();
	flush();
	assert.equal(mode.rebuilds, 0);

	const sent = structuredClone(chat.messages());
	chat.says(first, 1, "cobalt");
	view.refresh();
	flush();
	assert.deepEqual(mode.said(), ["cobalt", ""]);
	assert.equal(mode.rebuilds, 1);
	assert.equal(timers.size, 0);
	assert.deepEqual(chat.messages(), sent);
	const [prompt, ...others] = chat.messages();
	assert.notEqual(mode.screen[0], prompt);
	assert.deepEqual({ ...mode.screen[0], richText: prompt.richText }, prompt);
	// Everything else is drawn from OMP's own objects.
	others.forEach((message, index) => assert.equal(mode.screen[index + 1], message));
	assert.equal(Mode.prototype.presentMessage, stock);

	const options = { live: false };
	const block = mode.presentMessage(prompt, options);
	assert.equal(block.message, mode.screen[0]);
	assert.equal(block.options, options);
});

test("a resumed chat has its words in OMP's first draw, without a second one", () => {
	for (const compacted of [false, true]) {
		const { chat, mode, timers, flush, view: open } = fixture();
		chat.says(chat.note(1), 1, "cobalt");
		chat.says(chat.note(2), 2, "lantern");
		mode.initialChatRendered = false;
		open().refresh();
		// OMP can keep compacted history out of view.
		mode.replay(chat.messages().slice(compacted ? 1 : 0));
		assert.deepEqual(mode.said(), compacted ? ["lantern"] : ["cobalt", "lantern"]);
		mode.initialChatRendered = true;
		flush();
		assert.equal(mode.rebuilds, 0);
		assert.equal(timers.size, 0);
	}
});

test("a prompt that OMP still shows through its own temporary object gets its words", () => {
	const { chat, mode, flush, view: open } = fixture();
	const view = open();
	view.refresh();
	flush();
	const note = chat.note(1);
	mode.presentMessage({ ...chat.messages()[0], content: [] });
	view.refresh();
	flush();
	assert.equal(mode.rebuilds, 0);
	chat.says(note, 1, "cobalt");
	view.refresh();
	flush();
	assert.deepEqual(mode.said(), ["cobalt"]);
	assert.equal(mode.rebuilds, 1);
});

test("a burst of events shares one read, and only new words redraw the chat", () => {
	const { chat, mode, note, timers, flush, view: open } = spoken();
	const view = open();
	view.refresh();
	assert.equal(chat.reads, 1);
	view.refresh();
	view.refresh();
	assert.equal(timers.size, 1);
	assert.equal(chat.reads, 1);
	assert.equal(mode.rebuilds, 0);
	flush();
	assert.equal(chat.reads, 2);
	assert.equal(mode.rebuilds, 1);
	const [shown] = mode.screen;
	for (let i = 0; i < 3; i++) {
		chat.reply();
		view.refresh();
		flush();
	}
	assert.equal(mode.rebuilds, 1);
	// OMP tells prompts apart by object. A redraw with the same words uses the same copy.
	mode.replay();
	assert.equal(mode.screen[0], shown);
	chat.says(note, 1, "harbor");
	view.refresh();
	flush();
	assert.deepEqual(mode.said(), ["harbor"]);
	assert.equal(mode.rebuilds, 2);
});

test("replies and tool results after the transcript keep the words in every later draw, without a read", () => {
	const { chat, mode, flush, view: open } = spoken();
	const view = open();
	view.refresh();
	flush();
	const { reads } = chat;
	for (let i = 0; i < 3; i++) {
		chat.reply();
		chat.add({ message: { role: "toolResult", content: [], timestamp: i } });
		mode.replay();
		assert.deepEqual(mode.said(), ["cobalt"]);
	}
	assert.equal(chat.reads, reads);
});

test("a rewind hides the words of the branch it left, also before the next refresh", () => {
	const { chat, mode, reply, transcript, flush, view: open } = spoken();
	const view = open();
	view.refresh();
	flush();
	assert.deepEqual(mode.said(), ["cobalt"]);

	chat.leaf = reply;
	const sibling = chat.reply();
	mode.replay();
	assert.deepEqual(mode.said(), [""]);
	view.refresh();
	flush();
	assert.equal(mode.rebuilds, 1);

	// OMP announces a rewind first and draws it then.
	chat.leaf = transcript;
	view.refresh();
	mode.replay();
	assert.deepEqual(mode.said(), ["cobalt"]);
	flush();
	assert.equal(mode.rebuilds, 1);

	// It can also cut the chat in place, without a draw.
	chat.leaf = sibling;
	view.refresh();
	flush();
	assert.deepEqual(mode.said(), [""]);
	assert.equal(mode.rebuilds, 2);
	chat.leaf = null;
	mode.replay();
	view.refresh();
	flush();
	assert.deepEqual(mode.screen, []);
	assert.equal(mode.rebuilds, 2);
});

test("another session with the same entry IDs shows no words of this one", () => {
	const { chat, mode, flush, view: open } = spoken();
	open().refresh();
	flush();
	chat.id = "other";
	mode.replay();
	assert.deepEqual(mode.said(), [""]);
	chat.id = "main";
	mode.sessionManager = new Chat();
	mode.replay(chat.messages());
	assert.deepEqual(mode.said(), [""]);
});

test("another agent's view is left alone, and the return redraws even if the words are the same", () => {
	const { chat, mode, timers, flush, view: open } = spoken();
	const view = open();
	const focus = (agent?: string) => {
		mode.focusedAgentId = agent;
		mode.viewSession = agent ? {} : mode.session;
	};
	// The view moves between the event and the read.
	view.refresh();
	focus("agent");
	flush();
	assert.equal(mode.rebuilds, 0);
	for (const rebuilds of [1, 2]) {
		focus("agent");
		const { reads } = chat;
		view.refresh();
		assert.equal(timers.size, 0);
		assert.equal(chat.reads, reads);
		mode.replay();
		assert.deepEqual(mode.said(), [""]);
		focus();
		view.refresh();
		flush();
		assert.deepEqual(mode.said(), ["cobalt"]);
		assert.equal(mode.rebuilds, rebuilds);
	}
});

test("a redraw waits while OMP is busy, for a limited time and without a read", () => {
	const states: Record<string, (mode: Mode, busy: boolean) => void> = {
		"replay in progress": (mode, busy) => { mode.initialChatRendered = !busy; },
		"prompt on its way": (mode, busy) => { mode.optimisticUserMessageSignature = busy ? "Typed" : undefined; },
		"shell command": (mode, busy) => { mode.session.isBashRunning = busy; },
		"guest of another chat": (mode, busy) => { mode.collabGuest = busy ? {} : undefined; },
	};
	for (const [name, set] of Object.entries(states)) {
		const { chat, mode, timers, flush, view: open } = spoken();
		const view = open();
		set(mode, true);
		view.refresh();
		const { reads } = chat;
		const waits: number[] = [];
		while (timers.size) {
			assert.equal(timers.size, 1, name);
			waits.push(...[...timers.values()].map(({ ms }) => ms));
			flush();
			assert.ok(waits.length < 20, name);
		}
		waits.slice(1).forEach((ms, index) => assert.equal(ms, waits[index] * 2, name));
		assert.equal(mode.rebuilds, 0, name);
		assert.equal(chat.reads, reads, name);

		view.refresh();
		flush();
		set(mode, false);
		flush();
		assert.equal(mode.rebuilds, 1, name);
		assert.deepEqual(mode.said(), ["cobalt"], name);
		assert.equal(timers.size, 0, name);
	}
	// The agent's own commands do not stop a redraw: OMP keeps a reply that is still streaming.
	const { mode, flush, view: open } = spoken();
	Object.assign(mode.session, { isStreaming: true, isBashRunning: true });
	open().refresh();
	flush();
	assert.equal(mode.rebuilds, 1);
});

test("a guest never sees the words of the local chat", () => {
	const { mode, flush, view: open } = spoken();
	open().refresh();
	flush();
	mode.collabGuest = {};
	mode.replay();
	assert.deepEqual(mode.said(), [""]);
});

test("detach restores OMP's method and stops all work", () => {
	const { chat, mode, timers, view: open } = spoken();
	const view = open();
	assert.notEqual(mode.presentMessage, stock);
	view.refresh();
	const [late] = timers.values();
	const { reads } = chat;
	view.detach();
	untouched(mode);
	assert.equal(timers.size, 0);
	late.run();
	view.refresh();
	view.detach();
	assert.equal(timers.size, 0);
	assert.equal(chat.reads, reads);
	assert.equal(mode.rebuilds, 0);
	mode.replay();
	assert.deepEqual(mode.said(), [""]);
});

test("detach respects other wrappers below and above it", () => {
	const { mode, flush, view: open } = spoken();
	let calls = 0;
	const wrapper = (inner: Mode["presentMessage"]): Mode["presentMessage"] => function (this: Mode, ...args) {
		calls++;
		return inner.apply(this, args);
	};
	Object.defineProperty(mode, "presentMessage", {
		configurable: true, enumerable: true, writable: false, value: wrapper(stock),
	});
	const below = Object.getOwnPropertyDescriptor(mode, "presentMessage");
	open().detach();
	assert.deepEqual(Object.getOwnPropertyDescriptor(mode, "presentMessage"), below);

	const view = open();
	const above = wrapper(mode.presentMessage);
	mode.presentMessage = above;
	view.refresh();
	flush();
	assert.deepEqual(mode.said(), ["cobalt"]);
	view.detach();
	assert.equal(mode.presentMessage, above);
	calls = 0;
	mode.replay();
	assert.deepEqual(mode.said(), [""]);
	assert.equal(calls, 2 * mode.screen.length);
});

test("a second install takes the place of the first", () => {
	const f = spoken();
	const first = f.view();
	first.refresh();
	f.flush();
	const second = f.view();
	first.refresh();
	assert.equal(f.timers.size, 0);
	second.refresh();
	f.flush();
	// The words are already on screen, once.
	assert.equal(f.mode.rebuilds, 1);
	f.mode.replay();
	assert.equal(JSON.stringify(f.mode.screen[0].richText).split("cobalt").length, 2);
	first.detach();
	assert.deepEqual(f.mode.said(), ["cobalt"]);
	second.detach();
	untouched(f.mode);
});

test("each mode shows only its own chat", () => {
	const one = spoken();
	const two = fixture();
	two.chat.says(two.chat.note(1), 1, "lantern");
	two.mode.replay();
	one.view().refresh();
	two.view().refresh();
	one.flush();
	assert.deepEqual([one.mode.said(), two.mode.said()], [["cobalt"], [""]]);
	two.flush();
	assert.deepEqual([one.mode.said(), two.mode.said()], [["cobalt"], ["lantern"]]);
	// Not even a borrowed method adds the words of its own mode.
	const block = one.mode.presentMessage.call(two.mode, one.chat.messages()[0]);
	assert.equal(block.message, one.chat.messages()[0]);
	untouched(new Mode(new Chat()));
});

test("a failed read keeps the screen as it is, and the next refresh recovers", () => {
	const { chat, mode, note, timers, flush, view: open } = spoken();
	const view = open();
	chat.fails = true;
	view.refresh();
	flush();
	assert.deepEqual(mode.said(), [""]);
	chat.fails = false;
	view.refresh();
	flush();
	assert.deepEqual(mode.said(), ["cobalt"]);

	chat.says(note, 1, "lantern");
	chat.fails = true;
	view.refresh();
	flush();
	assert.equal(timers.size, 0);
	assert.equal(mode.rebuilds, 1);
	mode.replay();
	assert.deepEqual(mode.said(), ["cobalt"]);
	chat.fails = false;
	view.refresh();
	flush();
	assert.deepEqual(mode.said(), ["lantern"]);
	assert.equal(mode.rebuilds, 2);
});

test("a draw that fails with the words falls back to OMP's own", () => {
	class Picky extends Mode {
		override presentMessage(message: Message, options?: object) {
			if (!this.sessionManager.messages().includes(message)) throw new Error("synthetic draw failure");
			return super.presentMessage(message, options);
		}
	}
	const chat = new Chat();
	const note = chat.note(1);
	chat.reply();
	chat.says(note, 1, "cobalt");
	const { mode, timers, flush, view: open } = fixture(chat, new Picky(chat));
	mode.replay();
	const view = open();
	view.refresh();
	flush();
	assert.deepEqual(mode.screen, chat.messages());
	assert.equal(mode.presentMessage, Picky.prototype.presentMessage);
	view.refresh();
	assert.equal(timers.size, 0);

	// An error of OMP's own drawing is still OMP's to handle.
	class Broken extends Mode {
		override presentMessage(): never { throw new Error("synthetic host failure"); }
	}
	const broken = fixture(chat, new Broken(chat));
	broken.view();
	assert.throws(() => broken.mode.presentMessage(chat.messages()[0]), /synthetic host failure/);
});

test("a failed rebuild leaves a chat that OMP drew alone", () => {
	class Fragile extends Mode {
		override rebuildChatFromMessages() {
			super.rebuildChatFromMessages();
			if (this.rebuilds === 1) throw new Error("synthetic rebuild failure");
		}
	}
	const chat = new Chat();
	chat.says(chat.note(1), 1, "cobalt");
	const { mode, timers, flush, view: open } = fixture(chat, new Fragile(chat));
	mode.replay();
	const view = open();
	view.refresh();
	flush();
	assert.equal(mode.rebuilds, 2);
	assert.deepEqual(mode.said(), [""]);
	untouched(mode);
	view.refresh();
	assert.equal(timers.size, 0);
});

test("an unknown interface or the off switch leaves the mode untouched", () => {
	const shapes: ((parts: { chat: Chat; mode: Mode; ctx: object }) => void)[] = [
		({ mode }) => Object.assign(mode, { presentMessage: undefined }),
		({ mode }) => Object.assign(mode, { rebuildChatFromMessages: undefined }),
		({ mode }) => { mode.sessionManager = new Chat(); },
		({ mode }) => { Object.freeze(mode); },
		({ ctx }) => Object.assign(ctx, { sessionManager: undefined }),
		({ ctx }) => Object.assign(ctx, { setTimeout: undefined }),
		({ ctx }) => Object.assign(ctx, { agent: { kind: "sub" } }),
		({ ctx }) => Object.assign(ctx, { mode: "rpc" }),
		({ ctx }) => Object.assign(ctx, { hasUI: false }),
		({ ctx }) => Object.assign(ctx, { agent: undefined }),
		({ chat }) => Object.assign(chat, { getEntry: undefined }),
	];
	for (const [index, change] of shapes.entries()) {
		const f = spoken();
		change(f);
		const own = Object.getOwnPropertyDescriptors(f.mode);
		assert.equal(f.install(), undefined, String(index));
		assert.deepEqual(Object.getOwnPropertyDescriptors(f.mode), own, String(index));
		assert.equal(f.timers.size, 0);
	}
	const f = spoken();
	process.env.OMP_NATIVE_VOICE_INLINE = "0";
	try {
		assert.equal(f.install(), undefined);
	} finally {
		delete process.env.OMP_NATIVE_VOICE_INLINE;
	}
	untouched(f.mode);
	assert.ok(f.install());
});
