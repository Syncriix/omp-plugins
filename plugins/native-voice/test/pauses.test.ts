import assert from "node:assert/strict";
import { test } from "node:test";
import { capPauses } from "../src/pauses.ts";

type Part = [ms: number, peak: number];
/** The length of one sample in milliseconds. */
const SAMPLE = 1 / 24;

/** Synthetic PCM. Every frame comes near its peak. The samples differ by position, so a cut in the wrong place shows. */
function sound(...parts: Part[]): Buffer {
	const samples = new Int16Array(parts.reduce((sum, [ms]) => sum + Math.round(ms * 24), 0));
	let at = 0;
	for (const [ms, peak] of parts) {
		for (const end = at + Math.round(ms * 24); at < end; at++) samples[at] = at * 7919 % (2 * peak + 1) - peak;
	}
	return Buffer.from(samples.buffer);
}

const repeat = (times: number, ...parts: Part[]) => Array.from({ length: times }, () => parts).flat();

/** Checks that exactly these milliseconds are removed. Without any, the same buffer must come back. */
function assertCuts(name: string, pcm: Buffer, ...cuts: [from: number, to: number][]) {
	const before = Buffer.from(pcm);
	const capped = capPauses(pcm);
	assert.ok(pcm.equals(before), `${name}: the original changed`);
	for (let i = 0, zeros = 0; i < capped.length; i += 2) {
		zeros = capped.readInt16LE(i) ? 0 : zeros + 1;
		if (zeros > 72_000) assert.fail(`${name}: more than 3 s of digital silence left`);
	}
	if (!cuts.length) return assert.ok(capped === pcm, `${name}: expected no change, got ${capped.length / 48} ms`);
	const kept: Buffer[] = [];
	let from = 0;
	for (const [start, end] of cuts) {
		kept.push(pcm.subarray(from, Math.round(start * 24) * 2));
		from = Math.round(end * 24) * 2;
	}
	const expected = Buffer.concat([...kept, pcm.subarray(from)]);
	assert.equal(capped.length / 48, expected.length / 48, `${name}: milliseconds left`);
	assert.ok(capped.equals(expected), `${name}: the cut is in the wrong place`);
	assert.ok(capPauses(capped) === capped, `${name}: a second pass must find nothing`);
}

const SPEECH: Part = [1000, 8000];

test("a pause of up to three seconds stays, a longer one keeps 1.5 s on each side", () => {
	assertCuts("no audio", Buffer.alloc(0));
	assertCuts("no pause", sound([10_000, 8000]));
	assertCuts("exactly 3 s", sound(SPEECH, [3000, 0], SPEECH));
	assertCuts("one frame more", sound(SPEECH, [3020, 0], SPEECH), [2500, 2520]);
	assertCuts("10 s", sound(SPEECH, [10_000, 0], SPEECH), [2500, 9500]);
});

test("every long pause is capped on its own, also at the start and end", () => {
	assertCuts("several", sound([5000, 0], SPEECH, [8000, 20], SPEECH, [2900, 0], SPEECH, [4000, 0]),
		[1500, 3500], [7500, 12_500], [20_400, 21_400]);
	assertCuts("only silence", sound([60_000, 0]), [1500, 58_500]);
	assertCuts("3 s of silence only", sound([3000, 2]));
	assertCuts("a partial last frame", sound([3000.5, 0]), [1500, 1500.5]);
});

test("digital silence is capped to the sample, wherever the frame edges are", () => {
	const lead: Part = [1000 + 7 * SAMPLE, 8000];
	const long: Part = [3000 + SAMPLE, 0];
	const middle = lead[0] + 1500;
	assertCuts("exactly 3 s between frame edges", sound(lead, [3000, 0], SPEECH));
	assertCuts("exactly 3 s at the end", sound(lead, [3000, 0]));
	assertCuts("one sample more", sound(SPEECH, long, SPEECH), [2500, 2500 + SAMPLE]);
	assertCuts("one sample more between frame edges", sound(lead, long, SPEECH), [middle, middle + SAMPLE]);
	assertCuts("one sample more at the start", sound(long, SPEECH), [1500, 1500 + SAMPLE]);
	assertCuts("one sample more at the end", sound(lead, long), [middle, middle + SAMPLE]);
	assertCuts("3.5 s between frame edges", sound([1010, 8000], [3500, 0], [1010, 8000]), [2510, 3010]);
	// The first pause is too long only by its samples, the second also by its whole frames.
	const second = lead[0] + long[0] + 1010;
	assertCuts("both kinds", sound(lead, long, [1010, 8000], [5000, 0], SPEECH),
		[middle, middle + SAMPLE], [second + 1500, second + 3500]);
	assertCuts("zeros around noise", sound([1010, 8000], [2900, 0], [2000, 20], [2900, 0], [1010, 8000]), [2510, 7310]);
});

test("a cut in low noise follows whole frames, and a click ends a pause", () => {
	assertCuts("3 s of noise between frame edges", sound([1010, 8000], [3000, 20], [1010, 8000]));
	assertCuts("3.5 s of noise between frame edges", sound([1010, 8000], [3500, 20], [1010, 8000]), [2520, 3000]);
	assertCuts("a click divides a pause", sound(SPEECH, [5000, 0], [5, 8000], [2515, 0], SPEECH), [2500, 4500]);
});

test("quiet speech and laughter stay, also beside loud speech", () => {
	assertCuts("just over -60 dBFS", sound([10_000, 33]));
	assertCuts("steady quiet voice", sound(SPEECH, [10_000, 260], SPEECH));
	assertCuts("quiet syllables", sound(SPEECH, ...repeat(25, [60, 100], [340, 20]), SPEECH));
	assertCuts("breathy laughter", sound(SPEECH, ...repeat(40, [80, 60], [140, 10]), SPEECH));
	assertCuts("quiet speech after a long pause", sound(SPEECH, [10_000, 20], ...repeat(10, [60, 100], [340, 20])),
		[2500, 9500]);
});

test("steady background noise is a pause only if it is clearly quieter than the speech", () => {
	assertCuts("room noise", sound(SPEECH, [10_000, 80], SPEECH), [2500, 9500]);
	assertCuts("noise near the speech level", sound([1000, 400], [10_000, 80], [1000, 400]));
	assertCuts("loud noise", sound(SPEECH, [10_000, 200], SPEECH));
	assertCuts("only noise", sound([10_000, 80]));
});
