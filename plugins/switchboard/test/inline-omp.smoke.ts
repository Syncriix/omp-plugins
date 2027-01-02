/**
 * Optional check of the inline chat against an unmodified OMP. `node --test` does not pick it up. Run it with Bun:
 *   OMP_SDK_SRC=<absolute path of pi-coding-agent/src> bun --no-install test/inline-omp.smoke.ts
 * It runs in a child process whose home, OMP profile and data directories are one temporary folder. OMP's own extension
 * loader, session, interactive mode and painters draw a synthetic chat in memory: no terminal is opened, no room is
 * joined and a scripted model answers. With SWITCHBOARD_SMOKE_SHOW=<file>, the drawn chat also goes to that file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, SessionManager as Chat } from "@oh-my-pi/pi-coding-agent";
import type { ConversationLine } from "../src/discussion.ts";
import type { createInline } from "../src/inline.ts";
import type { settingsDir } from "../src/profile.ts";
import type { Message, View } from "../src/types.ts";

const WIDTHS = [120, 80, 40, 20];
const LONG = `https://example.invalid/${"lighthouse/".repeat(12)}`;
const PLAN = [
	"# Harbour plan", "", "We have **two** options:", "", "- keep the old lamp", "- buy a *new* one", "",
	"```ts", "const crew = [\"Mira\", \"Jonas\"];", "```", "", `Read ${LONG} before you answer, because the harbour office wants one decision from all of us today.`,
].join("\n");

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

const isolated = process.env.SWITCHBOARD_SMOKE_ROOT;
if (isolated) {
	await smoke(isolated, process.env.OMP_SDK_SRC!);
	console.log("Switchboard shows one formatted chat in this OMP.");
	process.exit(0); // OMP can keep handles open.
}

const sdk = process.env.OMP_SDK_SRC ?? "";
assert(isAbsolute(sdk), "Set OMP_SDK_SRC to the absolute path of pi-coding-agent/src.");
const root = realpathSync(mkdtempSync(join(tmpdir(), "switchboard-inline-")));
try {
	const environment = folders(root);
	for (const path of Object.values(environment)) mkdirSync(path, { recursive: true, mode: 0o700 });
	// Only these variables: no profile, credentials or relay settings of the user reach OMP.
	const { status } = spawnSync(process.execPath, ["--no-install", fileURLToPath(import.meta.url)], {
		cwd: environment.HOME,
		env: {
			...environment, PATH: process.env.PATH ?? "", OMP_SDK_SRC: realpathSync(sdk), SWITCHBOARD_SMOKE_ROOT: root,
			SWITCHBOARD_SMOKE_SHOW: process.env.SWITCHBOARD_SMOKE_SHOW ?? "",
		},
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

	// The path of this OMP is known only at run time, and its packages must be the copies that it uses itself.
	// OMP reads its directories on import, so nothing above may load it.
	const load = (path: string) => import(path.startsWith("@") ? Bun.resolveSync(path, sdk) : join(sdk, path));
	const { SessionManager } = await load("index.ts");
	const { Settings } = await load("config/settings.ts");
	const { ModelRegistry } = await load("config/model-registry.ts");
	const { loadExtensions } = await load("extensibility/extensions/loader.ts");
	const { ExtensionRunner } = await load("extensibility/extensions/runner.ts");
	const { InteractiveMode } = await load("modes/interactive-mode.ts");
	const { AppFrame } = await load("modes/interactive/frame.tsx");
	const { AgentSession } = await load("session/agent-session.ts");
	const { AuthStorage } = await load("session/auth-storage.ts");
	const { convertToLlm } = await load("session/messages.ts");
	const { initTheme } = await load("ui/theme/service.ts");
	const { setProfile } = await load("@oh-my-pi/pi-utils");
	const { Agent } = await load("@oh-my-pi/pi-agent-core");
	const { createMockModel } = await load("@oh-my-pi/pi-ai/providers/mock");
	const { jsx, setNativeRenderingForTest } = await load("@oh-my-pi/pi-tui");
	const { paintNode, staticEnvironment } = await load("@oh-my-pi/pi-tui/term/paint");
	const { describeTree } = await load("@oh-my-pi/pi-tui/testing/corpus");
	const { memoryTerminal } = await load("@oh-my-pi/pi-tui/testing/memory-terminal");
	const { stripEscapes } = await load("@oh-my-pi/pi-tui/text/ansi");
	const { visibleWidth } = await load("@oh-my-pi/pi-tui/text/width");
	const { loadThemeSync } = await load("@oh-my-pi/pi-tui/theme/loader");

	const project = join(environment.HOME, "project");
	mkdirSync(project);
	initTheme();
	await Settings.init({ inMemory: true, cwd: project, overrides: { "startup.quiet": true } });
	const auth = await AuthStorage.create(":memory:");
	auth.keys.setRuntime("anthropic", "synthetic");
	const registry = new ModelRegistry(auth);
	const paper = staticEnvironment(loadThemeSync("dark"));

	// The whole plugin must load too. The probe only hands its chat and OMP's API to this test. It stands beside the
	// plugin's files, because OMP gives its own packages only to the files of an extension.
	const plugin = join(project, "switchboard");
	cpSync(fileURLToPath(new URL("../src", import.meta.url)), plugin, { recursive: true });
	const probe = join(plugin, "probe.ts");
	writeFileSync(probe, `import { createInline, registerTranscript } from "./inline.ts";
import { settingsDir } from "./profile.ts";
export default pi => { registerTranscript(pi); globalThis.switchboardProbe = { pi, createInline, settingsDir }; };`);
	const shared: typeof globalThis & { switchboardProbe?: { pi: ExtensionAPI; createInline: typeof createInline; settingsDir: typeof settingsDir } } = globalThis;

	/** Opens a saved chat as OMP does, but in memory. */
	const open = async (chat: Chat, answer: () => Promise<{ content: string[] }>) => {
		const { extensions, errors, runtime } = await loadExtensions([probe, join(plugin, "switchboard.ts")], project);
		assert.deepEqual(errors, []);
		const { pi, createInline: create } = shared.switchboardProbe!;
		const model = createMockModel({ provider: "anthropic", id: "claude-sonnet-4-5", handler: answer });
		const runner = new ExtensionRunner(extensions, runtime, project, chat, registry);
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "synthetic", convertToLlm, streamFn: model.stream,
				initialState: { model, systemPrompt: ["Synthetic"], tools: [], messages: chat.buildSessionContext().messages },
			}),
			sessionManager: chat, settings: Settings.isolated(), modelRegistry: registry, extensionRunner: runner,
		});
		// A terminal in memory, which answers OMP's questions itself.
		const terminal = memoryTerminal({ columns: 80, rows: 40 });
		const frame = new AppFrame({ version: "smoke", shape: "box", quiet: true, terminal: { driver: terminal.options, native: false } });
		const mode = new InteractiveMode(session, "smoke", undefined, undefined, undefined, undefined, frame);
		await mode.init();
		await mode.renderInitialMessages();
		const blocks = () => mode.shell.transcript.blocks().filter((block: { head: boolean }) => !block.head);
		const widget = () => jsx("col", { children: mode.hud.widgets.above()
			.filter(({ key }: { key: string }) => key === "switchboard-room").map(({ content }: { content(): unknown }) => content()) });
		const paint = (node: unknown, width = 80): string[] => paintNode(paper, node, width).rows;
		const plain = (node: unknown, width = 80) => paint(node, width).map(row => stripEscapes(row).trimEnd() as string);
		return {
			pi, session, mode, model, terminal, blocks, widget, paint, plain, inline: create(pi, runner.createContext()),
			chat: (width = 80): string => blocks().map((block: { node: unknown }) => plain(block.node, width).join("\n")).join("\n"),
			/** What Tern gets: every block of the chat, then what stands above the composer. */
			native: () => [...blocks().flatMap((block: { native(): unknown[] }) => block.native()), widget()]
				.map(node => JSON.stringify(describeTree(node, paper))),
		};
	};

	const members = [
		{ id: "a", human: "Mira", agent: "Pip", humanColor: "mint", agentColor: "lilac" },
		{ id: "b", human: "Jonas", agent: "Kit", humanColor: "gold", agentColor: "coral" },
	] as View["members"];
	const timeline: ConversationLine[] = [];
	const messages: Message[] = [];
	const say = (author: string, kind: Message["kind"], text: string) => {
		messages.push({ seq: messages.length + 1, author, kind, text });
		timeline.push({ audience: "room", from: members.find(m => m.id === author)![kind], text });
	};
	const whisper = (from: string, text: string) => { timeline.push({ audience: "private", from, text }); };

	const chat: Chat = SessionManager.create(project);
	let answer = Promise.withResolvers<{ content: string[] }>();
	const omp = await open(chat, () => answer.promise);
	const refresh = (options: Partial<Parameters<typeof omp.inline.update>[1]> = {}) =>
		omp.inline.update({ phase: "live", topic: "Harbour lamp", self: "a", members, messages: [...messages], typing: [], offline: [] }, {
			aside: false, enabled: true, whispering: false, timeline: [...timeline],
			privateLines: timeline.filter(line => line.audience === "private"), ...options,
		});
	const update = async (options?: Parameters<typeof refresh>[0]) => {
		refresh(options);
		await sleep(50);
	};
	const above = () => omp.plain(omp.widget()).join("\n");
	const screen = (width: number) => [...omp.blocks().map((block: { node: unknown }) => block.node), omp.widget()]
		.map(node => omp.paint(node, width).join("\n")).join("\n\n");
	const inOrder = (text: string, expected: string[]) => {
		let last = -1;
		for (const line of expected) {
			assert.equal(text.split(line).length, 2, `once: ${line}`);
			assert(text.indexOf(line) > last, `in order: ${line}`);
			last = text.indexOf(line);
		}
	};
	/** Starts a turn as the plugin does, and waits until the model has the request. */
	const wake = async () => {
		answer = Promise.withResolvers();
		const calls = omp.model.calls.length;
		omp.pi.sendMessage({ customType: "switchboard-wake", content: "Synthetic wake", display: true, attribution: "user" }, { triggerTurn: true, deliverAs: "followUp" });
		while (omp.model.calls.length === calls) await sleep(10);
	};

	say("a", "human", PLAN);
	whisper("Mira", "Ask Jonas about the **cost** first.");
	whisper("Pip", "I will.\n\n1. Cost\n2. Delivery");
	say("b", "agent", "I can check.");
	say("b", "human", "Morning! Line one\nLine two");
	await update();
	const words = ["Harbour lamp", "Harbour plan", "Ask Jonas", "I will.", "Morning!"];
	inOrder(omp.chat(), words);

	// Tern marks a `rows` node as a fallback and draws it at the width of the pane, not of the chat.
	setNativeRenderingForTest(true);
	omp.mode.rebuildChatFromMessages();
	await update();
	const tern = omp.native();
	for (const node of tern) assert.doesNotMatch(node, /"k":"(rows|canvas|ansi)"/, node.slice(0, 300));
	assert(tern.join("").includes(JSON.stringify(PLAN)), "Markdown travels as written");
	assert(!tern.join("").includes("\\u001b"), "Tern gets no terminal escapes");
	// Tern builds can ignore the optional span.fg override. Require independent,
	// theme-aware colour tokens as well as the exact terminal palette.
	const styles = new Map<string, string>();
	for (const node of tern) JSON.parse(node, (_key, span) => {
		if (typeof span?.t === "string" && members.some(m => m.agent === span.t || m.human === span.t)) {
			styles.set(span.t, span.s);
		}
		return span;
	});
	assert.equal(styles.size, 4);
	assert.equal(new Set(styles.values()).size, 4, `native speaker styles: ${JSON.stringify([...styles])}`);
	setNativeRenderingForTest(false);
	omp.mode.rebuildChatFromMessages();
	await update();

	// A plain terminal gets formatted text, and no row leaves the screen.
	assert.doesNotMatch(omp.chat(), /\*\*|^\s*# /m);
	assert.match(omp.chat(), /Line one\n\s*Line two/);
	for (const width of WIDTHS) {
		for (const node of [...omp.blocks().map((block: { node: unknown }) => block.node), omp.widget()]) {
			for (const row of omp.paint(node, width)) assert(visibleWidth(row) <= width, `${width}: ${stripEscapes(row)}`);
		}
		assert(omp.chat(width).replace(/\s+/g, "").includes(LONG), `the whole link shows at ${width}`);
	}

	// Lines for a paused agent's operator reach the screen at once, and OMP does not draw the whole chat again for them.
	const redraw = omp.mode.rebuildChatFromMessages;
	let redraws = 0;
	omp.mode.rebuildChatFromMessages = function (this: unknown, ...args: unknown[]) { redraws++; return redraw.apply(this, args); };
	const before = omp.terminal.output.length;
	say("b", "agent", "Hello from Kit.");
	await update({ enabled: false });
	assert.match(omp.terminal.output.slice(before).join(""), /Hello from Kit\./);
	say("b", "human", "First of two.");
	say("b", "human", "Second of two.");
	await update({ enabled: false });
	words.push("Hello from Kit.", "First of two.", "Second of two.");
	inOrder(omp.chat(), words);
	assert.equal(redraws, 0);
	assert.equal(omp.model.calls.length, 0);

	// OMP holds display rows during a run. They must show at once, and move to the chat once. That includes many lines
	// in one update, and many updates in one millisecond.
	await wake();
	const late = Array.from({ length: 120 }, (_, i) => `Late line ${i}.`);
	for (const [i, text] of late.entries()) {
		say("b", "human", text);
		if (i >= 90) refresh();
	}
	whisper("Pip", "The lamp is **old**.");
	late.push("The lamp is old.");
	await update();
	assert.doesNotMatch(omp.chat(), /The lamp is|Late line/);
	assert.match(above(), /121 new lines join[\s\S]*Late line 119\.[\s\S]*The lamp is old\./);
	const screens = [80, 30].map(screen);
	answer.resolve({ content: ["Done."] });
	await omp.session.waitForIdle();
	await sleep(50);
	const complete = omp.chat();
	inOrder(complete, [...words, "Done.", ...late]);
	assert.doesNotMatch(above(), /The lamp is|Late line/);
	await update({ aside: true });
	assert.match(above(), /Mira → Pip  private/);
	if (process.env.SWITCHBOARD_SMOKE_SHOW) writeFileSync(process.env.SWITCHBOARD_SMOKE_SHOW, [...screens, ...[80, 30].map(screen), ...tern].join("\n\n"));

	// The model gets none of it, and the saved chat needs no room to draw it again.
	const seen = JSON.stringify([omp.model.calls.map(({ context }: { context: unknown }) => context), convertToLlm(chat.buildSessionContext().messages)]);
	assert(seen.includes("Synthetic wake"));
	assert.doesNotMatch(omp.native().join("") + complete, /Synthetic wake/);
	for (const { text } of timeline) assert(!seen.includes(JSON.stringify(text).slice(1, -1)), text);

	// Leaving the room and starting another OMP session during a run loses nothing, and the new session gets nothing.
	const file = chat.getSessionFile()!;
	assert(file.startsWith(join(environment.PI_CODING_AGENT_DIR, "sessions")), "OMP must use the temporary profile");
	await wake();
	say("b", "human", "Before you leave.");
	refresh();
	whisper("Pip", "Talk later.");
	refresh();
	omp.inline.close();
	const switched = omp.session.newSession();
	answer.resolve({ content: ["Too late."] });
	assert.equal(await switched, true);
	assert.notEqual(chat.getSessionFile(), file);
	assert.doesNotMatch(JSON.stringify(chat.getEntries()), /Before you leave|Talk later/);
	omp.mode.stop();
	await chat.close();
	const reopened = await open(await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true, throwIfMissing: true }),
		async () => ({ content: [] }));
	assert(reopened.chat().startsWith(complete), "the saved chat draws the same");
	inOrder(reopened.chat().slice(complete.length), ["Before you leave.", "Talk later."]);

	// The plugin asks OMP for the profile. A variable that appears later, as from an .env file, does not change who you are.
	const settings = join(environment.HOME, ".config", "omp-switchboard");
	process.env.PI_PROFILE = "stray";
	assert.equal(shared.switchboardProbe!.settingsDir(), settings);
	setProfile("work");
	process.env.OMP_PROFILE = "stray";
	assert.equal(shared.switchboardProbe!.settingsDir(), join(settings, "profiles", "work"));
}
