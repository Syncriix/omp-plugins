import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ConversationLine } from "../src/discussion.ts";
import { createInline, registerTranscript, type Inline } from "../src/inline.ts";
import type { Message, View } from "../src/types.ts";

const north = { id: "a".repeat(32), human: "North", agent: "Aster", humanColor: "mint", agentColor: "lilac" } as const;
const south = { id: "b".repeat(32), human: "South", agent: "Lily" };
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";

type Rows = { render(width: number): readonly string[] };
type Sent = { customType: string; content: string; details?: Record<string, unknown> };
type Renderer = (message: Sent, options: { expanded: boolean }, theme: unknown) => Rows | undefined;

/** OMP as this module uses it: a transcript, one widget slot per key and raw key listeners. */
function host(rows = 24) {
	const sent: Sent[] = [];
	const renderers = new Map<string, Renderer>();
	const widgets = new Map<string, (ui: unknown, theme: unknown) => Rows>();
	const listeners = new Set<(data: string) => { consume?: boolean } | undefined>();
	const session = { id: "session-1" };
	let repaints = 0;
	const pi = {
		registerMessageRenderer: (type: string, renderer: Renderer) => renderers.set(type, renderer),
		sendMessage: (message: Sent) => sent.push(message),
	} as unknown as ExtensionAPI;
	const ctx = {
		sessionManager: { getSessionId: () => session.id },
		ui: {
			setWidget(key: string, content?: (ui: unknown, theme: unknown) => Rows) {
				if (content) widgets.set(key, content);
				else widgets.delete(key);
			},
			onTerminalInput(listener: (data: string) => { consume?: boolean } | undefined) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		},
	} as unknown as ExtensionContext;
	registerTranscript(pi);
	const inline = createInline(pi, ctx);
	return {
		inline, sent, widgets, listeners, session,
		get repaints() { return repaints; },
		styled(width = 80) {
			return [...widgets.values()].flatMap(widget =>
				widget({ requestRender: () => repaints++, size: () => ({ columns: width, rows }) }, {}).render(width));
		},
		widget(width = 80) { return this.styled(width).map(stripVTControlCharacters); },
		transcript(width = 80) {
			return sent.map(message => renderers.get(message.customType)!(message, { expanded: false }, {})!
				.render(width).map(stripVTControlCharacters));
		},
		press(data: string) { return [...listeners].some(listener => listener(data)?.consume); },
	};
}

const speech = (...texts: string[]): Message[] => texts.map((text, i) =>
	({ seq: i + 1, author: i % 2 ? south.id : north.id, kind: i % 4 < 2 ? "human" : "agent", text }));
const live = (view: Partial<View> = {}): View => ({
	phase: "live", topic: "Design review", self: north.id, members: [north, south], messages: [], typing: [], offline: [], ...view,
});
type Options = Parameters<Inline["update"]>[1];
const options = (extra: Partial<Options> = {}): Options =>
	({ aside: false, enabled: false, privateLines: [], whispering: false, menuOpen: false, ...extra });
const whisper = (from: string, text: string): ConversationLine => ({ audience: "private", from, text });

test("the transcript gets one divider, then each room message once and in order", () => {
	const omp = host();
	omp.inline.update(live({ messages: speech("One", "Two", "Three") }), options());
	assert.deepEqual(omp.sent.map(message => message.content), ["Design review", "One", "Two", "Three"]);

	// Typing, permission, a dropped link and plain redraws repeat nothing.
	const messages = speech("One", "Two", "Three", "Four");
	omp.inline.update(live({ messages: messages.slice(0, 3), typing: ["Lily"] }), options({ enabled: true }));
	omp.widget();
	omp.inline.update(live({ messages: messages.slice(0, 3), phase: "offline" }), options());
	omp.inline.update(live({ messages }), options());
	omp.inline.update(live({ messages, phase: "ended" }), options());
	assert.deepEqual(omp.sent.map(message => message.content), ["Design review", "One", "Two", "Three", "Four"]);
	assert.deepEqual(omp.transcript(), [
		["  ─ Design review"], ["  North", "  One"], ["  South", "  Two"], ["  Aster", "  Three"], ["  Lily", "  Four"],
	]);
});

test("the model never gets room messages, and their details hold only a seat", () => {
	const omp = host();
	omp.inline.update(live({ messages: speech("One", "Two") }), options({ privateLines: [whisper("North", "Not for them")] }));
	const display = { customType: omp.sent[0].customType, display: true, excludeFromContext: true, attribution: "agent" };
	assert.deepEqual(omp.sent, [
		{ ...display, content: "Design review", details: undefined },
		{ ...display, content: "One", details: { name: "North", color: "mint" } },
		{ ...display, content: "Two", details: { name: "South", color: "ice" } },
	]);
});

test("a guest's placeholder topic never becomes the divider", () => {
	const omp = host();
	omp.inline.update(live({ phase: "offline", topic: "Awaiting admission", members: [north] }), options());
	omp.inline.update(live({ phase: "lobby" }), options());
	assert.equal(omp.sent.length, 0);
	assert.match(omp.widget().join("\n"), /Not started yet/);
	omp.inline.update(live(), options());
	assert.deepEqual(omp.sent.map(message => message.content), ["Design review"]);
});

test("a long message shows every line with its indentation and blank lines", () => {
	const omp = host();
	const steps = Array.from({ length: 200 }, (_, i) => `    step_${i} = run(${i})`);
	const text = ["Start here.", "", ...steps, "", "", "\tEnd here."].join("\n");
	omp.inline.update(live({ messages: speech(text) }), options());
	assert.deepEqual(omp.transcript(40)[1], [
		"  North", "  Start here.", "  ", ...steps.map(step => `  ${step}`), "  ", "  ", "      End here.",
	]);
});

test("narrow screens wrap words, long words and wide characters without losing any", () => {
	const omp = host();
	const url = `https://example.invalid/${"path/".repeat(30)}`;
	const text = `A sentence that needs several rows. ${url} 会議の記録 ${"終".repeat(40)} 👩‍💻🇳🇱 done`;
	omp.inline.update(live({ topic: "A topic that is longer than one row", messages: speech(text) }), options());
	for (const width of [80, 24, 9]) {
		const [topic, [name, ...body]] = omp.transcript(width);
		assert.equal(topic.map(row => row.replace("  ─ ", "")).join("").replaceAll(" ", ""), "Atopicthatislongerthanonerow");
		assert.equal(name, "  North");
		assert.equal(body.join("").replaceAll(" ", ""), text.replaceAll(" ", ""));
		for (const row of body) assert.ok(row.replace(/[会議の記録終]/gu, "xx").replace(/👩‍💻|🇳🇱/gu, "xx").length <= width - 2, row);
	}
});

test("the footer names the audience, the keys and the agent's state", () => {
	const omp = host();
	const footer = (view: Partial<View>, extra: Partial<Options>) => {
		omp.inline.update(live(view), options(extra));
		return omp.widget();
	};
	const rule = "─".repeat(80);
	assert.deepEqual(footer({}, { enabled: true }), [rule, "  Everyone   F8 Whisper   F9 Pause Aster"]);
	assert.deepEqual(footer({}, {}), [rule, "  Everyone   F8 Whisper   Aster paused"]);
	assert.deepEqual(footer({}, { aside: true, enabled: true }).slice(-2), [rule, "  Only Aster   F8 Room   F9 Pause Aster"]);
	assert.deepEqual(footer({ typing: ["North", "Aster"], offline: [south.id] }, { enabled: true }),
		["  South is away · Aster is typing", rule, "  Everyone   F8 Whisper   F9 Pause Aster"]);
	assert.deepEqual(footer({ phase: "offline", offline: [south.id] }, {}), [rule, "  Offline"]);
	assert.deepEqual(footer({ phase: "ended" }, {}), [rule, "  Meeting ended"]);
});

test("the private thread stays in the widget, in full and only during an aside", () => {
	const omp = host(40);
	const privateLines = [whisper("North", "Plan:\n\n  1. Ask first"), whisper("Aster", "Agreed.")];
	omp.inline.update(live({ messages: speech("Hello") }), options({ aside: true, privateLines, whispering: true }));
	assert.deepEqual(omp.widget(60), [
		"─".repeat(60), "  Private   North · Aster",
		"  North", "  Plan:", "  ", "    1. Ask first", "", "  Aster", "  Agreed.",
		"  Aster is thinking…", "─".repeat(60), "  Only Aster   F8 Room   Aster paused",
	]);
	omp.inline.update(live({ messages: speech("Hello") }), options({ privateLines, whispering: true }));
	assert.deepEqual(omp.widget(60), ["─".repeat(60), "  Everyone   F8 Whisper   Aster paused"]);
	assert.doesNotMatch(JSON.stringify(omp.sent), /Plan|Agreed/);
	assert.equal(omp.sent.length, 2);

	omp.inline.update(live(), options({ aside: true }));
	assert.match(omp.widget().join("\n"), /Only you see this thread/);
});

test("a long private thread scrolls in place and follows the latest line", () => {
	const omp = host(24);
	const privateLines = Array.from({ length: 12 }, (_, i) => whisper(i % 2 ? "Aster" : "North", `Aside ${i}.`));
	const view = live();
	omp.inline.update(view, options({ aside: true, privateLines }));
	const latest = omp.widget();
	assert.ok(latest.length <= 24 - 7, "the composer keeps its place");
	assert.match(latest.join("\n"), /Aside 11\.[\s\S]*── PgUp earlier ──/);
	assert.doesNotMatch(latest.join("\n"), /Aside 0\.|PgDn/);

	const seen = [...latest];
	for (let i = 0; i < 12 && omp.widget().join("\n").includes("PgUp"); i++) {
		assert.ok(omp.press(PAGE_UP));
		seen.push(...omp.widget());
	}
	for (const { text } of privateLines) assert.ok(seen.includes(`  ${text}`), text);
	assert.match(omp.widget().join("\n"), /── PgDn newer ──/);
	assert.ok(omp.repaints > 0);

	// Reading earlier lines continues when something new arrives.
	const top = omp.widget().slice(0, 6);
	omp.inline.update(view, options({ aside: true, privateLines: [...privateLines, whisper("North", "Newest.")] }));
	assert.deepEqual(omp.widget().slice(0, 6), top);
	for (let i = 0; i < 12 && omp.widget().join("\n").includes("PgDn"); i++) assert.ok(omp.press("\x1b[6;129~"), "Num Lock is on");
	assert.match(omp.widget().join("\n"), /Newest\./);
	assert.ok(omp.press(PAGE_DOWN), "the end does not pass the key on");

	// Other keys, and dialogs above the thread, keep their input.
	for (const key of ["x", "\x1b[A", "\x1b[5;5~", `\x1b[200~${PAGE_UP}\x1b[201~`]) assert.ok(!omp.press(key));
	omp.inline.update(view, options({ aside: true, privateLines, menuOpen: true }));
	omp.widget();
	assert.ok(!omp.press(PAGE_UP));

	omp.inline.update(view, options({ aside: true, privateLines: privateLines.slice(0, 1) }));
	omp.widget();
	assert.ok(!omp.press(PAGE_UP), "a thread that fits leaves the keys to OMP");
});

test("a new aside starts at the latest line", () => {
	const omp = host(24);
	const privateLines = Array.from({ length: 12 }, (_, i) => whisper("North", `Aside ${i}.`));
	omp.inline.update(live(), options({ aside: true, privateLines }));
	omp.widget();
	omp.press(PAGE_UP);
	assert.doesNotMatch(omp.widget().join("\n"), /Aside 11\./);
	omp.inline.update(live(), options({ privateLines }));
	omp.inline.update(live(), options({ aside: true, privateLines }));
	assert.match(omp.widget().join("\n"), /Aside 11\./);
});

test("widget rows fit the screen, down to a very narrow one", () => {
	const omp = host(24);
	const members = [{ ...north, human: "N".repeat(48), agent: "A".repeat(48) }, south];
	const privateLines = [whisper("N".repeat(48), "A private line that needs more than one row.")];
	for (const aside of [true, false]) {
		omp.inline.update(live({ members, offline: [south.id], typing: ["South", "Lily"] }), options({ aside, enabled: true, privateLines, whispering: true }));
		for (const width of [120, 46, 20, 8]) {
			const rows = omp.widget(width);
			assert.ok(rows.every(row => row.length <= width), JSON.stringify(rows));
			assert.match(rows.join("").replaceAll(" ", ""), /F9Pause/);
		}
	}
});

test("only an aside listens to keys; closing removes everything for good", () => {
	const omp = host();
	omp.inline.update(live(), options());
	assert.equal(omp.listeners.size, 0);
	for (let i = 0; i < 3; i++) omp.inline.update(live(), options({ aside: true }));
	assert.equal(omp.listeners.size, 1);
	omp.inline.update(live(), options());
	assert.equal(omp.listeners.size, 0);

	// OMP drops both when it reloads the session. The next update brings them back.
	omp.inline.update(live(), options({ aside: true }));
	omp.listeners.clear();
	omp.widgets.clear();
	omp.inline.update(live(), options({ aside: true }));
	assert.deepEqual([omp.listeners.size, omp.widgets.size], [1, 1]);

	omp.inline.close();
	omp.inline.close();
	omp.inline.update(live({ messages: speech("Too late") }), options({ aside: true }));
	assert.deepEqual([omp.listeners.size, omp.widgets.size, omp.sent.length], [0, 0, 1]);
});

test("room messages never land in another OMP session", () => {
	const omp = host();
	omp.inline.update(live(), options());
	omp.session.id = "session-2";
	omp.inline.update(live({ messages: speech("For the first session") }), options());
	assert.equal(omp.sent.length, 1);
});
