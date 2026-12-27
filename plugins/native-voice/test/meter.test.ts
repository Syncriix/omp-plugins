import assert from "node:assert/strict";
import { test } from "node:test";
import { recordingRows } from "../src/meter.ts";

const BARS = "▁▂▃▄▅▆▇█";
const PEAKS = [0, 0.001, 0.02, 0.1, 0.25, 0.5, 0.8, 1];
const MODES = [
	["hold", "Release sends · Esc keeps   "],
	["toggle", "F4 / F8 attach · Esc keeps for later   "],
] as const;

function row(mode: "hold" | "toggle", seconds: number, peak: number, stopping = false): string {
	const rows = recordingRows({ mode, seconds, peak, stopping });
	assert.equal(rows.length, 1);
	assert.doesNotMatch(rows[0], /\p{Cc}/u);
	return rows[0];
}

test("controls come first and never change while the time and volume do", () => {
	for (const [mode, controls] of MODES) {
		assert.equal(row(mode, 0, 0), `${controls}Opening microphone…`);
		for (const [seconds, elapsed] of [[0.1, "0:00"], [9.99, "0:09"], [59.9, "0:59"], [65.4, "1:05"], [300, "5:00"]] as const) {
			for (const peak of PEAKS) {
				const text = row(mode, seconds, peak);
				const prefix = `${controls}REC ${elapsed}  `;
				assert.ok(text.startsWith(prefix), text);
				assert.match(text.slice(prefix.length), /^[▁-█]{12}$/);
			}
		}
	}
});

test("Tern's native meter only gets a stationary shortcut legend, not another timer", () => {
	for (const [mode, controls] of MODES) {
		for (const peak of PEAKS) {
			assert.deepEqual(recordingRows({ mode, peak, seconds: 100, stopping: false, native: true }), [controls.trim()]);
		}
	}
});

test("the waveform is flat in silence, visible for quiet speech and only rises with volume", () => {
	// The wave is the last word of the row.
	const waves = PEAKS.map(peak => [...row("hold", 1, peak).split(" ").at(-1)!].map(bar => BARS.indexOf(bar)));
	assert.ok(waves[0].every(height => height === 0));
	assert.ok(waves[PEAKS.indexOf(0.02)].some(height => height > 0));
	assert.equal(Math.max(...waves.at(-1)!), BARS.length - 1);
	for (let i = 1; i < waves.length; i++) {
		assert.ok(waves[i].every((height, bar) => height >= waves[i - 1][bar]), `peak ${PEAKS[i]}`);
	}
});

test("a missing signal shows after controls that stay in place, and fits 80 columns", () => {
	for (const [mode, controls] of MODES) {
		for (const [native, clock] of [[false, "REC 1:05  "], [true, ""]] as const) {
			const input = { mode, seconds: 65.4, peak: 0, native, noSignal: true };
			const [text] = recordingRows({ ...input, stopping: false });
			assert.equal(text, `${controls}${clock}No mic signal · Check mute`);
			assert.ok(text.length <= 80, text);
			assert.deepEqual(recordingRows({ ...input, stopping: true }), ["Finishing voice note…"]);
		}
	}
});

test("finishing shows one steady row without controls that no longer apply", () => {
	for (const [mode] of MODES) {
		for (const peak of PEAKS) assert.equal(row(mode, 65.4, peak, true), "Finishing voice note…");
	}
});
