import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext, InteractiveMode } from "@oh-my-pi/pi-coding-agent";
import type { STTController } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { bindHost, type NativeMeter, type Mode } from "../src/host.ts";

function fixture(native = false) {
	let input: ((event: object) => boolean) | undefined;
	const writes: string[] = [];
	const events: string[] = [];
	class Controller {
		get state() { return "idle"; }
		async start(_editor: object, _cb: object) { events.push("stt"); }
		async stop() { events.push("stt-stop"); }
		async toggle(_editor: object, _cb: object) { events.push("stt-toggle"); }
		dispose() { events.push("disposed"); }
	}
	const mic = new Controller();
	const editor = { attachAudio() {}, submit() {}, text: () => "" };
	const callbacks = { onStateChange: (state: string) => events.push(state), showWarning: assert.fail };
	class App {
		sessionManager = {};
		shell = {
			host: { native, driver: { writeRaw(text: string) { writes.push(text); } } },
			interceptInput(handler: typeof input) { input = handler; return () => { input = undefined; }; },
		};
		get composer() { return editor; }
		handleSTTToggle() { return mic.toggle(editor, callbacks); }
		dictationSpaceHold() { return { enabled: () => true }; }
	}
	const app = new App();
	const ctx = { ui: { getEditorText: () => app.composer.text() }, model: { input: ["audio"] }, sessionManager: app.sessionManager };
	let meter: NativeMeter;
	const controls = {
		begin(mode: Mode, m: NativeMeter) { events.push(mode); meter = m; return true; },
		end() { events.push("end"); meter.close(); },
		cancel() { events.push("cancel"); meter.close(); },
	};
	const before = Object.getOwnPropertyDescriptor(App.prototype, "composer");
	const host = bindHost(ctx as unknown as ExtensionContext, controls,
		App.prototype as unknown as InteractiveMode, Controller.prototype as unknown as STTController);
	assert.deepEqual(Object.getOwnPropertyDescriptor(App.prototype, "composer"), before);
	return { host, ctx, mic, events, callbacks, editor, writes, blur: () => input?.({ type: "focus", focused: false }) };
}

test("hold, mic and keyboard toggle are distinct inputs on the same capture controller", async () => {
	const { host, mic, editor, callbacks, events } = fixture();
	await mic.start(editor, callbacks);
	assert.equal(mic.state, "recording");
	await mic.stop();
	assert.equal(mic.state, "idle");
	await mic.start(editor, { ...callbacks, manualSubmit: true });
	await mic.stop();
	await host.toggle();
	await host.toggle();
	assert.deepEqual(events, ["hold", "recording", "end", "idle", "toggle", "recording", "end", "idle", "toggle", "recording", "end", "idle"]);
});

test("a Space hold cannot stop or send a hands-free note; teardown releases the mic", async () => {
	const { host, mic, editor, callbacks, events } = fixture();
	await host.toggle();
	await mic.start(editor, callbacks);
	await mic.stop();
	assert.equal(mic.state, "recording");
	mic.dispose();
	assert.deepEqual(events, ["toggle", "recording", "cancel", "idle", "disposed"]);
	assert.equal(mic.state, "idle");
});

test("unrelated targets, unsupported models and detached hosts retain dictation", async () => {
	const { host, ctx, mic, editor, callbacks, events } = fixture();
	await mic.start({}, callbacks);
	ctx.model.input = ["text"];
	await mic.start(editor, callbacks);
	await host.toggle();
	ctx.model.input = ["audio"];
	host.detach();
	await mic.start(editor, callbacks);
	await mic.toggle(editor, callbacks);
	assert.deepEqual(events, ["stt", "stt", "stt-toggle", "stt", "stt-toggle"]);
});

test("losing focus cancels a native hold without disturbing a hands-free recording", async () => {
	const { mic, editor, callbacks, blur, writes, events, host } = fixture(true);
	await mic.start(editor, callbacks);
	blur();
	assert.deepEqual(events, ["hold", "recording", "cancel", "idle"]);
	assert.deepEqual(writes, ["\x1b[?1004h", "\x1b[?1004l"]);
	await host.toggle();
	blur();
	assert.equal(mic.state, "recording");
	await mic.stop();
	assert.equal(writes.length, 2);
});
