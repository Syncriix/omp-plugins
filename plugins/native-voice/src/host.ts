import { readFileSync } from "node:fs";
import type { ExtensionContext, InteractiveMode } from "@oh-my-pi/pi-coding-agent";
import type { STTController, SttCallbacks, SttTarget } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { installInlineView, type InlineView } from "./inline-view.ts";
import type { Clip } from "./recorder.ts";

export type Mode = "hold" | "toggle";
export interface NativeMeter {
	/** Tern draws the clock and live waveform beside the microphone. */
	native?: boolean;
	level(peak: number): void;
	close(): void;
}
export interface VoiceControls {
	begin(mode: Mode, meter: NativeMeter): boolean;
	end(): void;
	cancel(quiet?: boolean): void;
}
export interface VoiceHost {
	readonly inline?: InlineView;
	dictationEnabled?(): boolean;
	toggle(): Promise<void>;
	canSend(): boolean;
	attach(clip: Clip, send: boolean): void;
	detach(): void;
}

// The extension UI only exposes text edits. OMP 19.8.11 routes getEditorText through
// the active InteractiveMode.composer getter. Capture its receiver during that one
// synchronous read, restoring the descriptor even if the UI is already tearing down.
function currentMode(ctx: ExtensionContext, prototype: InteractiveMode): InteractiveMode | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(prototype, "composer");
	if (!descriptor?.get || !descriptor.configurable) return;
	let mode: InteractiveMode | undefined;
	const get = descriptor.get;
	try {
		Object.defineProperty(prototype, "composer", {
			...descriptor,
			get(this: InteractiveMode) {
				mode = this;
				return get.call(this);
			},
		});
		ctx.ui.getEditorText();
	} finally {
		Object.defineProperty(prototype, "composer", descriptor);
	}
	return mode;
}

/** Adapt OMP's existing Tern gestures. Do not synthesize keypresses, click the UI or start STT. */
export function bindHost(ctx: ExtensionContext, controls: VoiceControls, modePrototype: InteractiveMode,
	proto: STTController): VoiceHost {
	const mode = currentMode(ctx, modePrototype);
	const editor = mode?.composer;
	const { start, toggle } = proto;
	if (!mode || mode.sessionManager !== ctx.sessionManager || !editor || typeof editor.attachAudio !== "function"
		|| typeof editor.submit !== "function" || typeof mode.handleSTTToggle !== "function"
		|| typeof mode.dictationSpaceHold !== "function"
		|| !Object.getOwnPropertyDescriptor(proto, "state")?.get
		|| ![start, toggle, proto.stop, proto.dispose].every(fn => typeof fn === "function")) {
		throw new Error("OMP's dictation interface changed");
	}
	let owner: STTController | undefined;
	let ignoreRelease = false;
	function begin(controller: STTController, cb: SttCallbacks, trigger: Mode) {
		if (owner) {
			if (trigger === "hold") ignoreRelease = true;
			else controls.end();
			return;
		}
		if (controller.state !== "idle") return;
		const terminal = mode?.shell?.host;
		const native = terminal?.native === true;
		// The native host doesn't request window focus events itself. Only request
		// them for a hold, never while someone walks away with F4 recording.
		const focusDriver = trigger === "hold" && native ? terminal.driver : undefined;
		// Only this controller, only for the lifetime of our recording. Tern reads
		// state before routing its next click to stop() and when blocking /live.
		const originalDispose = controller.dispose;
		const removeFocus = trigger === "hold" ? mode?.shell?.interceptInput(event => {
			// Tern can end a hold when focus is lost rather than on a physical release.
			if (event.type === "focus" && !event.focused) controls.cancel();
			return false;
		}) : undefined;
		const close = () => {
			if (owner !== controller) return;
			owner = undefined;
			ignoreRelease = false;
			removeFocus?.();
			focusDriver?.writeRaw("\x1b[?1004l");
			for (const key of ["state", "stop", "dispose"]) Reflect.deleteProperty(controller, key);
			cb.onStateChange("idle");
		};
		owner = controller;
		Object.defineProperties(controller, {
			state: { configurable: true, value: "recording" },
			stop: { configurable: true, value: async () => {
				if (ignoreRelease) ignoreRelease = false;
				else controls.end();
			} },
			dispose: { configurable: true, value: () => {
				try { controls.cancel(true); } finally { close(); originalDispose.call(controller); }
			} },
		});
		try {
			focusDriver?.writeRaw("\x1b[?1004h");
			if (!controls.begin(trigger, { native, close, level: peak => cb.onLevel?.(peak) })) return close();
			cb.onStateChange("recording");
		} catch (error) {
			controls.cancel();
			close();
			cb.showWarning(`Voice note: ${error}`);
		}
	}

	// Only route the main composer's gestures. RPC, secondary editors and models
	// without audio keep their original dictation implementation.
	const accepts = (target: SttTarget) => target === editor && (owner || ctx.model?.input.includes("audio"));
	const onStart: STTController["start"] = async function (this: STTController, target, cb) {
		// A secondary editor may share this controller. Don't let its original
		// start() open a second microphone or its release stop our capture.
		if (this === owner && target !== editor) {
			ignoreRelease = true;
			return;
		}
		if (!accepts(target)) return start.call(this, target, cb);
		begin(this, cb, cb.manualSubmit ? "toggle" : "hold");
	};
	const onToggle: STTController["toggle"] = async function (this: STTController, target, cb) {
		if (this === owner && target !== editor) return;
		if (!accepts(target)) return toggle.call(this, target, cb);
		begin(this, cb, "toggle");
	};
	proto.start = onStart;
	proto.toggle = onToggle;
	// The words belong to this interactive view only. Losing the renderer must not break capture.
	const inline = installInlineView(mode, ctx);
	return {
		inline,
		dictationEnabled: () => mode.dictationSpaceHold(editor).enabled(),
		toggle: () => mode.handleSTTToggle(),
		canSend: () => mode.shell.focused() === editor.field && !mode.shell.overlays.open()
			&& !mode.focusedAgentId && !mode.collabGuest && !mode.isBtwFocused && !mode.tangentFocus
			&& !mode.session.isCompacting && !editor.draftMode() && !editor.address()
			&& !editor.chips().some(chip => editor.attachmentProgress(chip) !== undefined),
		attach(clip, send) {
			// Native notes are finalized PCM WAVs. Insert the bytes and submit in the
			// same task: an async path paste could otherwise send a text-only turn.
			const wav = readFileSync(clip.path);
			const data = wav.toString("base64");
			// The Tern attachment preview expects normalized peaks. Sample the mono
			// PCM in the archived note; the full, unmodified bytes go to the model.
			const waveform = Array<number>(32).fill(0);
			const samples = Math.floor((wav.length - 44) / 2);
			const stride = Math.max(1, Math.floor(samples / 32000));
			for (let i = 0; i < samples; i += stride) {
				const bar = Math.floor(i * waveform.length / samples);
				waveform[bar] = Math.max(waveform[bar], Math.abs(wav.readInt16LE(44 + i * 2)));
			}
			const scale = Math.max(1, ...waveform);
			editor.attachAudio({ type: "audio", mimeType: "audio/wav", data, sourcePath: clip.path,
				durationSeconds: clip.duration }, {
				link: clip.path, duration: clip.duration, waveform: waveform.map(peak => Math.sqrt(peak / scale)),
			});
			if (send) editor.submit();
		},
		detach() {
			inline?.detach();
			if (owner) controls.cancel();
			if (proto.start === onStart) proto.start = start;
			if (proto.toggle === onToggle) proto.toggle = toggle;
		},
	};
}
