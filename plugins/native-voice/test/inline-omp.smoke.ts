/**
 * Optional check of transcripts inside sent messages against an unmodified OMP. `node --test` does not pick it up. Run it
 * with Bun:
 *   OMP_SDK_SRC=<absolute path of pi-coding-agent/src> bun --no-install test/inline-omp.smoke.ts
 * It runs in a child process whose home, OMP profile and data directories are one temporary folder. OMP's own session,
 * interactive mode and terminal painter draw a synthetic chat in memory: no terminal is opened and no model is asked.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { InteractiveMode as Mode, SessionManager as Chat } from "@oh-my-pi/pi-coding-agent";
import type { TranscriptBlock } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { installInlineView } from "../src/inline-view.ts";

const AT = Date.parse("2026-01-02T03:04:05.000Z");
const REPLY = "Visible synthetic reply";
const NEXT = "Typed after the reply";
/** Every transcript has this word and nothing typed has it. */
const WORD = "cobalt";
/** Speech that would turn into a link, a list, bold text, code and a line break if OMP read it as Markdown. */
const SAID = [
	"The cobalt lantern opens [the quiet gate](https://example.invalid/gate).",
	"1. The **cobalt** compass points `north`<br>and south.",
];
/** Enough of a WAV for a voice note. No file has these paths, so nothing can read or play one. */
const CLIPS = SAID.map((_, position) => {
	const wav = Buffer.alloc(4096, position + 1);
	wav.write("RIFF", 0);
	wav.write("WAVE", 8);
	const sha256 = createHash("sha256").update(wav).digest("hex");
	const path = `/synthetic/omp-native-voice/recordings/synthetic/2026-01-02T03-04-05-000Z-${sha256.slice(0, 16)}.wav`;
	return { data: wav.toString("base64"), sha256, path };
});

const folders = (root: string) => ({
	HOME: join(root, "home"),
	PI_CODING_AGENT_DIR: join(root, "agent"),
	OMP_AGENT_DIR: join(root, "agent"),
	OMP_DAEMON_DIR: join(root, "daemon"),
	XDG_CONFIG_HOME: join(root, "config"),
	XDG_DATA_HOME: join(root, "data"),
	XDG_STATE_HOME: join(root, "state"),
	XDG_CACHE_HOME: join(root, "cache"),
	XDG_RUNTIME_DIR: join(root, "runtime"),
	TMPDIR: join(root, "tmp"),
});

const isolated = process.env.NATIVE_VOICE_SMOKE_ROOT;
if (isolated) {
	await smoke(isolated, process.env.OMP_SDK_SRC!);
	console.log("Native Voice shows transcripts inside the sent messages of this OMP.");
	process.exit(0); // OMP can keep handles open.
}

const sdk = process.env.OMP_SDK_SRC ?? "";
assert(isAbsolute(sdk), "Set OMP_SDK_SRC to the absolute path of pi-coding-agent/src.");
const root = realpathSync(mkdtempSync(join(tmpdir(), "native-voice-inline-")));
try {
	const environment = folders(root);
	for (const path of Object.values(environment)) mkdirSync(path, { recursive: true, mode: 0o700 });
	// Only these variables: no profile, credentials or voice settings of the user reach OMP.
	const { status } = spawnSync(process.execPath, ["--no-install", fileURLToPath(import.meta.url)], {
		cwd: environment.HOME,
		env: { ...environment, PATH: process.env.PATH ?? "", OMP_SDK_SRC: realpathSync(sdk), NATIVE_VOICE_SMOKE_ROOT: root },
		stdio: "inherit",
		timeout: 120_000,
		killSignal: "SIGKILL",
	});
	process.exitCode = status ?? 1;
} finally {
	rmSync(root, { recursive: true, force: true });
}

async function smoke(root: string, sdk: string) {
	const environment = folders(root);
	for (const [name, path] of Object.entries(environment)) assert.equal(process.env[name], path);
	assert.equal(homedir(), environment.HOME);
	assert.equal(tmpdir(), environment.TMPDIR);

	// The path of this OMP is known only at run time, and its packages must be the copies that it uses itself.
	// OMP reads its directories on import, so nothing above may load it.
	const load = (path: string) => import(path.startsWith("@") ? Bun.resolveSync(path, sdk) : join(sdk, path));
	const { SessionManager } = await load("index.ts");
	const { Settings } = await load("config/settings.ts");
	const { ModelRegistry } = await load("config/model-registry.ts");
	const { ExtensionRuntime } = await load("extensibility/extensions/loader.ts");
	const { ExtensionRunner } = await load("extensibility/extensions/runner.ts");
	const { InteractiveMode } = await load("modes/interactive-mode.ts");
	const { AppFrame } = await load("modes/interactive/frame.tsx");
	const { AgentSession } = await load("session/agent-session.ts");
	const { AuthStorage } = await load("session/auth-storage.ts");
	const { convertToLlm } = await load("session/messages.ts");
	const { initTheme } = await load("ui/theme/service.ts");
	const { Agent } = await load("@oh-my-pi/pi-agent-core");
	const { setNativeRenderingForTest } = await load("@oh-my-pi/pi-tui");
	const { paintNode, staticEnvironment } = await load("@oh-my-pi/pi-tui/term/paint");
	const { stripEscapes } = await load("@oh-my-pi/pi-tui/text/ansi");
	const { loadThemeSync } = await load("@oh-my-pi/pi-tui/theme/loader");

	const project = join(environment.HOME, "project");
	mkdirSync(project);
	initTheme();
	await Settings.init({ inMemory: true, cwd: project, overrides: { "startup.quiet": true } });
	const registry = new ModelRegistry(await AuthStorage.create(":memory:"));
	const model = registry.find("anthropic", "claude-sonnet-4-5");
	assert(model);
	const paper = staticEnvironment(loadThemeSync("dark"));
	const paint = (block: TranscriptBlock): string => paintNode(paper, block.node, 160).rows.join("\n");

	/** Draws a chat as OMP does when it opens one, but in memory. */
	const show = async (chat: Chat) => {
		const runner = new ExtensionRunner([], new ExtensionRuntime(), project, chat, registry);
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Synthetic"], tools: [], messages: [] } }),
			sessionManager: chat, settings: Settings.isolated(), modelRegistry: registry, extensionRunner: runner,
		});
		const frame = new AppFrame({ version: "smoke", shape: "box", quiet: true });
		const mode: Mode = new InteractiveMode(session, "smoke", undefined, undefined, undefined, undefined, frame);
		await mode.renderInitialMessages();
		const blocks = () => mode.shell.transcript.blocks().filter(block => !block.head);
		/** The text that OMP paints for each block of the chat. */
		const drawn = () => blocks().map(block => stripEscapes(paint(block)).replace(/\s+/g, " ").trim() as string);
		const install = () => {
			const ctx = Object.create(runner.createContext(), { mode: { value: "tui" }, hasUI: { value: true } });
			const view = installInlineView(mode, ctx);
			assert(view, "This OMP must support the inline view");
			/** Refreshes, then expects exactly these blocks, also a moment later. */
			const shows = async (expected: string[]) => {
				view.refresh();
				const deadline = Date.now() + 5_000;
				while (!isDeepStrictEqual(drawn(), expected) && Date.now() < deadline) await sleep(10);
				await sleep(200);
				assert.deepEqual(drawn(), expected);
			};
			return { view, shows };
		};
		return { mode, blocks, drawn, install };
	};
	const modelSees = (chat: Chat): string => JSON.stringify(convertToLlm(chat.buildSessionContext().messages, model));

	// What OMP saves when a message with typed Markdown and two voice notes is sent and answered.
	const chat: Chat = SessionManager.create(project);
	const [first, second] = CLIPS.map(({ path }, position) =>
		({ type: "audio" as const, n: position + 1, duration: 1, link: path }));
	const entryId = chat.appendMessage({
		role: "user", attribution: "user", timestamp: AT,
		content: [
			{ type: "text", text: "**Typed** before  between  after" },
			...CLIPS.map(({ data, path }) =>
				({ type: "audio" as const, mimeType: "audio/wav", data, sourcePath: path, durationSeconds: 1 })),
		],
		richText: ["**Typed** before ", first, " between ", second, " after"],
	});
	const reply = chat.appendMessage({
		role: "assistant", timestamp: AT, api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5",
		stopReason: "stop", content: [{ type: "text", text: REPLY }],
		usage: {
			input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	await chat.ensureOnDisk();
	const file = chat.getSessionFile()!;
	assert(file.startsWith(join(environment.PI_CODING_AGENT_DIR, "sessions")), "OMP must use the temporary profile");
	/** Saves the transcript of one clip after its message, as the plugin does. */
	const transcribe = async (position: number) => {
		chat.appendCustomEntry("native-voice-transcript", { entryId, index: position + 1, transcript: {
			version: 1, sha256: CLIPS[position].sha256, kind: "machine", engine: "openvino-whisper", model: "synthetic",
			language: "en", createdAt: new Date(AT).toISOString(), text: `${SAID[position]}\x07`,
		} });
		await chat.flush();
	};
	const saved = () => ({ entries: structuredClone(chat.getEntries()), lines: readFileSync(file, "utf8") });

	const { mode, blocks, drawn, install } = await show(chat);
	mode.rebuildChatFromMessages();
	const stock = drawn();
	assert.equal(stock.length, 2);
	assert.match(stock[0], /^Typed before \S* ?#1 between \S* ?#2 after$/);
	assert(stock[1].includes(REPLY));
	/** The stock chat with these words after their chips, and with nothing else. */
	const withWords = (said: (string | undefined)[]) => [
		said.reduce<string>((text, words, position) =>
			words ? text.replace(`#${position + 1}`, chip => `${chip} ${words}`) : text, stock[0]),
		...stock.slice(1),
	];
	const context = modelSees(chat);
	assert(context.includes("**Typed** before") && !context.includes(WORD));

	const { view, shows } = install();
	await shows(stock);
	// The second clip is ready first.
	await transcribe(1);
	await shows(withWords([undefined, SAID[1]]));
	await transcribe(0);
	const before = saved();
	await shows(withWords(SAID));
	assert(!paint(blocks()[0]).includes("\x07"));

	// Tern gets Markdown instead of rows. OMP's players stay above it, and only the two chips have a link.
	setNativeRenderingForTest(true);
	mode.rebuildChatFromMessages();
	const parts = blocks()[0].native()[0].children();
	const players = parts.findIndex(part => part.kind === "row" && part.children().some(child => child.kind === "media"));
	const prose = parts.findIndex(part => part.kind === "md");
	assert(players >= 0 && players < prose);
	const played = parts[players].children().map(player => {
		const props = player.props();
		return "path" in props ? props.path : undefined;
	});
	assert.deepEqual(played, CLIPS.map(({ path }) => path));
	const { text, marks } = parts[prose].props() as { text: string; marks: { from: number; to: number; href?: string }[] };
	assert.deepEqual(marks.map(({ href }) => href), CLIPS.map(({ path }) => pathToFileURL(path).href));
	const order = [marks[0].to, text.indexOf("lantern"), marks[1].from, marks[1].to, text.indexOf("compass")];
	assert(order.every(at => at >= 0));
	assert.deepEqual(order, order.toSorted((a, b) => a - b));
	setNativeRenderingForTest(false);
	mode.rebuildChatFromMessages();

	// A rewind to the reply leaves both transcripts on another branch.
	const leaf = chat.getLeafId()!;
	chat.branch(reply);
	await shows(stock);
	chat.branch(leaf);
	await shows(withWords(SAID));

	// Only the screen has changed: not the chat, its file, the model's context or the draft.
	await chat.flush();
	assert.deepEqual(saved(), before);
	assert.equal(modelSees(chat), context);
	assert.equal(mode.composer.text(), "");

	const next = {
		role: "user" as const, attribution: "user" as const, timestamp: AT + 1,
		content: [{ type: "text" as const, text: NEXT }],
	};
	chat.appendMessage(next);
	mode.addMessageToChat(next);
	await shows([...withWords(SAID), NEXT]);
	const continued = modelSees(chat);
	assert(continued.startsWith(context.slice(0, -1)) && continued.includes(NEXT) && !continued.includes(WORD));

	view.detach();
	assert.equal(mode.presentMessage, InteractiveMode.prototype.presentMessage);
	mode.rebuildChatFromMessages();
	assert.deepEqual(drawn(), [...stock, NEXT]);
	mode.stop();
	await chat.close();

	// The words need nothing but the saved chat. Without the plugin, OMP shows its own bubble.
	const reopened: Chat = await SessionManager.open(file, undefined, undefined, {
		suppressBreadcrumb: true, throwIfMissing: true,
	});
	const again = await show(reopened);
	assert.deepEqual(again.drawn(), [...stock, NEXT]);
	await again.install().shows([...withWords(SAID), NEXT]);
	assert(!modelSees(reopened).includes(WORD));
}
