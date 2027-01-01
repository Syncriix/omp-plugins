import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ConversationLine } from "../src/discussion.ts";
import { createInline, registerTranscript, type Inline } from "../src/inline.ts";
import type { Kit } from "../src/room-ui.ts";
import type { Message, View } from "../src/types.ts";

const north = { id: "a".repeat(32), human: "North", agent: "Aster", humanColor: "mint", agentColor: "lilac" } as const;
const south = { id: "b".repeat(32), human: "South", agent: "Lily" };

type Span = { t: string; s?: string; fg?: string };
type Node = { type: string; props: { children?: unknown; spans?: () => Span[]; label?: Span[]; text?: string } & Record<string, unknown> };
type Seat = { name: string; color: string; to?: Seat };
type Sent = { customType: string; content: string; details?: Seat | { lines: { text: string; by?: Seat }[] } };
type Drawn = string | Node | Drawn[];
type Renderer = (message: Sent, options: { expanded: boolean }, theme: unknown) => Drawn;

/** Every node of a drawing, parents first. Strings, which OMP also draws, stay as they are. */
function nodes(drawn: unknown): (Node | string)[] {
	if (Array.isArray(drawn)) return drawn.flatMap(nodes);
	if (!drawn) return [];
	if (typeof drawn === "string") return [drawn];
	return [drawn as Node, ...nodes((drawn as Node).props.children)];
}
/** The words of a drawing, one entry for each text. */
const words = (drawn: unknown) => nodes(drawn).flatMap(node => {
	const { spans, label, text } = typeof node === "string" ? { text: node } as Node["props"] : node.props;
	const shown = (spans?.() ?? label)?.map(({ t }) => t).join("") ?? text;
	return shown === undefined ? [] : stripVTControlCharacters(shown).replaceAll("\u00a0", " ");
});

/** OMP as this module uses it: a transcript, one widget slot per key, and an agent that can be at work. */
function host({ library = true, native = false } = {}) {
	const sent: Sent[] = [];
	const deliveries = new Set<string>();
	const renderers = new Map<string, Renderer>();
	const widgets = new Map<string, string[] | (() => Drawn)>();
	const state = { session: "session-1", idle: true };
	let landed: (event: { message: unknown }) => void;
	const kit = library ? { jsx: (type: string, props: Node["props"]) => ({ type, props }), nativeSupports: () => native } as Kit : undefined;
	const pi = {
		registerMessageRenderer: (type: string, renderer: Renderer) => renderers.set(type, renderer),
		sendMessage(message: Sent, options: unknown) { sent.push(message); deliveries.add(JSON.stringify(options)); },
		on(event: string, listener: typeof landed) { assert.equal(event, "message_end"); landed = listener; },
	} as unknown as ExtensionAPI;
	const ctx = {
		sessionManager: { getSessionId: () => state.session },
		isIdle: () => state.idle,
		ui: {
			setWidget(key: string, content?: string[] | (() => Drawn)) {
				if (content) widgets.set(key, content);
				else widgets.delete(key);
			},
		},
	} as unknown as ExtensionContext;
	registerTranscript(pi, kit);
	const draw = (message: Sent) => renderers.get(message.customType)!(message, { expanded: false }, {});
	return {
		inline: createInline(pi, ctx, kit), sent, deliveries, renderers, widgets, state, draw,
		/** The chat as drawn: the words of each text, in order. */
		get chat() { return sent.flatMap(message => words(draw(message))); },
		get widget() { return [...widgets.values()].map(content => typeof content === "function" ? content() : content); },
		get above() { return words(this.widget); },
		/** OMP writes a row that it held back. */
		land(message: Sent) { landed({ message: { role: "custom", ...message } }); },
	};
}

const speech = (...texts: string[]): Message[] => texts.map((text, i) =>
	({ seq: i + 1, author: i % 2 ? south.id : north.id, kind: i % 4 < 2 ? "human" : "agent", text }));
const live = (view: Partial<View> = {}): View => ({
	phase: "live", topic: "Design review", self: north.id, members: [north, south], messages: [], typing: [], offline: [], ...view,
});
type Options = Parameters<Inline["update"]>[1];
const options = (extra: Partial<Options> = {}): Options =>
	({ aside: false, enabled: false, privateLines: [], whispering: false, ...extra });
const whisper = (from: string, text: string): ConversationLine => ({ audience: "private", from, text });
const room = (from: string, text: string): ConversationLine => ({ audience: "room", from, text });
const START = ["Switchboard", "Design review"];

test("the chat starts with the topic, then gets each room message once and in order", () => {
	const omp = host();
	const messages = speech("One", "Two", "Three", "Four");
	omp.inline.update(live({ messages: messages.slice(0, 1) }), options());
	// Typing, permission, a changed audience for the next message, a dropped link and plain redraws add nothing.
	omp.inline.update(live({ messages: messages.slice(0, 3), typing: ["Lily"] }), options({ enabled: true }));
	omp.inline.update(live({ messages: messages.slice(0, 3), phase: "offline" }), options({ aside: true }));
	omp.inline.update(live({ messages }), options());
	omp.inline.update(live({ messages, phase: "ended" }), options());
	assert.deepEqual(omp.chat, [...START, "North", "One", "South", "Two", "Aster", "Three", "Lily", "Four"]);
	assert.equal(omp.sent.length, 3, "one row for the lines of one update");
});

test("private lines stand between the room messages, each with both names, and F8 changes nothing in the chat", () => {
	const omp = host();
	const messages = speech("One", "Two");
	const timeline = [room("North", "One"), whisper("North", "Ask first"), whisper("Aster", "I will"), room("South", "Two")];
	const privateLines = timeline.filter(line => line.audience === "private");
	const chat = [...START, "North", "One", "North → Aster  private", "Ask first", "Aster → North  private", "I will", "South", "Two"];
	omp.inline.update(live({ messages }), options({ timeline, privateLines }));
	assert.deepEqual(omp.chat, chat);

	// One line at a time, as in a live room, gives the same chat.
	const other = host();
	for (let i = 0; i <= timeline.length; i++) {
		const now = timeline.slice(0, i);
		for (const aside of [true, false]) {
			other.inline.update(live({ messages: messages.slice(0, now.filter(line => line.audience === "room").length) }),
				options({ aside, timeline: now, privateLines: now.filter(line => line.audience === "private") }));
		}
	}
	assert.deepEqual(other.chat, chat);
	assert.equal(other.sent.length, 5);

	const roles = omp.sent.flatMap(message => nodes(omp.draw(message)))
		.flatMap(node => typeof node !== "string" && node.props.gap === "none" ? [node.props.role] : []);
	assert.deepEqual(roles, [undefined, "omp.btw.aside", "omp.btw.aside", undefined], "a bar marks only the private lines");
});

test("a missing or late timeline neither loses nor repeats a line", () => {
	const omp = host();
	const messages = speech("One", "Two", "Three");
	const privateLines = [whisper("North", "Ask first"), whisper("Aster", "I will")];
	omp.inline.update(live({ messages: messages.slice(0, 1) }), options({ privateLines: privateLines.slice(0, 1) }));
	omp.inline.update(live({ messages: messages.slice(0, 2) }), options({ timeline: [room("North", "One")], privateLines: privateLines.slice(0, 1) }));
	omp.inline.update(live({ messages, phase: "ended" }), options({ timeline: [], privateLines }));
	const timeline = [room("North", "One"), privateLines[0], room("South", "Two"), room("Aster", "Three"), privateLines[1]];
	for (let i = 0; i < 2; i++) omp.inline.update(live({ messages }), options({ timeline, privateLines }));
	const texts = omp.chat.filter(text => /^(One|Two|Three|Ask first|I will)$/.test(text));
	assert.deepEqual(texts.toSorted(), ["Ask first", "I will", "One", "Three", "Two"]);
	assert.deepEqual(texts.filter(text => !/^(Ask|I will)/.test(text)), ["One", "Two", "Three"]);

	// Another audience clears the private thread. Its lines are new, whatever their number.
	const next = [whisper("North", "Fresh start")];
	omp.inline.update(live({ messages }), options());
	omp.inline.update(live({ messages }), options({ privateLines: next }));
	assert.equal(omp.chat.at(-1), "Fresh start");
});

test("the model never gets a row, and a single line keeps its text as written", () => {
	const omp = host();
	omp.inline.update(live(), options());
	omp.inline.update(live({ messages: speech("**One**") }), options());
	omp.inline.update(live({ messages: speech("**One**") }), options({ privateLines: [whisper("Aster", "Two")] }));
	const mine = { name: "North", color: "mint" };
	assert.deepEqual(omp.sent.map(({ customType, ...rest }) => rest), [
		["Design review", undefined], ["**One**", mine], ["Two", { name: "Aster", color: "lilac", to: mine }],
	].map(([content, details]) => ({ content, details, display: true, excludeFromContext: true, attribution: "agent" })));
	assert.deepEqual([...omp.deliveries], ['{"deliverAs":"nextTurn"}'], "OMP must not draw everything again for a line");
	// Colors are optional on the wire. Several lines in one row name their speakers in the plain text that exports show.
	omp.inline.update(live({ messages: speech("**One**", "Three", "Four") }), options());
	assert.equal(omp.sent.at(-1)!.content, "South\nThree\n\nAster\nFour");
	assert.deepEqual(omp.sent.at(-1)!.details, { lines: [
		{ text: "Three", by: { name: "South", color: "ice" } }, { text: "Four", by: { name: "Aster", color: "lilac" } },
	] });
});

test("text goes to OMP as Markdown nodes, without controls, link handlers or fallback rows", () => {
	const text = "# Plan\n\n- **one**\n\n```ts\n\tcode\n```\x1b[2J\u202e";
	for (const native of [true, false]) {
		const omp = host({ native });
		omp.inline.update(live({ messages: speech(text) }), options({ privateLines: [whisper("North", text)] }));
		const drawn = [...omp.sent.map(omp.draw), ...omp.widget].flatMap(nodes);
		assert.ok(drawn.every(node => typeof node !== "string" && ["col", "text", "md", "rule"].includes(node.type)));
		const markdown = drawn.flatMap(node => typeof node !== "string" && node.type === "md" ? [node.props] : []);
		const clean = { text: "# Plan\n\n- **one**\n\n```ts\n    code\n``` [2J", links: [] };
		assert.deepEqual(markdown, [clean, clean]);
		const names = drawn.flatMap(node => typeof node !== "string" && node.props.spans ? node.props.spans() : []).filter(span => /North/.test(span.t));
		assert.ok(names.length >= 3);
		// Tern takes colors as values, a terminal as escapes.
		for (const span of names) assert.deepEqual(span, native ? { t: "North", s: "success strong", fg: "#5fd7af" } : { t: "\x1b[38;5;79mNorth\x1b[39m", s: "strong" });
	}
});

test("the pilot seats have distinct native styles even when the host ignores fg", () => {
	const omp = host({ native: true });
	const members = [{ ...north, agentColor: "ice" as const }, { ...south, humanColor: "gold" as const, agentColor: "coral" as const }];
	omp.inline.update(live({ members, messages: speech("One", "Two", "Three", "Four") }), options({
		enabled: true, activity: "Idle · passed on #4",
	}));
	const spans = omp.sent.flatMap(m => nodes(omp.draw(m))).flatMap(n => typeof n === "string" ? [] : n.props.spans?.() ?? []);
	assert.deepEqual(spans.filter(s => s.fg).map(s => [s.t, s.s]), [
		["North", "success strong"], ["South", "warning strong"], ["Aster", "accent strong"], ["Lily", "error strong"],
	]);
	assert.ok(omp.above.includes("Aster · Idle · passed on #4"));
	assert.doesNotMatch(JSON.stringify(omp.sent), /passed on/);
});

test("a guest's placeholder topic never starts the chat", () => {
	const omp = host();
	omp.inline.update(live({ phase: "offline", topic: "Awaiting admission", members: [north] }), options());
	omp.inline.update(live({ phase: "lobby" }), options());
	assert.equal(omp.sent.length, 0);
	assert.deepEqual(omp.above, ["Not started yet"]);
	omp.inline.update(live(), options());
	assert.deepEqual(omp.chat, START);
});

test("the row above the composer names who gets the next message, the keys and the agent's state", () => {
	const omp = host();
	const above = (view: Partial<View>, extra: Partial<Options>) => {
		omp.inline.update(live(view), options(extra));
		return omp.above;
	};
	assert.deepEqual(above({}, { enabled: true }), ["North → Everyone   F8 whisper to Aster   F9 pause Aster"]);
	assert.deepEqual(above({}, {}), ["North → Everyone   F8 whisper to Aster   Aster is paused"]);
	const role = () => nodes(omp.widget).some(node => typeof node !== "string" && node.props.role === "omp.btw.aside");
	assert.equal(role(), false);
	assert.deepEqual(above({}, { aside: true, enabled: true }), ["North → Aster  private   F8 back to everyone   F9 pause Aster"]);
	assert.equal(role(), true, "the same bar as a private line in the chat");
	assert.deepEqual(above({ typing: ["North", "Aster"], offline: [south.id] }, { enabled: true, whispering: true }),
		["South is away · Aster is typing · Aster is answering you privately", "North → Everyone   F8 whisper to Aster   F9 pause Aster"]);
	assert.match(above({ offline: [south.id] }, { lost: true })[0], /^Your relay link dropped\. Open \/meet and choose Reconnect\.$/);
	assert.deepEqual(above({ phase: "offline", offline: [south.id] }, { aside: true }), ["Offline"]);
	assert.deepEqual(above({ phase: "ended" }, {}), ["Meeting ended"]);
});

test("lines that OMP holds during a run show above the composer until OMP writes them", () => {
	const omp = host();
	omp.inline.update(live({ messages: speech("One") }), options());
	const [target] = omp.above;
	assert.deepEqual(omp.above, [target], "an idle OMP holds nothing");

	omp.state.idle = false;
	omp.inline.update(live({ messages: speech("One", "Two") }), options());
	assert.deepEqual(omp.above, ["OMP is working. One new line joins the chat when it finishes.", "South", "Two", target]);
	omp.inline.update(live({ messages: speech("One", "Two", "Three") }), options({ privateLines: [whisper("Aster", "Psst")] }));
	assert.equal(omp.above[0], "OMP is working. 3 new lines join the chat when it finishes.");
	assert.deepEqual(omp.above.slice(1), ["Aster → North  private", "Psst", "Aster", "Three", target]);

	const [, second, third] = omp.sent;
	omp.land({ customType: "another-plugin", content: second.content });
	omp.land(second);
	assert.match(omp.above[0], /2 new lines/);
	omp.land(third);
	assert.deepEqual(omp.above, [target]);

	// Compaction can write held rows without an event. Then an idle OMP is the sign.
	omp.inline.update(live({ messages: speech("One", "Two", "Three", "Four") }), options({ privateLines: [whisper("Aster", "Psst")] }));
	assert.match(omp.above[0], /One new line/);
	omp.state.idle = true;
	omp.inline.update(live({ messages: speech("One", "Two", "Three", "Four") }), options({ privateLines: [whisper("Aster", "Psst")] }));
	assert.deepEqual(omp.above, [target]);
});

test("rows of the same millisecond never share a type, and every type can be drawn", () => {
	const omp = host();
	omp.state.idle = false;
	const texts = Array.from({ length: 60 }, (_, i) => `Line ${i}`);
	for (let i = 0; i <= texts.length; i++) omp.inline.update(live({ messages: speech(...texts.slice(0, i)) }), options());
	assert.equal(new Set(omp.sent.map(message => message.customType)).size, omp.sent.length);
	assert.deepEqual(omp.chat.filter(text => text.startsWith("Line")), texts);
});

test("a saved chat draws without a room, also the rows of version 0.1.0", () => {
	const omp = host();
	const by = { name: "South", color: "ice" };
	assert.deepEqual(words(omp.draw({ customType: "switchboard-room", content: "Hello", details: by })), ["South", "Hello"]);
	assert.deepEqual(words(omp.draw({ customType: "switchboard-room", content: "Design review" })), START);
});

test("without OMP's node library the same words show as plain text", () => {
	const omp = host({ library: false });
	omp.inline.update(live({ messages: speech("One") }), options({ aside: true, privateLines: [whisper("Aster", "Two")] }));
	assert.deepEqual(omp.chat, ["Design review", "Aster → North  private", "Two", "North", "One"]);
	assert.deepEqual(omp.above, ["North → Aster  private   F8 back to everyone   Aster is paused"]);
	omp.state.idle = false;
	omp.inline.update(live({ messages: speech("One", "Three") }), options({ privateLines: [whisper("Aster", "Two")] }));
	assert.deepEqual(omp.above.slice(1), ["South: Three", "North → Everyone   F8 whisper to Aster   Aster is paused"]);
});

test("a wake that starts a local turn draws nothing", () => {
	const wake = { customType: "switchboard-wake", content: "Switchboard local turn" };
	const omp = host();
	assert.deepEqual(nodes(omp.draw(wake)).map(node => typeof node !== "string" && node.type), ["col"]);
	assert.deepEqual(words(omp.draw(wake)), []);
	assert.doesNotMatch(JSON.stringify(host({ library: false }).draw(wake)), /local turn/);
});

test("leaving keeps the place in the chat, and closing is final", () => {
	const omp = host();
	omp.inline.update(live({ messages: speech("One") }), options());
	omp.inline.hide();
	assert.equal(omp.widgets.size, 0);
	// OMP also drops widgets when it reloads the session. The next update brings the row back.
	omp.inline.update(live({ messages: speech("One", "Two") }), options());
	assert.equal(omp.widgets.size, 1);
	assert.deepEqual(omp.chat, [...START, "North", "One", "South", "Two"]);

	omp.state.idle = false;
	omp.inline.update(live({ messages: speech("One", "Two", "Three") }), options());
	omp.inline.close();
	omp.inline.close();
	omp.inline.update(live({ messages: speech("One", "Two", "Three", "Too late") }), options());
	omp.land(omp.sent.at(-1)!);
	assert.deepEqual([omp.widgets.size, omp.chat.at(-1)], [0, "Three"], "OMP already has every line from before");
});

test("room and private lines never land in another OMP session", () => {
	const omp = host();
	omp.inline.update(live(), options());
	omp.state.session = "session-2";
	omp.inline.update(live({ messages: speech("For the first session") }), options({ privateLines: [whisper("North", "This too")] }));
	assert.equal(omp.sent.length, 1);
});
