const CONTROLS = {
	hold: "Release sends · Esc keeps",
	toggle: "F4 / F8 attach · Esc keeps for later",
};

// Every bar comes from one glyph family, so silence takes the same space as speech.
const BARS = "▁▂▃▄▅▆▇█";
/** Bar heights at full volume, as indexes into BARS. */
const WAVE = [2, 4, 3, 6, 5, 7, 6, 4, 7, 5, 3, 2];

/**
 * The recording widget, always one row. Tern draws it in a proportional font, where even
 * equal-length text changes width. Keep the controls first, and anything that changes after them.
 */
export function recordingRows(input: {
	mode: "hold" | "toggle";
	/** Seconds of audio received; 0 while the microphone opens. */
	seconds: number;
	/** Peak of the newest audio, on a 0 to 1 scale. */
	peak: number;
	/** The microphone sends audio, but too little for speech. */
	noSignal?: boolean;
	stopping: boolean;
	/** Tern already displays the actual wave, elapsed time and Stop button. */
	native?: boolean;
}): string[] {
	if (input.stopping) return ["Finishing voice note…"];
	const controls = CONTROLS[input.mode];
	if (!input.seconds) return [`${controls}   Opening microphone…`];
	const warning = input.noSignal && "No mic signal · Check mute";
	if (input.native) return [warning ? `${controls}   ${warning}` : controls];
	const seconds = Math.floor(input.seconds);
	const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
	// Square root lifts quiet speech off the baseline.
	const volume = Math.sqrt(Math.min(1, input.peak));
	const wave = WAVE.map(height => BARS[Math.round(volume * height)]).join("");
	return [`${controls}   REC ${elapsed}  ${warning || wave}`];
}
