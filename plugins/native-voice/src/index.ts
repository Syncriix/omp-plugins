import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { AudioCapture, AudioPlayback } from "@oh-my-pi/pi-natives";
import { createAlarm } from "./alarm.ts";
import { startRecording } from "./recorder.ts";
import { bindHost } from "./host.ts";
import { registerVoice } from "./voice.ts";

export default function nativeVoice(pi: ExtensionAPI) {
	registerVoice(pi, session => startRecording(AudioCapture, session), async (ctx, controls) => {
		// OMP bundles these classes for extensions. If their layout changes, keep
		// the ordinary F4/F8 attachment workflow rather than breaking plugin load.
		const { InteractiveMode } = await import("@oh-my-pi/pi-coding-agent/modes/interactive-mode");
		const { STTController } = await import("@oh-my-pi/pi-coding-agent/stt/stt-controller");
		return bindHost(ctx, controls, InteractiveMode.prototype, STTController.prototype);
	}, {
		create: on => createAlarm(AudioPlayback, on),
	});
}
