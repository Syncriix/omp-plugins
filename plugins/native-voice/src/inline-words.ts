import { isDeepStrictEqual } from "node:util";
import { voiceTurns, type VoiceTurn } from "./transcripts.ts";

/** The sent prompts of one branch that show spoken words, for the screen only. */
export interface InlineWords {
	/** How many prompts show words. */
	readonly size: number;
	/**
	 * What to draw for this message: a copy with the words below their audio chips, or the message itself. Only the
	 * very object of the branch gets words. A look-alike, such as a copy in another view, stays as it is. Reads no
	 * files, hashes nothing and never changes the message.
	 */
	present<T extends object>(message: T): T;
}

type Fields = Record<string, unknown>;
/** The parts of a message that its words were matched to, and the rich text that shows them. */
type Prompt = {
	content: unknown[];
	source: unknown[];
	notes: { index: number; block: Fields; data: unknown; path: unknown }[];
	richText: unknown[];
};

/** Every line break that a renderer might honour. */
const LINE_BREAK = /\r\n|[\n\v\f\r\x85\u2028\u2029]/g;
/** Terminal controls, bidirectional overrides that could disguise the text, and halves of a character. */
const UNSAFE = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\p{Cs}]/gu;
const WORD = /[\p{L}\p{N}]/u;

/** The last copy of each message. OMP knows a drawn prompt by its object, so the same words keep the same copy. */
const copies = new WeakMap<object, object>();

/** The words of this branch's voice notes, each bound to its message, audio block and chip. */
export function buildInlineWords(branch: readonly unknown[]): InlineWords {
	const prompts = new Map<object, Prompt>();
	const turns = new Map<unknown, VoiceTurn>(voiceTurns(branch).map(turn => [turn.entryId, turn]));
	if (turns.size) {
		// An id or a message that occurs twice does not tell whose words they are.
		const uses = new Map<unknown, number>();
		for (const entry of branch) {
			if (!isRecord(entry)) continue;
			for (const key of [entry.id, entry.message]) uses.set(key, (uses.get(key) ?? 0) + 1);
		}
		for (const entry of branch) {
			if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
			const turn = turns.get(entry.id);
			if (!turn || uses.get(entry.id) !== 1 || uses.get(entry.message) !== 1) continue;
			const prompt = promptOf(entry.message, turn);
			if (prompt) prompts.set(entry.message, prompt);
		}
	}
	return {
		size: prompts.size,
		present(message) {
			const prompt = prompts.get(message);
			if (!prompt || !unchanged(message, prompt)) return message;
			const known = copies.get(message);
			if (known && isCopy(known, message) && isDeepStrictEqual(Reflect.get(known, "richText"), prompt.richText)) {
				return known as typeof message;
			}
			const copy = { ...message, richText: prompt.richText };
			copies.set(message, copy);
			return copy;
		},
	};
}

/** Whether the message still holds the very audio and rich text that the words were matched to. */
function unchanged(message: object, { content, source, notes }: Prompt): boolean {
	return Reflect.get(message, "content") === content && Reflect.get(message, "richText") === source
		&& notes.every(({ index, block, data, path }) =>
			content[index] === block && block.data === data && block.sourcePath === path);
}

/** Whether the copy has all other fields as the message has them now: OMP marks a steered prompt in place. */
function isCopy(copy: object, message: object): boolean {
	const keys = Reflect.ownKeys(message);
	return keys.length === Reflect.ownKeys(copy).length
		&& keys.every(key => key === "richText" || Reflect.get(copy, key) === Reflect.get(message, key));
}

/** Undefined if the message has no finished words, or no chip that is surely theirs. */
function promptOf(message: Fields, { parts }: VoiceTurn): Prompt | undefined {
	const { content, richText: source } = message;
	// Older messages have no rich text. OMP reads their plain text in its own way, so they stay as they are.
	if (!Array.isArray(content) || !Array.isArray(source)) return;
	const words = new Map<number, string>();
	const notes: Prompt["notes"] = [];
	for (const part of parts) {
		if (part.type !== "voice" || !part.transcript) continue;
		const said = literal(part.transcript.text);
		if (!said) continue;
		const block: Fields = content[part.index];
		words.set(part.index, said);
		notes.push({ index: part.index, block, data: block.data, path: block.sourcePath });
	}
	const total = words.size;
	if (!total) return;
	const chips = chipAudio(source, content);
	const richText: unknown[] = [];
	let afterWords = false;
	source.forEach((part: unknown, i) => {
		const text = typeof part === "string" ? part
			: isRecord(part) && part.type === "md" && typeof part.data === "string" ? part.data : undefined;
		if (!afterWords) richText.push(part);
		else if (text === undefined) richText.push("\n\n", part);
		// A paragraph break takes the place of blank text after the words.
		else if (!text.trim()) return;
		else richText.push(typeof part === "string" ? below(text) : { ...part as Fields, data: below(text) });
		const index = chips[i];
		const said = index === undefined ? undefined : words.get(index);
		afterWords = said !== undefined;
		if (index === undefined || said === undefined) return;
		richText.push(`\n\n${said}`);
		// A chip can occur twice for one recording. Its words are shown once.
		words.delete(index);
	});
	return words.size < total ? { content, source, notes, richText } : undefined;
}

/**
 * For each part, the content index of the audio that it is a chip of, or undefined. A chip's `n` counts the audio
 * blocks of its message from 1. A linked chip must also name the block's file, which finds the block if `n` does not.
 * Without a link, `n` counts only if the chips number every audio block.
 */
function chipAudio(richText: readonly unknown[], content: readonly unknown[]): (number | undefined)[] {
	const audio = content.flatMap((block, index) => isRecord(block) && block.type === "audio"
		? [{ index, path: block.sourcePath }] : []);
	const chips = richText.map(part => isRecord(part) && part.type === "audio" ? part : undefined);
	const numbers = new Set(chips.flatMap(chip => chip ? [chip.n] : []));
	const numbered = numbers.size === audio.length && audio.every((_, i) => numbers.has(i + 1));
	return chips.map(chip => {
		if (!chip) return;
		const own = typeof chip.n === "number" ? audio[chip.n - 1] : undefined;
		if (chip.link === undefined) return numbered ? own?.index : undefined;
		if (own?.path === chip.link) return own.index;
		const linked = audio.filter(({ path }) => path === chip.link);
		return linked.length === 1 ? linked[0].index : undefined;
	});
}

/** Typed text after the words, in a paragraph of its own. It came from the middle of a line, so it opens no block. */
function below(text: string): string {
	const rest = text.replace(/^[ \t]+/, "");
	const [line] = rest.split("\n", 1);
	return `\n\n${opening(line)}${rest.slice(line.length)}`;
}

/**
 * Markdown that shows these words as they are, line by line, without controls. The bubble draws Markdown and its copy
 * button copies the source, so ordinary punctuation stays bare: only what would become a link, a style or another
 * block is escaped. Every step takes linear time, whatever the text.
 */
function literal(text: string): string {
	let words = text.replace(LINE_BREAK, "\n").replace(/\t/g, " ").replace(UNSAFE, "")
		.split("\n").map(line => line.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim()
		// First, so that no backslash of the words takes part in what follows.
		.replace(/\\(?=[!-/:-@[-`{-~]|begin\{|$)/gm, "\\\\")
		.replace(/`|~{2,}/g, escaped)
		.replace(/_+/g, (run: string, at: number, all: string) =>
			WORD.test(all[at - 1] ?? "") && WORD.test(all[at + run.length] ?? "") ? run : escaped(run));
	// `f***` and `$5` are ordinary. Only a pair makes a style or a formula.
	if (pairs(words, /\*{3}|\*(?=[^\s*])/, /[^\s*]\*|\*{3}/)) words = words.replace(/\*/g, "\\*");
	if (pairs(words, /\$(?=\S)/, /\S\$(?!\d)|\$\$/)) words = words.replace(/\$/g, "\\$$");
	return words
		// Links, their definitions and OMP's `[INFERENCE]` tag. Never `\[` or `\(`, which open a formula.
		.replace(/\](?=[([])/g, "\\]").replace(/\]:/g, "]\\:").replace(/(\[inference)\]/gi, "$1\\]")
		// Tags, entities and color samples.
		.replace(/<(?=[a-z!/?]|[^\s<>@]+@)/gi, "\\<").replace(/&(?=#?\w+;)/g, "\\&")
		.replace(/#(?=(?:[\da-f]{6}|(?=[\da-f]{0,2}[a-f])[\da-f]{3})(?![\w-]))/gi, "\\#")
		// Bare addresses, and places in files such as `src/a.ts:12`.
		.replace(/:(?=\/\/)/g, "\\:").replace(/\b(www)\.(?=[^\s<])/gi, "$1\\.")
		.replace(/(?<=[\w.+-])@(?=[\w-]+\.[\w-])/g, "\\@")
		.replace(/:(?=\d)(?<=(?:\/|\.[a-z])[^\s:]*:)/gi, "\\:")
		.split("\n").map(opening).join("\n");
}

const escaped = (run: string) => run.replace(/./g, "\\$&");

/** Whether something that opens has something that closes after it. */
function pairs(text: string, open: RegExp, close: RegExp): boolean {
	const at = text.search(open);
	return at >= 0 && close.test(text.slice(at + 1));
}

/** A line that starts no list, heading, quote, rule, table, fence, directive or link definition. */
function opening(line: string): string {
	if (/^[-=|:*_ ]+$/.test(line)) return `\\${line}`;
	return line
		// OMP also draws a rule for these, and a backslash would show before them.
		.replace(/^([─━═–—])(?=[ \t]*(?:\1[ \t]*){2,}$)/, dash => `&#${dash.codePointAt(0)};`)
		// A list needs a plain space after its mark. This one looks the same and keeps `2024.` free of a backslash.
		.replace(/^([-+*]|\d{1,9}[.)])(?:[ \t]|$)/, "$1\u00a0")
		.replace(/^(?:#{1,6}(?=\s|$)|>|:{3}|`{3}|~{3})/, "\\$&")
		.replace(/^(\[[^\]]+\]):/, "$1\\:");
}

function isRecord(value: unknown): value is Fields {
	return typeof value === "object" && value !== null;
}
