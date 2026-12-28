import type { AudioPlayback } from "@oh-my-pi/pi-natives";

const SAMPLE_RATE = 24_000;
/** Count delivered audio during startup, then consecutive missing input until the note is established. */
export const EARLY_MUTE_MS = 2_000;
/** Wall-clock backstop for a device that never opens or stalls during startup. */
export const STARTUP_LIMIT_MS = 4_500;
/** After this much good input, a mute is probably intentional. */
const GOOD_INPUT_MS = 5_000;
/** The length of a mute before its first reminder, and the shortest time between reminders. */
const REMINDER_MS = 5_000;
/** Signal covers the last second of samples. In a longer silence it is left over from before a stall. */
const SIGNAL_WINDOW_MS = 1_000;
/** Refill below this much queued sound. Covers late `update` calls. */
const LOOKAHEAD_MS = 400;
/** The speaker plays its queue late, so an earlier release can cut the end of a sound. */
const DRAIN_MS = 1_000;

/** Inharmonic resonances of a pocket tape deck. Keep even the contact noise in the echo filter's bands. */
export const ALARM_HZ = [950, 1_300, 2_350] as const;
const [KEY, LATCH, SPRING] = ALARM_HZ;

/** A speaker can lose the start of a new stream, so a sound that does not repeat begins with silence. */
const LEAD_MS = 60;

// The record key goes down and the latch catches: a dry "pa" and a brighter, longer "dink".
const READY = render(260, [
	...strike(LEAD_MS, 50, KEY, 0.16),
	...strike(LEAD_MS + 80, 120, LATCH, 0.22),
]);
// One nudge for a likely intentional mute.
const REMINDER = render(180, strike(LEAD_MS, 120, KEY, 0.32));
// One measured short-short-long group, not a warning on top of a repeating alarm.
// Even the gaps between taps leave room to hear an unmuted mic through speaker bleed.
const GROUP_MS = 1_600;
const CONTINUOUS = render(GROUP_MS, [
	{ startMs: LEAD_MS, attackMs: 16, lengthMs: 100, hz: [KEY, LATCH], level: 0.33 },
	{ startMs: LEAD_MS + 260, attackMs: 16, lengthMs: 100, hz: [KEY, LATCH], level: 0.33 },
	{ startMs: LEAD_MS + 560, attackMs: 24, lengthMs: 180, hz: [KEY, LATCH], level: 0.38 },
]);

export interface Alarm {
	/** Call at least every 400 ms while recording. Only these calls supply sound, so the alarm cannot outlive them. */
	update(state: {
		/** Monotonic time since the capture started. */
		elapsedMs: number;
		/** Audio delivered so far, including digital silence but not device opening or stalls. */
		inputMs: number;
		/**
		 * The recent audio has enough signal for speech. Must be false until that is proven, and
		 * must exclude `ALARM_HZ`, or the echo of the alarm switches it off.
		 */
		signal: boolean;
		/** The microphone is proven live now, also without speech. Must exclude `ALARM_HZ` like `signal`. */
		ready: boolean;
		/** Total good input in this recording. Does not grow during a mute or a stall. */
		liveMs: number;
		/** Length of the current digital silence or stream stall. Before the input was live once, any noise ends it. */
		silenceMs: number;
	}): void;
	/** Stops the sound and discards the queue. Later calls do nothing. */
	close(): void;
}

/**
 * Plays one soft sound when the microphone first works, and an alarm when a recording gets no input.
 * A mute after enough good input only gets a short reminder every five seconds.
 */
export function createAlarm(
	Playback: new (sampleRate: number) => Pick<AudioPlayback, "write" | "stop">,
	on: {
		/** Runs before the sound starts, also when the speaker then fails. Runs again for each reminder. */
		start(kind: "continuous" | "reminder"): void;
		/** The user possibly does not hear the alarm. */
		error(error: Error): void;
		/** Runs once, before the ready sound starts. This is not an alarm. */
		ready?(): void;
		/** The user possibly did not hear the ready sound. */
		readyError?(error: Error): void;
	},
): Alarm {
	let player: Pick<AudioPlayback, "write" | "stop"> | undefined;
	let stage: "continuous" | "reminder" | undefined;
	let closed = false;
	let broken = false;
	/** The newest sound is the ready sound, so a speaker failure is not an alarm failure. */
	let cue = false;
	let announced = false;
	/** The microphone worked in this recording, so only a long digital silence is a fault. */
	let heard = false;
	// These times are on the `elapsedMs` clock.
	let now = 0;
	let queuedUntil = 0;
	let remindedAt = -Infinity;
	let retryAt = Infinity;

	function release(failure?: unknown) {
		const old = player;
		player = undefined;
		queuedUntil = 0;
		try {
			old?.stop();
		} catch (error) {
			// A write to a dead stream only says that it is closed. This is the cause.
			failure = error;
		}
		if (!failure) return;
		const error = failure instanceof Error ? failure : new Error(String(failure));
		if (cue) on.readyError?.(error);
		else on.error(error);
	}

	function play(samples: Float32Array) {
		if (broken || closed) return;
		cue = samples === READY;
		try {
			player ??= new Playback(SAMPLE_RATE);
			player.write(samples);
			queuedUntil = Math.max(queuedUntil, now) + samples.length * 1_000 / SAMPLE_RATE;
		} catch (error) {
			// Opening blocks the UI thread. Never retry on every update.
			broken = true;
			release(error);
		}
	}

	return {
		update({ elapsedMs, inputMs, signal, ready, liveMs, silenceMs }) {
			if (closed) return;
			now = Math.max(now, elapsedMs);
			if ((ready || signal) && silenceMs < SIGNAL_WINDOW_MS) {
				heard = true;
				if (stage) {
					stage = undefined;
					broken = false;
					release();
				}
				if (ready && !announced) {
					announced = true;
					on.ready?.();
					play(READY);
				} else if (now >= queuedUntil + DRAIN_MS) {
					release();
				}
				return;
			}

			// Once started, only proven live input stops the alarm, not a click or an echo.
			let next = stage;
			if (!heard) {
				if (inputMs >= EARLY_MUTE_MS || now >= STARTUP_LIMIT_MS) next = "continuous";
			} else if (liveMs < GOOD_INPUT_MS) {
				if (silenceMs >= EARLY_MUTE_MS) next = "continuous";
			} else if (silenceMs >= REMINDER_MS) next = "reminder";

			// A late call gets one reminder at most, and the next one still waits its full time.
			const due = next === "reminder"
				? silenceMs >= REMINDER_MS && now - remindedAt >= REMINDER_MS
				: next !== stage;
			if (next !== stage) broken = false;
			stage = next;
			if (next && due) {
				on.start(next);
				if (next === "continuous") {
					play(CONTINUOUS);
					// A headset can still be changing profiles. Retry a failed first group once.
					retryAt = broken ? now + GROUP_MS : Infinity;
				}
				if (next === "reminder") {
					remindedAt = now;
					play(REMINDER);
				}
			}
			// One pattern per call at most: a late call must not queue the time it missed.
			if (next === "continuous" && !due && queuedUntil - now < LOOKAHEAD_MS) {
				if (now >= retryAt) {
					retryAt = Infinity;
					broken = false;
				}
				play(CONTINUOUS);
			}
		},
		close() {
			if (closed) return;
			closed = true;
			release();
		},
	};
}

/** One contact, two decays. The little steel spring dies away well before the body. */
function strike(startMs: number, lengthMs: number, hz: number, level: number) {
	return [
		{ startMs, attackMs: 5, lengthMs, hz: [hz], level: level * 0.76 },
		{ startMs, attackMs: 3, lengthMs: 24, hz: [SPRING], level: level * 0.24 },
	];
}

/** The smooth envelope keeps each tone in a narrow band, so a filter can remove the echo. */
function render(totalMs: number, pulses: {
	startMs: number;
	/** Time from the start of the pulse to its peak. */
	attackMs: number;
	lengthMs: number;
	hz: readonly number[];
	/** Peak level of all tones together, on a 0 to 1 scale. */
	level: number;
}[]): Float32Array {
	const samples = new Float32Array(totalMs * SAMPLE_RATE / 1_000);
	for (const { startMs, attackMs, lengthMs, hz, level } of pulses) {
		const start = startMs * SAMPLE_RATE / 1_000;
		const attack = attackMs * SAMPLE_RATE / 1_000;
		const length = lengthMs * SAMPLE_RATE / 1_000;
		for (let i = 0; i < length; i++) {
			const slope = i < attack ? i / attack : (length - i) / (length - attack);
			const envelope = Math.sin(Math.PI / 2 * slope) ** 2;
			for (const tone of hz) {
				samples[start + i] += level / hz.length * envelope * Math.sin(2 * Math.PI * tone * i / SAMPLE_RATE);
			}
		}
	}
	return samples;
}
