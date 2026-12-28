import type { AudioCapture } from "@oh-my-pi/pi-natives";
import { openSession, storeWav } from "./archive.ts";
import { ALARM_HZ } from "./alarm.ts";
import { capPauses, FRAME_SAMPLES, SAMPLE_RATE, SIGNAL_FRAMES, SIGNAL_PEAK } from "./pauses.ts";

const MAX_SAMPLES = 5 * 60 * SAMPLE_RATE;
const SHORT_SAMPLES = 0.3 * SAMPLE_RATE;
// Leave time for the alarm to sound even if the device never delivers PCM.
const STALL_MS = 12_000;

// A muted input can still send a noise floor and clicks. Only 200 ms of signal within
// one second counts as speech; it does not need to be continuous.
const WINDOW_FRAMES = 50;
/** Cover a one-shot sound, the playback queue and a delayed headset echo. */
const ECHO_TAIL_SAMPLES = 1.5 * SAMPLE_RATE;

// A live microphone always carries some room noise, also before the user speaks. A muted or
// connecting headset sends values up to 2. A click or an escaped edge of our own sound fills
// a few frames, so 100 ms of noise within 200 ms proves that the input is live.
const FLOOR_PEAK = 2;
/** Faint echoes can lift dither a few counts without dominating a frame. */
const FAINT_ECHO_PEAK = 5;
const READY_FRAMES = 5;
const READY_WINDOW_FRAMES = 10;
/** A noise gate can empty a normal pause. After this much digital silence, or time without samples, the input is lost. */
const DROPOUT_MS = 1_000;
/** Samples normally come about every 50 ms. After a longer gap, count the time that has no samples. */
const GAP_MS = 200;

// Check the alarm and its adjacent 50 Hz bins on a copy of each 20 ms frame's
// energy. The speaker envelope and resampling can spread the sound between bins.
const ALARM_COEFFICIENTS = ALARM_HZ.flatMap(hz => [hz - 50, hz, hz + 50])
	.map(hz => 2 * Math.cos(2 * Math.PI * hz / SAMPLE_RATE));
function alarmEcho(pcm: Buffer, end: number, nearFloor: boolean) {
	// Compare against adjacent-pair energy: high-frequency dither can otherwise hide faint
	// bleed just strong enough to lift a muted input over the digital floor.
	let energy = 0;
	let last = pcm.readInt16LE(2 * (end - 1));
	for (let n = end - FRAME_SAMPLES; n < end; n++) {
		const sample = pcm.readInt16LE(2 * n);
		energy += ((sample + last) / 2) ** 2;
		last = sample;
	}
	let tones = 0;
	for (const coefficient of ALARM_COEFFICIENTS) {
		let prior = 0, previous = 0;
		for (let n = end - FRAME_SAMPLES; n < end; n++) {
			const sample = pcm.readInt16LE(2 * n);
			const current = sample + coefficient * previous - prior;
			prior = previous;
			previous = current;
		}
		tones += previous * previous + prior * prior - coefficient * previous * prior;
	}
	// A tone mixed with the digital floor need not dominate the frame. At normal levels
	// require a majority, so speech with energy in the same band still counts.
	return 2 * tones > (nearFloor ? 0.16 : 0.55) * FRAME_SAMPLES * Math.max(1, energy);
}

export interface Clip {
	/**
	 * Private WAV in the session's archive. Recordings are mono 24 kHz 16-bit; imports keep their format.
	 * Long pauses in a recording are capped at three seconds; `storeWav` then keeps the original separately.
	 */
	path: string;
	/** Seconds of audio in the file at `path`. */
	duration: number;
	/** Set on a new recording that is saved but short, almost silent or possibly incomplete. Text for the user. */
	warning?: string;
}

export interface Recording {
	/** Ends the recording. The audio is on disk when this returns. */
	stop(): void;
	/** Same as `stop()`, but a recording with no audio settles as `undefined`, not as an error. */
	cancel(): void;
	/**
	 * The saved clip, also when the microphone failed after it sent some audio.
	 * Rejects only if no audio arrived or the file could not be written.
	 * Can settle before `stop()`, so attach handlers immediately.
	 */
	result: Promise<Clip | undefined>;
	/** Seconds of audio received, at most 300, long pauses included. Stays 0 until the source sends audio. */
	readonly seconds: number;
	/** Peak of the newest audio chunk, on a 0 to 1 scale. */
	readonly peak: number;
	/** The last second had too little signal for speech. Always false during the first second. */
	readonly noSignal: boolean;
	/** A rolling window, not the lifetime "heard" flag. False until signal is proven. */
	readonly signal: boolean;
	/**
	 * The microphone is live now, also when nobody speaks. False until that is proven, and again
	 * after one second of digital silence or without samples.
	 */
	readonly ready: boolean;
	/**
	 * Total live input in this recording. Includes pauses shorter than one second. Excludes
	 * longer digital silence, stalls and our own sounds. Never decreases.
	 */
	readonly liveMs: number;
	/**
	 * Current digital silence. After the input was live once, only new proof ends it, not a click
	 * or our own sound. Before that, any noise ends it: the input is possibly connecting.
	 * Includes a stall after live input only when samples return. Add the time of a current stall.
	 */
	readonly silenceMs: number;
	/** Ignore our own alarm in subsequent signal decisions. Saved samples are never filtered. */
	alarmStarted(): void;
	/** Same for the ready sound, but keeps the speech that is already proven. */
	cueStarted(): void;
}

/** OMP opens the mic off-thread. Cancel the pending open or stop the stream, never both. */
export function startRecording(microphone: Pick<typeof AudioCapture, "open">, sessionId: string): Recording {
	// If the archive is not usable, fail before the user speaks.
	openSession(sessionId);
	const result = Promise.withResolvers<Clip | undefined>();
	let capture: AudioCapture | undefined;
	let ended = false;
	let count = 0;
	let peak = 0;
	let heard = false;
	/** After first playback, always check the tone bins. Guard weak and partial frames during playback and its tail. */
	let guardUntil = 0;
	let live = false;
	let liveFrames = 0;
	let floorFrames = 0;
	/** Time without samples in the current silence. */
	let stalledMs = 0;
	let lastAudio = 0;
	let lostInput = false;
	let framePeak = 0;
	let loudSamples = 0;
	/** Numbers of the frames with signal in the last second, oldest first. */
	const signalFrames: number[] = [];
	/** Numbers of the recent frames that carry noise, oldest first. Empty while the input is live. */
	const proof: number[] = [];
	// 14.4 MB maximum; only the written samples are saved.
	const pcm = Buffer.allocUnsafe(MAX_SAMPLES * 2);

	/** The evidence from before a dropout says nothing about the input after it. */
	function dropInput() {
		live = false;
		proof.length = 0;
		signalFrames.length = 0;
	}

	function finish({ failure, allowEmpty = false }: { failure?: unknown; allowEmpty?: boolean } = {}) {
		if (ended) return;
		ended = true;
		clearTimeout(watchdog);
		try {
			if (capture) capture.stop();
			else opening.cancel();
		} catch (error) {
			failure ??= error; // Still save the audio.
		}
		if (!count) {
			if (failure) result.reject(failure);
			else if (allowEmpty) result.resolve(undefined);
			else result.reject(new Error("No audio arrived from the microphone, so there is nothing to save."));
			return;
		}
		const warnings: string[] = [];
		if (count === MAX_SAMPLES) warnings.push("Five-minute limit reached. Later speech was not recorded.");
		if (count < SHORT_SAMPLES) warnings.push("The voice note is shorter than 0.3 seconds.");
		else if (!heard) warnings.push("The voice note has little or no sound. Is the microphone muted?");
		else if (lostInput) warnings.push("At least five seconds of audio were missing. Review this note before sending.");
		if (failure) warnings.push(`The microphone failed, so the voice note can be incomplete: ${failure instanceof Error ? failure.message : failure}`);
		try {
			const original = pcm.subarray(0, count * 2);
			const savedAt = new Date();
			let audio = capPauses(original);
			let path: string | undefined;
			if (audio !== original) {
				try {
					path = storeWav(sessionId, wavFile(audio), savedAt, wavFile(original));
				} catch {
					// Without a safe place for the original, the clip itself must have all of the audio.
					audio = original;
					warnings.push("Long pauses stay in this voice note, because its original could not be saved separately.");
				}
			}
			path ??= storeWav(sessionId, wavFile(audio), savedAt);
			const clip: Clip = { path, duration: audio.length / 2 / SAMPLE_RATE };
			if (warnings.length) clip.warning = warnings.join(" ");
			result.resolve(clip);
		} catch (error) {
			result.reject(new Error(`Could not save the voice note: ${error instanceof Error ? error.message : error}`, { cause: error }));
		}
	}

	const opening = microphone.open(SAMPLE_RATE, (error, samples) => {
		if (ended) return;
		if (error) return finish({ failure: error });
		if (!samples.length) return;
		watchdog.refresh();
		const now = performance.now();
		const gapMs = now - lastAudio;
		if (gapMs >= DROPOUT_MS) dropInput();
		lastAudio = now;
		// A blocked thread also makes a gap, but its samples come later without delay and cancel it.
		if (liveFrames && (stalledMs || gapMs >= GAP_MS)) {
			stalledMs = Math.max(0, stalledMs + gapMs - samples.length * 1000 / SAMPLE_RATE);
		}
		const length = Math.min(samples.length, MAX_SAMPLES - count);
		peak = 0;
		for (let i = 0; i < length; i++) {
			const value = Math.min(32767, Math.max(-32768, Math.round(samples[i] * 32768))) || 0;
			pcm.writeInt16LE(value, count++ * 2);
			const magnitude = Math.abs(value);
			peak = Math.max(peak, magnitude / 32768);
			framePeak = Math.max(framePeak, magnitude);
			if (magnitude >= SIGNAL_PEAK) loudSamples++;
			if (count % FRAME_SAMPLES) continue;
			// Frames follow the sample count, so the size of the audio chunks does not matter.
			const frame = count / FRAME_SAMPLES;
			const floor = framePeak <= FLOOR_PEAK;
			const guarded = count <= guardUntil;
			const echo = !floor && guardUntil > 0 && alarmEcho(pcm, count, guarded && framePeak <= FAINT_ECHO_PEAK);
			// A few milliseconds of a tap straddling two frames can escape the tone bins.
			// During playback, require at least 5 ms above threshold to credit a 20 ms frame.
			if (!echo && loudSamples >= (guarded ? FRAME_SAMPLES / 4 : 1)) signalFrames.push(frame);
			framePeak = loudSamples = 0;
			if (signalFrames[0] <= frame - WINDOW_FRAMES) signalFrames.shift();
			if (signalFrames.length >= SIGNAL_FRAMES) heard = true;

			if (floor) {
				floorFrames++;
				const silenceMs = floorFrames * 20 + stalledMs;
				if (silenceMs >= 5 * DROPOUT_MS) lostInput = true;
				if (live && silenceMs >= DROPOUT_MS) dropInput();
			} else if (!echo) {
				if (live) liveFrames += floorFrames + 1; // The silence before this frame was only a pause.
				else proof.push(frame);
				if (live || !liveFrames) floorFrames = stalledMs = 0;
			}
			if (live) continue;
			if (proof[0] <= frame - READY_WINDOW_FRAMES) proof.shift();
			// A noise gate can leave only short syllables. Speech is proof too.
			if (proof.length < READY_FRAMES && signalFrames.length < SIGNAL_FRAMES) continue;
			live = true;
			if (guardUntil === Infinity) guardUntil = count + ECHO_TAIL_SAMPLES;
			liveFrames += proof.length;
			floorFrames = stalledMs = 0;
			proof.length = 0;
		}
		if (count === MAX_SAMPLES) finish();
	});
	const watchdog = setTimeout(() => {
		finish({ failure: new Error("No audio from the microphone for twelve seconds. Check the input device and permissions.") });
	}, STALL_MS);
	void opening.wait().then(stream => {
		if (ended) stream.stop();
		else capture = stream;
	}).catch(error => finish({ failure: error }));

	return {
		stop: () => finish(),
		cancel: () => finish({ allowEmpty: true }),
		result: result.promise,
		alarmStarted() {
			if (!guardUntil) signalFrames.length = 0;
			proof.length = 0; // Our own sound must not complete a proof that started before it.
			guardUntil = Infinity; // The alarm can repeat until the microphone is live again.
		},
		cueStarted() { guardUntil = count + ECHO_TAIL_SAMPLES; },
		get seconds() { return count / SAMPLE_RATE; },
		get peak() { return peak; },
		get signal() { return signalFrames.length >= SIGNAL_FRAMES; },
		get ready() { return live && performance.now() - lastAudio < DROPOUT_MS; },
		get liveMs() { return liveFrames * 20; },
		get silenceMs() { return floorFrames * 20 + stalledMs; },
		get noSignal() { return count >= WINDOW_FRAMES * FRAME_SAMPLES && signalFrames.length < SIGNAL_FRAMES; },
	};
}

function wavFile(audio: Buffer): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + audio.length, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16); // fmt chunk size
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(1, 22); // channels
	header.writeUInt32LE(SAMPLE_RATE, 24);
	header.writeUInt32LE(SAMPLE_RATE * 2, 28);
	header.writeUInt16LE(2, 32); // bytes per frame
	header.writeUInt16LE(16, 34); // bits per sample
	header.write("data", 36);
	header.writeUInt32LE(audio.length, 40);
	return Buffer.concat([header, audio]);
}
