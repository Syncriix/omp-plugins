import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildInlineWords } from "../src/inline-words.ts";
import { TRANSCRIPT_ENTRY } from "../src/transcripts.ts";

const SENT = 1_767_323_045_000;
const hashOf = (name: string) => createHash("sha256").update(name).digest("hex");
/** The WAV is on another machine or deleted, so nothing here can come from a file. */
const pathOf = (name: string) =>
	`/synthetic/omp-native-voice/recordings/main/2026-01-02T03-04-05-000Z-${hashOf(name).slice(0, 16)}.wav`;
const text = (value: string) => ({ type: "text", text: value });
const clip = (name: string) => ({
	type: "audio", mimeType: "audio/wav", data: `blob:sha256:${hashOf(name)}`, sourcePath: pathOf(name), durationSeconds: 2,
});
const chip = (n: number, name: string) => ({ type: "audio", n, ref: n, duration: 2, waveform: [0.5, 1], link: pathOf(name) });

type Message = { role: string; content: unknown; richText?: unknown; timestamp: number; [field: string]: unknown };
const user = (id: string, content: unknown, richText?: unknown, fields: object = {}) => ({
	type: "message", id, parentId: null as string | null, timestamp: "2026-01-02T03:04:05.000Z",
	message: { role: "user", content, ...(richText ? { richText } : {}), attribution: "user", timestamp: SENT, ...fields } as Message,
});
const saved = (id: string, entryId: string, index: number, name: string, words: string) => ({
	type: "custom", id, parentId: entryId, timestamp: "2026-01-02T03:05:01.000Z", customType: TRANSCRIPT_ENTRY,
	data: {
		entryId, index, transcript: {
			version: 1, sha256: hashOf(name), kind: "machine", engine: "openvino-whisper", model: "whisper-small-int8",
			language: "auto", createdAt: "2026-01-02T03:05:00.000Z", text: words,
		},
	},
});
/** One prompt that holds only a voice note, and its transcript. */
const spoken = (words: string) => [user("a", [text(""), clip("a")], [chip(1, "a"), " "]), saved("w", "a", 1, "a", words)] as const;

/** What the bubble shows for the prompt, below its chip. */
function shown(words: string): string {
	const branch = spoken(words);
	const { richText } = buildInlineWords(branch).present(branch[0].message) as { richText: string[] };
	assert.equal(richText.length, 2);
	assert.equal(richText[1].slice(0, 2), "\n\n");
	return richText[1].slice(2);
}

function freeze<T>(value: T): T {
	if (typeof value === "object" && value !== null) Object.values(Object.freeze(value)).forEach(freeze);
	return value;
}

test("a prompt shows only its words, below the chip, in a copy that leaves the message alone", () => {
	const branch = freeze(spoken(" Please check the second draft. "));
	const before = structuredClone(branch);
	const { message } = branch[0];
	const words = buildInlineWords(branch);
	assert.equal(words.size, 1);
	const drawn = words.present(message);
	assert.notEqual(drawn, message);
	// Every other field is the very same value, so nothing else can look different.
	assert.deepEqual(drawn, { ...message, richText: [chip(1, "a"), "\n\nPlease check the second draft."] });
	assert.deepEqual(Object.keys(drawn), Object.keys(message));
	assert.equal(drawn.content, message.content);
	assert.equal((drawn.richText as unknown[])[0], (message.richText as unknown[])[0]);
	assert.deepEqual(branch, before);
	assert.equal(words.present(message), drawn);
	assert.equal(words.present(drawn), drawn);
});

test("each clip has its own words between chips, pictures and typed text", () => {
	const image = { type: "image", n: 1, link: "/synthetic/picture.png" };
	const mention = { type: "mention", url: "agent://Example", category: "agent", label: "Example" };
	const branch = [
		user("a", [
			text("Fix  - then "), { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
			clip("one"), clip("foreign"), clip("two"), clip("one"),
		], [
			"Fix ", chip(1, "one"), " - then ", image, chip(2, "foreign"), " ", chip(3, "two"), " \n ", mention, " and ",
			chip(4, "one"), "\n- a list\n- # as typed",
		]),
		saved("w1", "a", 2, "one", "First take."), saved("w2", "a", 4, "two", "Two\nlines."), saved("w3", "a", 5, "one", "Again."),
	] as const;
	// Audio that is no voice note still counts for the numbers of the chips.
	Object.assign((branch[0].message.content as object[])[3], { sourcePath: "/synthetic/song.wav" });
	Object.assign((branch[0].message.richText as object[])[4], { link: "/synthetic/song.wav" });
	const before = structuredClone(branch);
	const { richText } = buildInlineWords(branch).present(branch[0].message);
	assert.deepEqual(richText, [
		"Fix ", chip(1, "one"), "\n\nFirst take.",
		// In the middle of its line this was no list. The rest of the typed text stays Markdown.
		"\n\n-\u00a0then ", image, { ...chip(2, "foreign"), link: "/synthetic/song.wav" }, " ",
		chip(3, "two"), "\n\nTwo\nlines.", "\n\n", mention, " and ",
		chip(4, "one"), "\n\nAgain.", "\n\n\n- a list\n- # as typed",
	]);
	assert.deepEqual(branch, before);
});

test("a clip without a finished transcript keeps its chip and hides no other words", () => {
	const entry = user("a", [clip("one"), clip("two"), clip("three")],
		[chip(1, "one"), chip(2, "two"), { type: "md", data: " # x" }, chip(3, "three")]);
	const words = [saved("w", "a", 1, "two", "Only the second."), saved("x", "a", 2, "three", "\x1b\x07")];
	assert.deepEqual(buildInlineWords([entry, ...words]).present(entry.message).richText, [
		chip(1, "one"), chip(2, "two"), "\n\nOnly the second.", { type: "md", data: "\n\n\\# x" }, chip(3, "three"),
	]);
});

test("words go only below a chip that is surely theirs", () => {
	const content = [text(""), clip("one"), clip("two")];
	const words = [saved("w1", "a", 1, "one", "One."), saved("w2", "a", 2, "two", "Two.")];
	const draw = (richText: unknown[]) => {
		const entry = user("a", content, richText);
		const drawn = buildInlineWords([entry, ...words]).present(entry.message);
		return drawn === entry.message ? undefined : drawn.richText;
	};
	const plain = (n: unknown) => ({ type: "audio", n });
	// The linked file finds the block if the numbers start again at 1, in the order of the chips.
	assert.deepEqual(draw([chip(1, "two"), chip(1, "one")]), [chip(1, "two"), "\n\nTwo.", "\n\n", chip(1, "one"), "\n\nOne."]);
	// A second chip of one recording does not repeat its words.
	assert.deepEqual(draw([chip(1, "one"), "again", chip(1, "one")]), [chip(1, "one"), "\n\nOne.", "\n\nagain", chip(1, "one")]);
	assert.deepEqual(draw([plain(2), plain(1)]), [plain(2), "\n\nTwo.", "\n\n", plain(1), "\n\nOne."]);
	for (const richText of [
		// Without links, these numbers do not say which chip is which.
		[plain(1), plain(1)], [plain(2)], [plain(0), plain(1)], [plain(1), plain(2), plain(3)], [plain("1"), plain("2")],
		// A link to another file contradicts the number.
		[chip(1, "other")],
		// Typed text that looks like a chip is typed text, and so is a masked secret.
		["[Audio #1] <AUD id=\"1\"/> ", { type: "secret", id: "", ref: "EXAMPLE1" }], [], [null, 5],
		[{ type: "paste", n: 1, wrapped: true, content: [chip(1, "one")] }],
	]) assert.equal(draw(richText), undefined, JSON.stringify(richText));
	const masked = ["$$EXAMPLE1$$ **typed** ", { type: "secret", id: "example" }, " ", chip(1, "one")];
	assert.deepEqual(draw(masked), [...masked, "\n\nOne."]);
});

test("every message that the branch does not prove stays the very same object", () => {
	const [entry, words] = spoken("Private words.");
	const inline = buildInlineWords([entry, words]);
	assert.equal(inline.size, 1);
	for (const other of [
		// What another view, a guest or the row drawn at Enter could hold, the last two with the same time.
		structuredClone(entry.message), { ...entry.message }, { ...entry.message, content: [text("")] },
		{ role: "assistant", content: [text("Noted.")], timestamp: SENT }, Object.freeze({}),
	]) assert.equal(inline.present(other), other);

	const content = [text("Typed"), clip("a")];
	const chips = ["Typed ", chip(1, "a")];
	for (const refused of [
		// Older messages without rich text keep OMP's own reading of their plain text.
		user("a", content), user("a", "Typed"), user("a", content, "Typed"), user("a", [text("Typed")], chips),
		user("a", content, chips, { synthetic: true }), user("a", content, chips, { attribution: "agent" }),
		user("a", content, chips, { parentIrc: { from: "parent", body: "Typed" } }), user("a", content, chips, { role: "assistant" }),
		{ ...user("a", content, chips), type: "custom_message" }, user("b", content, chips),
	]) {
		const none = buildInlineWords([refused, words]);
		assert.equal(none.size, 0, JSON.stringify(refused));
		assert.equal(none.present(refused.message), refused.message);
	}
	for (const branch of [[], [entry], [words, entry], [null, 7, {}, entry]]) {
		assert.equal(buildInlineWords(branch).present(entry.message), entry.message);
	}
});

test("messages of the same millisecond never share words, and a doubtful entry gets none", () => {
	const first = user("a", [clip("one")], [chip(1, "one")]);
	const second = user("b", [clip("one")], [chip(1, "one")]);
	assert.equal(first.message.timestamp, second.message.timestamp);
	const one = saved("w1", "a", 0, "one", "First.");
	const two = saved("w2", "b", 0, "one", "Second.");
	const both = buildInlineWords([first, second, one, two]);
	assert.deepEqual(both.present(first.message).richText, [chip(1, "one"), "\n\nFirst."]);
	assert.deepEqual(both.present(second.message).richText, [chip(1, "one"), "\n\nSecond."]);
	const only = buildInlineWords([first, second, two]);
	assert.equal(only.present(first.message), first.message);
	assert.notEqual(only.present(second.message), second.message);
	// The same id or the same message twice.
	for (const branch of [
		[first, { ...second, id: "a" }, one], [first, { ...first, id: "b" }, one, two],
	]) assert.equal(buildInlineWords(branch).size, 0);
});

test("words stay on their own branch", () => {
	const [entry, words] = spoken("On this branch.");
	const sibling = user("s", [clip("s")], [chip(1, "s")]);
	const here = buildInlineWords([entry, words]);
	const there = buildInlineWords([entry, sibling]);
	assert.notEqual(here.present(entry.message), entry.message);
	// A copy drawn before does not come back on a branch without the words.
	assert.equal(there.present(entry.message), entry.message);
	assert.equal(here.present(sibling.message), sibling.message);
});

test("the copy lasts as long as its message and words, and follows both", () => {
	const [entry, words] = spoken("First words.");
	const { message } = entry;
	const first = buildInlineWords([entry, words]);
	const drawn = first.present(message);
	const again = buildInlineWords([entry, words, user("later", [text("Typed.")])]);
	assert.equal(again.present(message), drawn);

	// OMP marks a steered prompt in place, and can take the mark back.
	message.liveSteered = true;
	const steered = first.present(message);
	assert.notEqual(steered, drawn);
	assert.equal(steered.liveSteered, true);
	assert.equal(first.present(message), steered);
	delete message.liveSteered;
	assert.equal("liveSteered" in first.present(message), false);

	const replaced = buildInlineWords([entry, words, saved("w2", "a", 1, "a", "Better words.")]);
	assert.deepEqual(replaced.present(message).richText, [chip(1, "a"), "\n\nBetter words."]);
	assert.deepEqual(first.present(message).richText, [chip(1, "a"), "\n\nFirst words."]);
});

test("words are withheld once the message no longer holds what they were matched to", () => {
	for (const change of [
		(message: Message) => { message.content = [...message.content as unknown[]]; },
		(message: Message) => { message.richText = [...message.richText as unknown[]]; },
		(message: Message) => { delete message.richText; },
		(message: Message) => { (message.content as unknown[]).reverse(); },
		(message: Message) => { (message.content as unknown[])[1] = clip("a"); },
		(message: Message) => { Object.assign((message.content as object[])[1], { data: `blob:sha256:${hashOf("b")}` }); },
		(message: Message) => { Object.assign((message.content as object[])[1], { sourcePath: pathOf("another") }); },
	]) {
		const branch = spoken("Stale words.");
		const { message } = branch[0];
		const words = buildInlineWords(branch);
		assert.notEqual(words.present(message), message);
		change(message);
		assert.equal(words.present(message), message, String(change));
	}
});

test("ordinary speech is shown and copied without a single extra character", () => {
	for (const words of [
		"Well, that's it. Really... (yes!) \"quoted\", 50% off; at 3:30 p.m.",
		"What the fuck is this?",
		"What the f*** is this?",
		"No f***ing way, not 3 * 4 * 5.",
		"2*3 is 6.",
		"It costs $5, maybe $10, or US$20.",
		"Is snake_case like Q&A #1? 5 < 6 > 4, I <3 it ~5 times.",
		"[Music] Hold on - wait – what — no.",
		"-5 degrees, +1 and #hashtag",
		"Grüße, 你好 𝄞 and e\u0301.",
		"One line.\nThe next one.\n\nA new paragraph.",
	]) assert.equal(shown(words), words);
});

test("words cannot become links, styles, blocks or terminal controls", () => {
	for (const [words, expected] of [
		// The two samples that `inline-omp.smoke.ts` draws with OMP itself.
		["The cobalt lantern opens [the quiet gate](https://example.invalid/gate).\x07",
			"The cobalt lantern opens [the quiet gate\\](https\\://example.invalid/gate)."],
		["1. The **cobalt** compass points `north`<br>and south.\x07",
			"1.\u00a0The \\*\\*cobalt\\*\\* compass points \\`north\\`\\<br>and south."],
		["![x][y] [note]: http://evil.example", "![x\\][y] [note]\\: http\\://evil.example"],
		["<https://evil.example> <a@evil.example>", "\\<https\\://evil.example> \\<a\\@evil.example>"],
		["<b>x</b> <!-- y --> &lt; &#60;", "\\<b>x\\</b> \\<!-- y --> \\&lt; \\&#60;"],
		["www.evil.example or a@evil.example", "www\\.evil.example or a\\@evil.example"],
		["src/a.ts:12 and a.ts:3:4", "src/a.ts\\:12 and a.ts\\:3:4"],
		["*a* and sh*t", "\\*a\\* and sh\\*t"],
		["b****", "b\\*\\*\\*\\*"],
		["_a_ __b__ snake_case", "\\_a\\_ \\_\\_b\\_\\_ snake_case"],
		["~~a~~ ~5", "\\~\\~a\\~\\~ ~5"],
		["`a`", "\\`a\\`"],
		["$x$ for $5", "\\$x\\$ for \\$5"],
		["\\(x\\) \\[y\\] C:\\dir\\", "\\\\(x\\\\) \\\\[y\\\\] C:\\dir\\\\"],
		["\\*a\\*", "\\\\\\*a\\\\\\*"],
		["\\begin{align}x\\end{align}", "\\\\begin{align}x\\end{align}"],
		["#ff0000 #abc #1", "\\#ff0000 \\#abc #1"],
		["[INFERENCE] [Music]", "[INFERENCE\\] [Music]"],
		["# Title\n> quote\n:::note\n```js", "\\# Title\n\\> quote\n\\:::note\n\\`\\`\\`js"],
		["- item\n10.\n2024. A year\n1) one", "-\u00a0item\n10.\u00a0\n2024.\u00a0A year\n1)\u00a0one"],
		["a\n===\nb\n---\n***\n———", "a\n\\===\nb\n\\---\n\\***\n&#8212;——"],
		["a | b\n--|--\n1 | 2", "a | b\n\\--|--\n1 | 2"],
		["a  \n    b\n\n\n\n\tc", "a\nb\n\nc"],
		["a\x1b]8;;http://evil.example\x07b\x9b31m\u202ec\r\nd\te\u2028f\ud800\0", "a]8;;http\\://evil.exampleb31mc\nd e\nf"],
	]) assert.equal(shown(words), expected, JSON.stringify(words));
});

test("hostile words do not stall the screen", { timeout: 20_000 }, () => {
	for (const unit of [
		"*a ", "*", "_", "a_", "$a ", "[", "[a]", "<a", "a/", "a.b", "a:1", "&a", "@a", "`", "~", "\\", "- ", "— ", "\n", "a\n",
	]) assert.ok(shown(`x${unit.repeat(Math.floor(400_000 / unit.length))}y`).startsWith("x"));
});
