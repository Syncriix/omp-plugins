import assert from "node:assert/strict";
import { test } from "node:test";
import { recordingRows, type MicState } from "../src/meter.ts";

const BARS = "▁▂▃▄▅▆▇█";
const PEAKS = [0, 0.001, 0.02, 0.1, 0.25, 0.5, 0.8, 1];
const MODES = [
	["hold", "Release sends · Esc keeps   "],
	["toggle", "F4 / F8 attach · Esc keeps for later   "],
] as const;

function row(mode: "hold" | "toggle", seconds: number, peak: number, { mic = "live" as MicState, stopping = false } = {}): string {
	const rows = recordingRows({ mode, mic, seconds, peak, stopping });
	assert.equal(rows.length, 1);
	assert.doesNotMatch(rows[0], /\p{Cc}/u);
	return rows[0];
}

test("controls come first and never change while the time and volume do", () => {
	for (const [mode, controls] of MODES) {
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

test("a connecting microphone shows one steady row, without a clock that invites speech", () => {
	for (const [mode, controls] of MODES) {
		for (const native of [false, true]) {
			for (const [seconds, peak] of [[0, 0], [0.02, 0], [0.54, 0.00006], [1.4, 0.5]]) {
				assert.deepEqual(recordingRows({ mode, mic: "connecting", seconds, peak, native, stopping: false }),
					[`${controls}Connecting microphone…`]);
			}
		}
	}
});

test("Tern's native meter only gets a stationary shortcut legend, not another timer", () => {
	for (const [mode, controls] of MODES) {
		for (const peak of PEAKS) {
			assert.deepEqual(recordingRows({ mode, mic: "live", peak, seconds: 100, stopping: false, native: true }), [controls.trim()]);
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

test("a missing signal or long quiet shows after controls that stay in place, and fits 80 columns", () => {
	for (const [mode, controls] of MODES) {
		for (const [mic, status] of [["muted", "No mic signal · Check mute"], ["quiet", "No speech yet · Check mic"]] as const) {
			for (const [native, seconds, clock] of [[false, 65.4, "REC 1:05  "], [true, 65.4, ""], [false, 0, ""], [true, 0, ""]] as const) {
				const input = { mode, mic, seconds, peak: 0, native };
				const [text] = recordingRows({ ...input, stopping: false });
				assert.equal(text, `${controls}${clock}${status}`);
				assert.ok(text.length <= 80, text);
				assert.deepEqual(recordingRows({ ...input, stopping: true }), ["Finishing voice note…"]);
			}
		}
	}
});

test("after an alarm, only a hold changes its controls, because its release no longer sends", () => {
	for (const mic of ["live", "muted"] as const) {
		const input = { mic, seconds: 1, peak: 0, native: true, review: true, stopping: false };
		assert.match(recordingRows({ ...input, mode: "hold" })[0], /^Release attaches · Esc keeps/);
		assert.match(recordingRows({ ...input, mode: "toggle" })[0], /^F4 \/ F8 attach · Esc keeps for later/);
	}
});

test("finishing shows one steady row without controls that no longer apply", () => {
	for (const [mode] of MODES) {
		for (const mic of ["connecting", "live", "quiet", "muted"] as const) {
			for (const peak of PEAKS) assert.equal(row(mode, 65.4, peak, { mic, stopping: true }), "Finishing voice note…");
		}
	}
});
