import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { listClips } from "./archive.ts";
import type { Mode, NativeMeter, VoiceControls, VoiceHost } from "./host.ts";
import { recordingRows, type MicState } from "./meter.ts";
import type { Clip, Recording } from "./recorder.ts";
import { EARLY_MUTE_MS, STARTUP_LIMIT_MS, type Alarm } from "./alarm.ts";

const WIDGET = "native-voice";
const COMMANDS = [
	{ value: "help", description: "Check this model and the available recording controls" },
	{ value: "list", description: "Choose a saved voice note from this chat" },
	{ value: "recover", description: "Attach the latest note, or give its number from /voice list" },
	{ value: "cancel", description: "Keep the recording on disk without attaching it" },
];
const REPEAT_GAP_MS = 250;
// Tern can report hold-end just before the Esc or other key that ended the hold.
const RELEASE_GRACE_MS = 120;
/** This much digital silence or stream stall is a lost signal, not a pause between words. */
const LOST_MS = 1_000;
/** A live microphone without any speech for this long is possibly the wrong one. */
const QUIET_MS = 5_000;

// Tern and other terminals can send legacy keys or CSI sequences. Strip lock flags,
// not actual modifiers. Never mistake Alt+F4 or a key-up report for F4.
function recordingControl(raw: string) {
	if (raw === "\x1b" || raw === "\x03") return "keep";
	if (raw === "\x11") return "finish";
	if (raw === "\x1bOS") return "toggle";
	if (raw === " ") return "space";
	const match = /^\x1b\[(\d+)(?:;(\d+)(?::([123]))?)?([u~S])$/.exec(raw);
	if (!match || match[3] === "3") return;
	const modifiers = (Number(match[2] ?? 1) - 1) & ~(64 | 128);
	if (match[4] === "~") return /^(14|19)$/.test(match[1]) && !modifiers ? "toggle" : undefined;
	if (match[4] === "S") return match[1] === "1" && !modifiers ? "toggle" : undefined;
	if (!modifiers && match[1] === "27") return "keep";
	if (!modifiers && match[1] === "32") return "space";
	if (modifiers !== 4) return;
	if (match[1] === "99") return "keep";
	if (match[1] === "113" || match[1] === "13") return "finish";
}

type Connect = (ctx: ExtensionContext, controls: VoiceControls) => Promise<VoiceHost>;

export interface Alerts {
	create(on: {
		/** An alarm, also a single reminder. */
		start(kind: "continuous" | "reminder"): void;
		error(error: Error): void;
		/** The microphone is live. Runs before the ready sound, which is not an alarm. */
		ready(): void;
		readyError(error: Error): void;
	}): Alarm;
}

export function registerVoice(pi: ExtensionAPI, record: (session: string) => Recording, connect?: Connect, alerts?: Alerts) {
	let active: { end(): void; keep(quiet?: boolean): void; key(): void } | undefined;
	let host: VoiceHost | undefined;
	let inAgentView = false;
	let waiting: Clip | undefined;

	function permitted(ctx: ExtensionContext) {
		if (!ctx.hasUI || ctx.mode !== "tui" || !ctx.ui.composer) {
			ctx.ui.notify("Voice notes need the interactive OMP composer.", "warning");
		} else if (inAgentView) {
			ctx.ui.notify("Return to the main chat for voice notes.", "warning");
		} else if (!ctx.model?.input.includes("audio")) {
			ctx.ui.notify("Choose a model with audio input in /model before recording.", "warning");
		} else return true;
		return false;
	}

	function attach(ctx: ExtensionContext, clip: Clip, send = false) {
		const { ui } = ctx;
		if (ctx.getPendingToolApprovals().length) {
			waiting = clip;
			ui.notify("Voice note saved. After the approval, press F4 to attach it.", "info");
			return;
		}
		waiting = undefined;
		if (host) {
			const safe = send && !clip.warning && ctx.model?.input.includes("audio") && host.canSend()
				&& !/^\s*(?:[!/$?]|->|=>)/.test(ui.getEditorText());
			host.attach(clip, !!safe);
			if (send && !safe && !clip.warning) ui.notify("Voice note attached for review, not sent.", "info");
		} else {
			// The public API can paste files, but cannot safely submit them on release.
			ui.pasteToEditor(clip.path);
			if (ui.getEditorText().includes(clip.path)) {
				ui.notify("Cut and paste the WAV path in the focused composer to attach it.", "warning");
			}
		}
		if (clip.warning) ui.notify(clip.warning, "warning");
		if (!ctx.model?.input.includes("audio")) ui.notify("Switch back to an audio-input model before sending.", "warning");
	}

	function begin(ctx: ExtensionContext, mode: Mode, meter?: NativeMeter) {
		if (active || !permitted(ctx)) return false;
		const { ui } = ctx;
		const session = ctx.sessionManager.getSessionId();
		const draft = ui.getEditorText();
		const model = ctx.model?.id;
		const provider = ctx.model?.provider;
		let recording: Recording;
		try {
			recording = record(session);
		} catch (error) {
			ui.notify(`Cannot start microphone: ${error}`, "error");
			return false;
		}
		let stopping = false;
		let auto = mode === "hold";
		const started = performance.now();
		let lastAudio = started;
		let received = 0;
		/** The microphone was live at least once in this recording. */
		let proven = false;
		let spoken = false;
		/** No signal now. Only new proof of a live microphone clears this, so a click does not. */
		let missing = false;
		let warned = false;
		let speakerFailed = false;
		const alarm = alerts?.create({
			start() {
				// A speaker can bleed into its own microphone. Even if the signal
				// later recovers, an alarm must never authorize sending the draft.
				auto = false;
				warned = true;
				missing = true;
				recording.alarmStarted();
			},
			error(error) {
				speakerFailed = true;
				ui.notify(`Mic alarm unavailable: ${error.message}. Check the recording meter.`, "error");
			},
			ready() {
				// Good news, not an alarm: a hold can still send. Only its echo must not pass as speech.
				recording.cueStarted();
			},
			readyError(error) {
				ui.notify(`Ready sound unavailable: ${error.message}. The recording continues.`, "warning");
			},
		});
		const silence = () => {
			if (stopping) return;
			stopping = true;
			alarm?.close();
		};
		let repeat: Timer | undefined;
		let grace: Timer | undefined;
		let keep = false;
		let quiet = false;
		let lastRow: string | undefined;
		const draw = () => {
			if (stopping) return;
			const { seconds, peak, noSignal, signal, ready, liveMs, silenceMs } = recording;
			const now = performance.now();
			const elapsedMs = now - started;
			const inputMs = seconds * 1_000;
			if (received !== seconds) {
				lastAudio = now;
				received = seconds;
			}
			// A stalled stream has no sample clock. Do not count opening time as muted audio.
			const stallMs = now - lastAudio;
			const stalled = stallMs >= LOST_MS;
			// The recorder can only drop old signal when new audio arrives.
			const live = ready && !stalled;
			const speech = signal && !stalled;
			// A stall can follow digital silence, so the two add up.
			const missingMs = silenceMs + stallMs;
			if (speech) spoken = true;
			if (live || speech) {
				proven = true;
				missing = false;
			} else if (proven ? missingMs >= LOST_MS : inputMs >= EARLY_MUTE_MS || elapsedMs >= STARTUP_LIMIT_MS) {
				missing = true;
			}
			alarm?.update({ elapsedMs, inputMs, ready: live, signal: speech, silenceMs: missingMs, liveMs });
			// To open the speaker can block this thread. Audio that waits meanwhile is not a stall.
			lastAudio += performance.now() - now;
			meter?.level(stalled ? 0 : peak);
			const mic: MicState = missing ? "muted" : !proven ? "connecting"
				: !spoken && noSignal && liveMs >= QUIET_MS ? "quiet" : "live";
			const [row] = recordingRows({ mode, mic, seconds, peak, stopping,
				review: warned, speakerFailed, native: meter?.native });
			if (row !== lastRow) ui.setWidget(WIDGET, [row]);
			lastRow = row;
		};
		const refresh = ctx.setInterval(draw, 80);
		const removeInput = ui.onTerminalInput(raw => {
			const control = recordingControl(raw);
			if (control === "space") return;
			if (control === "keep") capture.keep();
			else if (control === "toggle") capture.key();
			else if (control === "finish") { auto = false; capture.end(); }
			else {
				// A key or paste ending a hold is not consent to send the edited draft.
				if (!/:3[u~]$/.test(raw)) auto = false;
				return;
			}
			return { consume: true };
		});
		// Native dictation state already blocks Enter and Send. The public fallback
		// needs its own submit guard while the WAV is being finalized.
		if (!meter) ui.composer!.setSubmitTransform(text => {
			if (/^\/voice(?:\s|$)/.test(text)) return text;
			capture.end();
			return undefined;
		});
		const detach = () => {
			if (active !== capture) return;
			silence();
			active = undefined;
			if (repeat) ctx.clearTimer(repeat);
			if (grace) ctx.clearTimer(grace);
			ctx.clearTimer(refresh);
			removeInput();
			if (meter) meter.close();
			else ui.composer?.setSubmitTransform(undefined);
			ui.setWidget(WIDGET, undefined);
		};
		const capture = {
			end() {
				if (stopping || active !== capture) return;
				silence();
				recording.stop();
			},
			keep(silent = false) {
				quiet = silent;
				keep = true;
				silence();
				if (grace && !quiet) ui.notify("Voice note saved, not sent. /voice recover brings it back.", "info");
				recording.cancel(); // ends capture, archives any audio, never submits
				detach();
			},
			key() {
				auto = false;
				if (stopping) return;
				// The stop is certain now. Only the repeat gap delays it, and that must not make a sound.
				alarm?.close();
				if (repeat) ctx.clearTimer(repeat);
				repeat = ctx.setTimeout(capture.end, REPEAT_GAP_MS);
			},
		};
		active = capture;
		draw();
		const finish = (clip: Clip) => {
			if (active !== capture) return;
			detach();
			if (ctx.sessionManager.getSessionId() !== session || inAgentView) return;
			const unchanged = ui.getEditorText() === draft && model === ctx.model?.id && provider === ctx.model?.provider;
			if (warned && !clip.warning) clip.warning = "Mic alarm during recording. Check the note before sending.";
			attach(ctx, clip, auto && unchanged);
		};
		void recording.result.then(clip => {
			if (!stopping) auto = false; // five-minute limit or device failure, not a release
			silence();
			if (keep) {
				if (clip && !quiet && ctx.sessionManager.getSessionId() === session) {
					ui.notify("Voice note saved, not sent. /voice recover brings it back.", "info");
				}
				return;
			}
			if (active !== capture) return;
			if (!clip) return detach();
			if (!auto || clip.warning) return finish(clip);
			grace = ctx.setTimeout(() => {
				try {
					finish(clip);
				} catch (error) {
					ui.notify(`Voice note saved but not sent. Use /voice recover. ${error}`, "error");
				}
			}, RELEASE_GRACE_MS);
		}).catch(error => {
			detach();
			if (!quiet) ui.notify(`Voice note failed: ${error instanceof Error ? error.message : error}`, "error");
		});
		return true;
	}

	const stop = () => { active?.keep(true); };
	function reset() {
		stop();
		waiting = undefined;
	}
	async function bind(_event: unknown, ctx: ExtensionContext) {
		if (!connect || ctx.mode !== "tui" || !ctx.hasUI || !ctx.ui.composer || ctx.agent.kind === "sub") return;
		reset();
		host?.detach();
		host = undefined;
		inAgentView = false;
		try {
			host = await connect(ctx, {
				begin: (mode, meter) => begin(ctx, mode, meter),
				end: () => active?.end(),
				cancel: quiet => active?.keep(quiet),
			});
		} catch (error) {
			ctx.ui.notify(`Native voice: use F4 or F8. Space and the mic still dictate (${error}).`, "warning");
		}
	}
	async function toggle(ctx: ExtensionContext) {
		if (active) return active.key();
		if (!permitted(ctx)) return;
		if (waiting) return attach(ctx, waiting);
		if (host && host.dictationEnabled?.() !== false) await host.toggle();
		else begin(ctx, "toggle");
	}
	pi.on("session_start", bind);
	pi.on("session_switch", bind);
	pi.on("agent_view_changed", event => {
		inAgentView = event.agentId !== undefined;
		active?.keep();
	});
	for (const key of ["f4", "f8"] as const) pi.registerShortcut(key, {
		description: "Record or attach a voice note without transcription",
		handler: toggle,
	});
	pi.registerCommand("voice", {
		description: "Record a voice note (F4/F8) · /voice help for controls and recovery",
		getArgumentCompletions(prefix) {
			const matches = COMMANDS.filter(item => item.value.startsWith(prefix));
			return matches.length ? matches.map(item => ({ ...item, label: item.value })) : null;
		},
		handler: async (args, ctx) => {
			const command = args.trim();
			if (command === "help") {
				const ready = ctx.model?.input.includes("audio");
				const controls = !ready ? "Choose a model with audio input in /model."
					: !host ? "Space and mic use OMP's default behavior."
					: host.dictationEnabled?.() === false ? "Enable stt.enabled for Space and mic."
					: "Hold Space to send the whole draft on release.";
				ctx.ui.notify([
					`Native Voice · ${controls}`,
					"F4 or F8: record, tap again to attach. Enter sends.",
					"Esc saves locally without attaching. /voice recover restores the latest note.",
					"/voice list shows this chat's recordings. WAVs stay on disk until you delete them.",
				].join("\n"), ready ? "info" : "warning");
				return;
			}
			if (!command) {
				if (active) return active.end();
				return toggle(ctx);
			}
			if (command === "cancel") {
				active?.keep();
				waiting = undefined;
				return;
			}
			if (active) return ctx.ui.notify("Finish the current recording first.", "warning");
			const recover = /^recover(?:\s+([1-9]\d*))?$/.exec(command);
			if (!recover && command !== "list") return ctx.ui.notify("Unknown voice command. Try /voice help.", "info");
			const session = ctx.sessionManager.getSessionId();
			const clips = listClips(session);
			if (!clips.length) return ctx.ui.notify("No archived voice notes in this chat yet.", "info");
			if (recover) {
				const clip = clips[Number(recover[1] ?? 1) - 1];
				if (!clip) return ctx.ui.notify(`Choose a voice note from 1 to ${clips.length}.`, "warning");
				if (permitted(ctx)) attach(ctx, clip);
			} else {
				const rows = clips.map((clip, index) => `${index + 1}. ${basename(clip.path).slice(0, 19).replace(/T(\d\d)-(\d\d)-(\d\d)/, " $1:$2:$3 UTC")} · ${clip.duration.toFixed(1)} s`);
				const selected = await ctx.ui.select("Attach a saved voice note", rows);
				if (selected && rows.includes(selected) && session === ctx.sessionManager.getSessionId()
					&& !active && permitted(ctx)) attach(ctx, clips[rows.indexOf(selected)]);
			}
		},
	});
	pi.on("session_before_switch", reset);
	pi.on("session_before_branch", reset);
	pi.on("session_before_tree", reset);
	pi.on("session_clear", reset);
	pi.on("session_shutdown", () => { reset(); host?.detach(); host = undefined; });
}
