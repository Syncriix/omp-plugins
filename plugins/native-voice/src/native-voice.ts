import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { AudioCapture, AudioPlayback } from "@oh-my-pi/pi-natives";
import { createAlarm } from "./alarm.ts";
import { followProfile } from "./archive-paths.ts";
import { startRecording } from "./recorder.ts";
import { bindHost } from "./host.ts";
import { registerVoice } from "./voice.ts";

export default async function nativeVoice(pi: ExtensionAPI) {
	// Before anything looks for a recording. An OMP without this function still sets the profile's variables.
	followProfile(await import("@oh-my-pi/pi-utils").then(utils => utils.getActiveProfile, () => undefined));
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
