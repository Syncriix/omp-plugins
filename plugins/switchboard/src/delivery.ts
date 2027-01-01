import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type Decision = { room?: string; private?: string };

/** No prefix guessing or extracting snippets from prose. Only one complete, addressed
 * decision is eligible for delivery. In particular, a bare answer stays local. */
export function readDecision(text: string): Decision | undefined {
	let root: unknown;
	try { root = JSON.parse(text); } catch { return; }
	if (!root || typeof root !== "object" || !("switchboard" in root) || Object.keys(root).length !== 1) return;
	const decision = root.switchboard;
	if (!decision || Array.isArray(decision) || typeof decision !== "object") return;
	for (const [target, body] of Object.entries(decision)) {
		if (target !== "room" && target !== "private") return;
		if (typeof body !== "string" || !body.trim() || body.length > 12000) return;
	}
	return decision;
}

// The first preview used a send tool followed by an extra model completion.
// Recognize its standalone acknowledgements only inside a Switchboard wake.
function quiet(text: string) {
	return /^(?:pass|no (?:further )?(?:reply|response) (?:needed|required)|no new message to respond to|(?:formatted )?(?:test message|room reply|private test) sent|sent|done)[.!]?$/i.test(text.trim());
}

/** Presentation only. No replay path calls publish or edits a saved reply. */
export function registerChatDisplay(pi: ExtensionAPI) {
	let meeting = false;
	const replies = new Set<number>();
	function restore(_event: unknown, ctx: ExtensionContext) {
		if (ctx.agent.kind !== "main") return;
		replies.clear();
		let inWake = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom_message" && entry.customType === "switchboard-wake") inWake = true;
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "user") inWake = false;
			if (message.role === "custom" && message.customType === "switchboard-wake") inWake = true;
			if (inWake && message.role === "assistant") {
				replies.add(message.timestamp);
				if (message.stopReason !== "toolUse") inWake = false;
			}
		}
	}
	pi.on("session_start", restore);
	pi.on("session_switch", restore);
	pi.on("message_start", (event, ctx) => {
		if (meeting && ctx.agent.kind === "main" && event.message.role === "assistant") replies.add(event.message.timestamp);
	});
	pi.registerTranscriptPresenter?.(block => {
		if (block.type !== "toolCall" || block.toolName !== "switchboard_send") return;
		return block.isError ? { compact: { label: "Switchboard · message not sent" } } : "hidden";
	});
	pi.registerAssistantTextRenderer(({ text, message, streaming }) => {
		if (!replies.has(message.timestamp) && !(meeting && streaming)) return;
		if (streaming || quiet(text) || readDecision(text)) return "";
	});
	return {
		begin(active: boolean) { meeting = active; },
		record(timestamp: number) { replies.add(timestamp); },
		quiet,
	};
}
