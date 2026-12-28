const CONTROLS = {
	hold: "Release sends · Esc keeps",
	toggle: "F4 / F8 attach · Esc keeps for later",
};

// Every bar comes from one glyph family, so silence takes the same space as speech.
const BARS = "▁▂▃▄▅▆▇█";
/** Bar heights at full volume, as indexes into BARS. */
const WAVE = [2, 4, 3, 6, 5, 7, 6, 4, 7, 5, 3, 2];

/** Text that takes the place of the waveform. */
const STATUS = {
	/** Not proven live yet, and still within the time that a headset needs to connect. */
	connecting: "Connecting microphone…",
	/** Never became live, or stopped sending sound. */
	muted: "No mic signal · Check mute",
	/** Live, but for a long time without any speech. */
	quiet: "No speech yet · Check mic",
	live: "",
};
export type MicState = keyof typeof STATUS;

/**
 * The recording widget, always one row. Tern draws it in a proportional font, where even
 * equal-length text changes width. Keep the controls first, and anything that changes after them.
 */
export function recordingRows(input: {
	mode: "hold" | "toggle";
	mic: MicState;
	/** Seconds of audio received, including silence while the microphone connects. */
	seconds: number;
	/** Peak of the newest audio, on a 0 to 1 scale. */
	peak: number;
	review?: boolean;
	speakerFailed?: boolean;
	stopping: boolean;
	/** Tern already displays the actual wave, elapsed time and Stop button. */
	native?: boolean;
}): string[] {
	if (input.stopping) return ["Finishing voice note…"];
	const controls = input.review && input.mode === "hold" ? "Release attaches · Esc keeps" : CONTROLS[input.mode];
	const status = input.speakerFailed ? "Mic alarm unavailable · Check input" : STATUS[input.mic];
	// A running clock looks like an invitation to speak, so it waits until the microphone is live or missing.
	if (input.native || !input.seconds || input.mic === "connecting") {
		return [status ? `${controls}   ${status}` : controls];
	}
	const seconds = Math.floor(input.seconds);
	const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
	// Square root lifts quiet speech off the baseline.
	const volume = Math.sqrt(Math.min(1, input.peak));
	const wave = WAVE.map(height => BARS[Math.round(volume * height)]).join("");
	return [`${controls}   REC ${elapsed}  ${status || wave}`];
}
