import type { AudioCapture } from "@oh-my-pi/pi-natives";
import { openSession, storeWav } from "./archive.ts";

const SAMPLE_RATE = 24_000;
const MAX_SAMPLES = 5 * 60 * SAMPLE_RATE;
const SHORT_SAMPLES = 0.3 * SAMPLE_RATE;
/** A live source sends audio about every 50 ms. After this gap it is dead. */
const STALL_MS = 5_000;

// A muted input can still send a noise floor and clicks. Only 200 ms of signal within
// one second counts as speech; it does not need to be continuous.
const FRAME_SAMPLES = SAMPLE_RATE / 50; // 20 ms
const WINDOW_FRAMES = 50;
const SIGNAL_FRAMES = 10;
/** In 16-bit steps, the first value over -60 dBFS. */
const SIGNAL_PEAK = 33;

export interface Clip {
	/** Private WAV in the session's archive. Recordings are mono 24 kHz 16-bit; imports keep their format. */
	path: string;
	/** Seconds. */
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
	/** Seconds of audio received, at most 300. Stays 0 until the source sends audio. */
	readonly seconds: number;
	/** Peak of the newest audio chunk, on a 0 to 1 scale. */
	readonly peak: number;
	/** The last second had too little signal for speech. Always false during the first second. */
	readonly noSignal: boolean;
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
	let framePeak = 0;
	/** Numbers of the frames with signal in the last second, oldest first. */
	const signalFrames: number[] = [];
	// 14.4 MB maximum; only the written samples are saved.
	const pcm = Buffer.allocUnsafe(MAX_SAMPLES * 2);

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
		if (failure) warnings.push(`The microphone failed, so the voice note can be incomplete: ${failure instanceof Error ? failure.message : failure}`);
		try {
			const audio = pcm.subarray(0, count * 2);
			const path = storeWav(sessionId, Buffer.concat([wavHeader(audio.length), audio]), new Date());
			const clip: Clip = { path, duration: count / SAMPLE_RATE };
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
		const length = Math.min(samples.length, MAX_SAMPLES - count);
		peak = 0;
		for (let i = 0; i < length; i++) {
			const value = Math.min(32767, Math.max(-32768, Math.round(samples[i] * 32768))) || 0;
			pcm.writeInt16LE(value, count++ * 2);
			peak = Math.max(peak, Math.abs(value) / 32768);
			framePeak = Math.max(framePeak, Math.abs(value));
			if (count % FRAME_SAMPLES) continue;
			// Frames follow the sample count, so the size of the audio chunks does not matter.
			const frame = count / FRAME_SAMPLES;
			if (framePeak >= SIGNAL_PEAK) signalFrames.push(frame);
			framePeak = 0;
			if (signalFrames[0] <= frame - WINDOW_FRAMES) signalFrames.shift();
			if (signalFrames.length >= SIGNAL_FRAMES) heard = true;
		}
		if (count === MAX_SAMPLES) finish();
	});
	const watchdog = setTimeout(() => {
		finish({ failure: new Error("No audio from the microphone for five seconds. Check the input device and permissions.") });
	}, STALL_MS);
	void opening.wait().then(stream => {
		if (ended) stream.stop();
		else capture = stream;
	}).catch(error => finish({ failure: error }));

	return {
		stop: () => finish(),
		cancel: () => finish({ allowEmpty: true }),
		result: result.promise,
		get seconds() { return count / SAMPLE_RATE; },
		get peak() { return peak; },
		get noSignal() { return count >= WINDOW_FRAMES * FRAME_SAMPLES && signalFrames.length < SIGNAL_FRAMES; },
	};
}

function wavHeader(dataBytes: number): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + dataBytes, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16); // fmt chunk size
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(1, 22); // channels
	header.writeUInt32LE(SAMPLE_RATE, 24);
	header.writeUInt32LE(SAMPLE_RATE * 2, 28);
	header.writeUInt16LE(2, 32); // bytes per frame
	header.writeUInt16LE(16, 34); // bits per sample
	header.write("data", 36);
	header.writeUInt32LE(dataBytes, 40);
	return header;
}
