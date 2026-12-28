/** Recordings are mono 16-bit little-endian PCM at this rate. */
export const SAMPLE_RATE = 24_000;
/** 20 ms. The loudness of a frame is its peak. */
export const FRAME_SAMPLES = SAMPLE_RATE / 50;
/** 200 ms: enough sound for speech, too much for a click. */
export const SIGNAL_FRAMES = 10;
/** In 16-bit steps, the first value over -60 dBFS. A quieter frame is always silence. */
export const SIGNAL_PEAK = 33;

const PAUSE_SAMPLES = 3 * SAMPLE_RATE;
const PAUSE_FRAMES = PAUSE_SAMPLES / FRAME_SAMPLES;
/** Kept on each side of a cut, so it stays 1.5 s away from any sound. */
const MARGIN_SAMPLES = PAUSE_SAMPLES / 2;

// Louder frames are silence only as steady background noise. In doubt a pause stays long:
// quiet speech and laughter must never look like noise.
/** -46 dBFS. Nothing at or over it is noise. */
const NOISE_PEAK = 164;
/** Noise is at least 18 dB quieter than the note's own speech. */
const SPEECH_TO_NOISE = 8;
/** Noise stays within 8 dB of its floor. Syllables and laughter rise and fall by more. */
const NOISE_SPREAD = 2.5;

/**
 * Caps every pause longer than three seconds at three, also at the start and end, by removing its middle.
 * All other samples stay as they are. Returns `pcm` itself if there is no such pause.
 * Digital silence is exact to the sample. Low noise is judged in whole frames, so up to 40 ms more of it can stay.
 * Any louder frame ends a pause, even a click.
 */
export function capPauses(pcm: Buffer): Buffer {
	const levels = new Uint16Array(pcm.length / 2);
	const peaks = new Uint16Array(Math.ceil(levels.length / FRAME_SAMPLES)); // The last frame can be shorter.
	for (let i = 0; i < levels.length; i++) {
		levels[i] = Math.abs(pcm.readInt16LE(i * 2));
		const frame = Math.floor(i / FRAME_SAMPLES);
		peaks[frame] = Math.max(peaks[frame], levels[i]);
	}
	const speech = peaks.slice().sort().at(-SIGNAL_FRAMES) ?? 0;
	const ceiling = Math.max(SIGNAL_PEAK, Math.min(NOISE_PEAK, speech / SPEECH_TO_NOISE));
	const pauses: Run[] = [];
	for (const [first, last] of longRuns(peaks, ceiling, PAUSE_FRAMES)) {
		const floor = peaks.slice(first, last).sort()[Math.floor((last - first) / 10)];
		const limit = Math.max(SIGNAL_PEAK, Math.min(ceiling, floor * NOISE_SPREAD));
		for (const [startFrame, endFrame] of longRuns(peaks, limit, PAUSE_FRAMES, first, last)) {
			let start = startFrame * FRAME_SAMPLES;
			let end = Math.min(endFrame * FRAME_SAMPLES, levels.length);
			// The zeros next to the pause in a louder frame belong to it. Otherwise more than three seconds can stay.
			while (start > 0 && !levels[start - 1]) start--;
			while (end < levels.length && !levels[end]) end++;
			pauses.push([start, end]);
		}
	}
	// Between frame edges, digital silence can be too long without enough whole frames. Each pause is cut only once.
	for (const zeros of longRuns(levels, 1, PAUSE_SAMPLES)) {
		if (!pauses.some(([start, end]) => start <= zeros[0] && zeros[1] <= end)) pauses.push(zeros);
	}
	if (!pauses.length) return pcm;
	pauses.sort((a, b) => a[0] - b[0]);
	const kept: Buffer[] = [];
	let from = 0;
	for (const [start, end] of pauses) {
		kept.push(pcm.subarray(from * 2, (start + MARGIN_SAMPLES) * 2));
		from = end - MARGIN_SAMPLES;
	}
	return Buffer.concat([...kept, pcm.subarray(from * 2)]);
}

/** The first position and the one after the last. */
type Run = [start: number, end: number];

/** Every run of more than `length` values under `limit`. */
function longRuns(values: Uint16Array, limit: number, length: number, from = 0, to = values.length): Run[] {
	const runs: Run[] = [];
	let start = from;
	for (let i = from; i <= to; i++) {
		if (i < to && values[i] < limit) continue;
		if (i - start > length) runs.push([start, i]);
		start = i + 1;
	}
	return runs;
}
