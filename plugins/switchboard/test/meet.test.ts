import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { meetingChat } from "../src/chat.ts";
import type { ConversationLine, Discussion, DiscussionTurn } from "../src/discussion.ts";
import type { Meeting } from "../src/meeting.ts";
import type { Kit } from "../src/room-ui.ts";
import { registerSwitchboard } from "../src/switchboard.ts";
import { config, loopback } from "./loopback.ts";

const F8 = "\x1b[19~";
const COMPACT = /^switchboard:\/\/relay\.invalid\/v1\/[\w-]{22}#[\w-]{87}$/;

const ESCAPE = Symbol("Escape");
/** Enter on whatever the dialog opens on, as a repeated key does. */
const ENTER = Symbol("Enter");
type Answer = string | boolean | typeof ENTER | typeof ESCAPE;
type Step = [title: string, answer: Answer | Promise<Answer>];
type Choice = string | { label: string };
type Said = { text: string; by?: { name: string; to?: { name: string } } };
type Sent = { content: string; excludeFromContext?: boolean; details?: Said["by"] | { lines: Said[] } };
type Source = "interactive" | "rpc" | "extension";
type Hook = (event: unknown, ctx: unknown) => { handled?: boolean } | undefined;
type Card = { type: string; props: { onAction(action: string): void } };
type Drawn = Card | { render(width: number): string[] };
type Widget = string[] | ((host: unknown, theme: unknown) => Drawn);
// The helper does not export a type of its own.
type Wire = ReturnType<typeof loopback>;

const kit: Kit = { jsx: (type, props) => ({ type, props }), nativeSupports: () => true };

/** One OMP terminal: strict dialogs, a composer, raw keys, widgets and a transcript. */
function terminal(wire: Wire, clipboard: (invite: string) => boolean | Promise<boolean> = () => true) {
	const listeners = new Map<string, Hook>();
	const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
	const shortcuts = new Map<string, { handler(ctx: unknown): void }>();
	const keys = new Set<(data: string) => { consume?: boolean } | undefined>();
	const widgets = new Map<string, Widget>();
	const steps: Step[] = [];
	const faults: string[] = [];
	const dialogs: { kind: string; title: string; text: string; options: string[] }[] = [];
	const screens: string[] = [];
	const notices: string[] = [];
	const sent: Sent[] = [];
	const copied: string[] = [];
	const turns: { request: DiscussionTurn; answer(text: string): void }[] = [];
	/** What reached the operator's own OMP session instead of the room. */
	const omp: string[] = [];
	const state = { session: "session-1", idle: true, queued: false, approvals: [] as unknown[], editor: "" };
	let card: Card | undefined;

	async function ask(kind: string, title: string, text: string, options: string[], initial = 0) {
		dialogs.push({ kind, title, text, options });
		const step = steps.shift();
		if (step?.[0] !== title) {
			faults.push(`"${title}" opened; expected ${step ? `"${step[0]}"` : "no dialog"}`);
			return undefined;
		}
		const answer = await step[1];
		if (answer === ESCAPE) return undefined;
		if (answer === ENTER) return kind === "confirm" ? initial === 0 : options[initial];
		if (kind === "select" && !options.includes(String(answer))) {
			faults.push(`"${title}" has no "${String(answer)}", only ${options.join(", ")}`);
		}
		return answer;
	}
	function draw() {
		return [...widgets.values()].map(content => {
			if (Array.isArray(content)) return content.join("\n");
			const drawn = content({ requestRender() {}, size: () => ({ columns: 80, rows: 40 }) }, {});
			if ("render" in drawn) return drawn.render(80).map(stripVTControlCharacters).join("\n");
			card = drawn;
			// Drawing calls the parts that depend on the terminal, never the click handler.
			return JSON.stringify(drawn, (key, value) => key === "onAction" ? undefined : typeof value === "function" ? value() : value);
		}).join("\n");
	}
	const ctx = {
		hasUI: true, mode: "tui", agent: { kind: "main" },
		sessionManager: { getSessionId: () => state.session },
		isIdle: () => state.idle,
		hasPendingMessages: () => state.queued,
		getPendingToolApprovals: () => state.approvals,
		ui: {
			select: (title: string, options: Choice[], extra?: { initialIndex?: number }) =>
				ask("select", title, "", options.map(option => typeof option === "string" ? option : option.label), extra?.initialIndex),
			confirm: (title: string, text: string, extra?: { initialIndex?: number }) => ask("confirm", title, text, [], extra?.initialIndex),
			input(title: string, _placeholder?: string, extra?: { secret?: boolean }) {
				if (/invitation/.test(title) && !extra?.secret) faults.push("the invitation field is not masked");
				return ask("input", title, "", []);
			},
			async editor(title: string, text: string) { dialogs.push({ kind: "editor", title, text, options: [] }); },
			notify(message: string) { notices.push(message); },
			getEditorText: () => state.editor,
			setEditorText(text: string) { state.editor = text; },
			setWidget(key: string, content?: Widget) {
				if (content) widgets.set(key, content);
				else widgets.delete(key);
				screens.push(draw());
			},
			onTerminalInput(listener: (data: string) => { consume?: boolean } | undefined) {
				keys.add(listener);
				return () => keys.delete(listener);
			},
		},
		runEphemeralTurn(request: DiscussionTurn) {
			const { promise, resolve } = Promise.withResolvers<{ replyText: string }>();
			turns.push({ request, answer: replyText => resolve({ replyText }) });
			return promise;
		},
	};
	registerSwitchboard({
		registerMessageRenderer() {},
		sendMessage(message: Sent) { sent.push(message); },
		on(event: string, listener: Hook) { listeners.set(event, listener); },
		registerCommand(name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) { commands.set(name, command); },
		registerShortcut(key: string, shortcut: { handler(ctx: unknown): void }) { shortcuts.set(key, shortcut); },
	} as unknown as ExtensionAPI, wire.dial, () => config, async () => kit, async invite => {
		copied.push(invite);
		return clipboard(invite);
	});

	/** OMP empties the composer, asks the input hooks, and only then looks for a command. */
	async function submit(text: string, { source = "interactive" as Source, from = {}, images = undefined as unknown[] | undefined } = {}) {
		state.editor = "";
		if (listeners.get("input")!({ type: "input", text: text.trim(), images, source }, { ...ctx, ...from })?.handled) return true;
		const [, name, args] = /^\/(\S+)\s*(.*)$/s.exec(text) ?? [];
		if (name && commands.has(name)) await commands.get(name)!.handler(args, ctx);
		else omp.push(text);
		return false;
	}
	function check() {
		assert.deepEqual(faults, []);
		assert.deepEqual(steps, [], "every scripted dialog opened");
	}
	return {
		state, dialogs, notices, copied, turns, omp, keys, submit,
		get screen() { return draw(); },
		/** Every line of the chat, in order. An arrow marks a private one. */
		get chat() {
			return sent.flatMap(({ content, details }) => details && "lines" in details ? details.lines : [{ text: content, by: details }])
				.map(({ text, by }) => by ? `${by.name}${by.to ? ` → ${by.to.name}` : ""}: ${text}` : text);
		},
		get spoken() { return this.chat.filter(line => !line.includes(" → ")); },
		get sent() { return sent; },
		/** Everything this side was ever shown, was told or gave to its model. */
		get known() {
			return JSON.stringify([sent, notices, dialogs, screens, omp, turns.map(turn => turn.request.promptText)]);
		},
		async run(command: string, ...script: Step[]) {
			steps.push(...script);
			assert.equal(await submit(command), false, "a command is not room text");
			check();
		},
		async click(action: string, ...script: Step[]) {
			steps.push(...script);
			card!.props.onAction(action);
			await settle();
			check();
		},
		press: (data: string) => [...keys].some(listener => listener(data)?.consume),
		f9() { shortcuts.get("f9")!.handler(ctx); },
		/** OMP updates the session ID before it announces a switch. */
		event(name: string, session = state.session) {
			state.session = session;
			listeners.get(name)!({}, ctx);
		},
		/** The ordered conversation in a model request. */
		heard(turn: number): ConversationLine[] {
			return JSON.parse(/^Conversation: (.*)$/m.exec(turns[turn].request.promptText)![1]).turns;
		},
	};
}
type Terminal = ReturnType<typeof terminal>;

const hosting: Step[] = [
	["Switchboard", "Start a meeting"], ["Your name in the room", "North"],
	["Your agent’s seat", "Name my agent"], ["Agent name", "Aster"],
	["North & Aster", "Start and copy invite"],
];
const joining = (invite: string): Step[] => [
	["Switchboard", "Join a meeting"], ["Your name in the room", "South"],
	["Your agent’s seat", "Name my agent"], ["Agent name", "Lily"],
	["South & Lily", "Paste invite"], ["Paste your private invitation", invite], ["Contact this relay?", true],
];
const admitting: Step[] = [
	["Switchboard", "Check who wants to join"], ["Let this guest in?", true], ["Start the meeting?", true],
];
const room = (line: string) => ({ audience: "room", from: line.split(": ")[0], text: line.split(": ")[1] });
const aside = (line: string) => ({ ...room(line), audience: "private" });

function unknownTo(side: Terminal, frames: string[], ...texts: string[]) {
	for (const text of texts) {
		assert.ok(!side.known.includes(text), `the other side got "${text}"`);
		assert.ok(!frames.some(frame => frame.includes(text)), `the relay got "${text}"`);
	}
}

/** North hosts and South joins, both only through /meet. The choices are the answers to the entry dialog. */
async function meeting(t: TestContext, northEnters: Answer = "Just me", southEnters: Answer = "Just me") {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const wire = loopback();
	const north = terminal(wire);
	const south = terminal(wire);
	await north.run("/meet", ...hosting);
	wire.flush();
	await settle();
	await south.run("/meet", ...joining(north.copied[0]));
	wire.flush();
	await north.run("/meet", ...admitting, ["South & Lily", northEnters]);
	wire.flush();
	await south.run("/meet", ["North & Aster", southEnters]);
	const say = async (who: Terminal, text: string) => {
		assert.equal(await who.submit(text), true);
		wire.flush();
	};
	const answer = async (who: Terminal, turn: number, text: string) => {
		who.turns[turn].answer(text);
		await settle();
		wire.flush();
	};
	return { ...wire, north, south, say, answer, tick: (ms = 500) => t.mock.timers.tick(ms) };
}

test("/meet dials and copies only after Start; the copied invite is compact and never shown", async () => {
	const wire = loopback();
	const north = terminal(wire);
	await north.run("/meet", ...hosting.slice(0, -1), ["North & Aster", ESCAPE]);
	assert.deepEqual([wire.routes.length, north.copied.length], [0, 0]);

	await north.run("/meet", ...hosting);
	assert.equal(north.copied.length, 0, "there is no link before the relay is ready");
	wire.flush();
	await settle();
	assert.equal(north.copied.length, 1);
	const [invite] = north.copied;
	assert.match(invite, COMPACT);
	assert.deepEqual(north.notices, ["Invite copied. Send it privately to one guest."]);

	// Copying again is another explicit action, and gives the same link.
	await north.run("/switchboard links");
	assert.deepEqual(north.copied, [invite, invite]);

	const south = terminal(wire);
	await south.run("/meet", ...joining(invite));
	wire.flush();
	await north.run("/meet", ...admitting, ["South & Lily", ENTER]);
	wire.flush();
	await south.run("/meet", ["North & Aster", ENTER]);
	await north.submit("Hello");
	wire.flush();
	assert.deepEqual(south.spoken, ["Open conversation", "North: Hello"]);
	assert.deepEqual(north.spoken, south.spoken);
	assert.equal(north.copied.length, 2, "nothing copies on its own later");

	const fragment = invite.split("#")[1];
	const key = Buffer.from(fragment.slice(0, 43), "base64url").toString("hex");
	for (const side of [north, south]) {
		for (const secret of [fragment, key, config.token]) assert.ok(!side.known.includes(secret));
	}
	assert.ok(!wire.frames.some(frame => frame.includes(fragment) || frame.includes(key)));
});

test("without a clipboard one dialog shows the compact invite, and only that dialog", async () => {
	const wire = loopback();
	const north = terminal(wire, () => false);
	await north.run("/meet", ...hosting);
	wire.flush();
	await settle();
	const [invite] = north.copied;
	assert.match(invite, COMPACT);
	const editors = north.dialogs.filter(dialog => dialog.kind === "editor");
	assert.deepEqual(editors, [{ kind: "editor", title: "Copy the whole invite privately", text: invite, options: [] }]);
	assert.deepEqual(north.notices, [], "a failed copy must not claim success");
	assert.equal(north.known.split(invite.split("#")[1]).length, 2, "shown once");

	const south = terminal(wire);
	await south.run("/meet", ...joining(editors[0].text));
	wire.flush();
	assert.match(south.screen, /Waiting for the host/);
});

const outdated: Record<string, (north: Terminal, wire: Wire) => Promise<unknown> | void> = {
	"the room was left": north => north.run("/switchboard leave"),
	"OMP changed session": north => north.event("session_switch", "session-2"),
	"the guest already used the link": async (north, wire) => {
		await terminal(wire).run("/meet", ...joining(north.copied[0]));
		wire.flush();
	},
};
for (const [name, happen] of Object.entries(outdated)) {
	test(`a clipboard that fails late reveals nothing once ${name}`, async () => {
		const wire = loopback();
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const north = terminal(wire, () => promise);
		await north.run("/meet", ...hosting);
		wire.flush();
		await settle();
		assert.equal(north.copied.length, 1);
		await happen(north, wire);
		resolve(false);
		await settle();
		assert.ok(!north.known.includes(north.copied[0].split("#")[1]));
	});
}

test("Escape at any step of /meet contacts nobody and leaves nothing behind", async () => {
	const probe = loopback();
	const donor = terminal(probe);
	await donor.run("/meet", ...hosting);
	probe.flush();
	await settle();
	for (const flow of [hosting, joining(donor.copied[0])]) {
		for (const [i, [title]] of flow.entries()) {
			const wire = loopback();
			const side = terminal(wire);
			await side.run("/meet", ...flow.slice(0, i), [title, ESCAPE]);
			await settle();
			assert.deepEqual([wire.routes, side.copied, side.notices, side.screen], [[], [], [], ""], title);
			await side.submit("Still private");
			assert.deepEqual(side.omp, ["Still private"], title);
		}
	}
});

test("F9 during setup withdraws a Start that is answered late", async () => {
	const wire = loopback();
	const north = terminal(wire);
	const { promise, resolve } = Promise.withResolvers<Answer>();
	const running = north.run("/meet", ...hosting.slice(0, -1), ["North & Aster", promise]);
	await settle();
	north.f9();
	resolve("Start and copy invite");
	await running;
	await settle();
	assert.deepEqual([wire.routes, north.copied, north.screen], [[], [], ""]);
});

test("closing the entry menu stays in private OMP; a repeated Enter joins without the agent", async t => {
	const { north, south, say, tick, frames } = await meeting(t, ESCAPE, ENTER);
	assert.equal(await north.submit("Draft for my own agent"), false);
	assert.deepEqual(north.omp, ["Draft for my own agent"]);
	assert.deepEqual(north.spoken, []);
	unknownTo(south, frames, "Draft for my own agent");

	await north.run("/meet", ["South & Lily", ENTER]);
	await say(north, "Anyone here?");
	tick(5000);
	assert.deepEqual(south.spoken, ["Open conversation", "North: Anyone here?"]);
	assert.deepEqual([north.turns.length, south.turns.length], [0, 0]);
});

test("only the operator's own Yes lets an agent speak", async t => {
	const { north, south, say, answer, tick } = await meeting(t);
	await south.run("/meet", ["Open conversation", "Bring in Lily"], ["Let your agent speak in this room?", ENTER]);
	await say(north, "First");
	tick();
	assert.equal(south.turns.length, 0, "the approval opens on No");

	await south.run("/meet", ["Open conversation", "Bring in Lily"], ["Let your agent speak in this room?", true]);
	tick();
	assert.equal(south.turns.length, 0, "earlier speech is not a request");
	await say(north, "Second");
	tick();
	assert.deepEqual([north.turns.length, south.turns.length], [0, 1], "one operator cannot enable the other's agent");
	assert.equal(south.turns[0].request.tools, false);
	await answer(south, 0, "SAY\nHere I am.");
	assert.deepEqual(north.spoken, ["Open conversation", "North: First", "North: Second", "Lily: Here I am."]);

	await south.run("/meet", ["Open conversation", "Pause Lily"]);
	await say(north, "Third");
	tick();
	assert.equal(south.turns.length, 1);
});

test("an open menu takes the keys and holds text back; closing it changes nothing", async t => {
	const { north, south, say, tick, flush } = await meeting(t, "Just me", "Join with Lily");
	const { promise, resolve } = Promise.withResolvers<Answer>();
	const menu = south.run("/meet", ["Open conversation", promise]);
	await settle();
	assert.equal(south.press(F8), false);
	assert.equal(await south.submit("Typed too early"), true);
	flush();
	assert.equal(south.state.editor, "Typed too early");
	assert.deepEqual(south.omp, [], "held text must not become an OMP prompt");
	assert.ok(!north.known.includes("Typed too early"));
	resolve(ESCAPE);
	await menu;

	await say(south, "Typed again");
	assert.deepEqual(north.spoken, ["Open conversation", "South: Typed again"]);
	tick();
	assert.equal(south.turns.length, 1, "Lily is still in");
	assert.equal(south.press(F8), true);
	assert.match(south.screen, /South → Lily  private/);
});

test("whispers on both sides interleave with the room and never cross", async t => {
	const { north, south, say, answer, tick, frames } = await meeting(t, "Join with Aster", "Join with Lily");
	await say(north, "Can we ship on Friday?");
	assert.ok(south.press(F8) && north.press(F8));
	await say(south, "Our budget ends Thursday");
	await say(north, "Legal has not signed");
	tick();
	assert.deepEqual([north.turns.length, south.turns.length], [1, 1], "room speech waits for the private answer");
	assert.deepEqual(south.heard(0), [room("North: Can we ship on Friday?"), aside("South: Our budget ends Thursday")]);
	assert.deepEqual(north.heard(0), [room("North: Can we ship on Friday?"), aside("North: Legal has not signed")]);

	// South returns to the room while both private answers are on their way.
	assert.ok(south.press(F8));
	await say(south, "What is still open?");
	assert.equal(north.spoken.at(-1), "South: What is still open?", "an aside does not hide the room");
	assert.match(north.screen, /North → Aster  private/);
	await answer(south, 0, "Then I will ask for Monday");
	await answer(north, 0, "I will keep that quiet");
	tick();
	assert.deepEqual(south.heard(1), [
		room("North: Can we ship on Friday?"), aside("South: Our budget ends Thursday"),
		room("South: What is still open?"), aside("Lily: Then I will ask for Monday"),
	]);
	assert.deepEqual(north.heard(1), [
		room("North: Can we ship on Friday?"), aside("North: Legal has not signed"),
		room("South: What is still open?"), aside("Aster: I will keep that quiet"),
	]);

	await answer(south, 1, "SAY\nMonday works for us.");
	assert.ok(north.turns[1].request.signal.aborted, "newer speech replaces the draft");
	await answer(north, 1, "SAY\nOutdated draft");
	tick();
	assert.deepEqual(north.heard(2).at(-1), room("Lily: Monday works for us."));
	await answer(north, 2, "PASS");

	const spoken = ["Open conversation", "North: Can we ship on Friday?", "South: What is still open?", "Lily: Monday works for us."];
	assert.deepEqual(north.spoken, spoken);
	assert.deepEqual(south.spoken, spoken);
	assert.ok([...north.sent, ...south.sent].every(message => message.excludeFromContext));
	unknownTo(north, frames, "Our budget ends Thursday", "Then I will ask for Monday");
	unknownTo(south, frames, "Legal has not signed", "I will keep that quiet", "Outdated draft");

	const chat = [
		"Open conversation", "North: Can we ship on Friday?", "North → Aster: Legal has not signed",
		"South: What is still open?", "Aster → North: I will keep that quiet", "Lily: Monday works for us.",
	];
	assert.deepEqual(north.chat, chat);
	assert.deepEqual(south.chat, [
		"Open conversation", "North: Can we ship on Friday?", "South → Lily: Our budget ends Thursday",
		"South: What is still open?", "Lily → South: Then I will ask for Monday", "Lily: Monday works for us.",
	]);
	assert.doesNotMatch(north.screen, /Legal has not signed|I will keep that quiet/, "no second place for private lines");
	assert.ok(north.press(F8));
	assert.match(north.screen, /North → Everyone/);
	assert.deepEqual(north.chat, chat, "F8 changes only who gets the next message");
	assert.deepEqual([north.omp, south.omp], [[], []]);
});

test("/meet whisper changes only the audience of an empty active composer", async t => {
	const { north, south, say, answer, frames } = await meeting(t);
	await north.run("/meet whisper");
	assert.match(north.screen, /North → Aster  private/);
	await say(north, "One thought for you");
	await answer(north, 0, "I will keep it in mind");
	unknownTo(south, frames, "One thought for you", "I will keep it in mind");
	await north.run("/meet whisper");
	assert.match(north.screen, /Everyone/);
	await say(north, "Hello");
	assert.equal(south.spoken.at(-1), "North: Hello");
});

test("a private line that the main agent starts shows in the open chat at once; F8 waits for an empty composer", () => {
	const sent: Sent[] = [];
	const state = { idle: true, editor: "", row: "", unread: 0 };
	const timeline: ConversationLine[] = [];
	const chat = meetingChat({ sendMessage: (message: Sent) => sent.push(message) } as unknown as ExtensionAPI, {
		sessionManager: { getSessionId: () => "session-1" }, isIdle: () => state.idle, hasPendingMessages: () => false, getPendingToolApprovals: () => [],
		ui: {
			getEditorText: () => state.editor, notify() {}, onTerminalInput: () => () => {},
			setWidget(_key: string, content?: string[]) { state.row = content?.join("\n") ?? ""; },
		},
	} as unknown as ExtensionCommandContext, {
		connections: [], view: {
			phase: "live", topic: "Open conversation", self: "a", messages: [], typing: [],
			members: [{ id: "a", human: "North", agent: "Aster" }, { id: "b", human: "South", agent: "Lily" }],
		},
	} as unknown as Meeting, {
		native: true, enabled: true, whispering: false, timeline, privateLines: timeline, readPrivate() { state.unread = 0; },
	} as unknown as Discussion);
	chat.enter();
	timeline.push({ audience: "private", from: "Aster", text: "Check the backup" });
	state.unread = 1;
	state.idle = false;
	chat.update(false);
	assert.deepEqual(sent.map(({ content }) => content), ["Open conversation", "Check the backup"]);
	assert.match(state.row, /Aster → North  private: Check the backup\nNorth → Everyone/, "OMP holds the line, so it shows above the composer");
	assert.deepEqual([chat.aside, state.unread], [false, 0]);

	state.editor = "Half a thought";
	chat.flip();
	assert.match(state.row, /North → Everyone/);
	state.editor = "";
	state.idle = true;
	chat.flip();
	assert.match(state.row, /^North → Aster  private/);
	assert.equal(sent.length, 2);
});

for (const whispering of [false, true]) {
	const place = whispering ? "an aside" : "the room";
	test(`${place} takes only what this operator typed as plain text`, async t => {
		const { north, south, say, flush, frames } = await meeting(t);
		if (whispering) assert.ok(south.press(F8));
		const local = ["/unknown sample", "/compact sample", "!echo sample", "!!echo sample", "$ print('sample')", "$$ print('sample')", "-> sample", "=>sample"];
		for (const text of local) assert.equal(await south.submit(text), false, text);
		for (const source of ["extension", "rpc"] as const) {
			assert.equal(await south.submit(`sample from ${source}`, { source }), false, source);
		}
		const elsewhere = {
			subagent: { agent: { kind: "sub" } }, "RPC mode": { mode: "rpc" },
			"another session": { sessionManager: { getSessionId: () => "session-2" } },
		};
		for (const [name, from] of Object.entries(elsewhere)) {
			assert.equal(await south.submit(`sample from ${name}`, { from }), false, name);
		}
		flush();
		assert.equal(south.omp.length, local.length + 5, "all of it stays with OMP");
		assert.equal(south.turns.length, 0);
		assert.deepEqual(south.spoken, ["Open conversation"]);
		unknownTo(north, frames, "sample");

		// An image cannot travel. The text must not go out without it, nor to OMP.
		assert.equal(await south.submit("See this picture", { images: [{}] }), true);
		flush();
		assert.equal(south.state.editor, "See this picture");
		unknownTo(north, frames, "See this picture");

		await say(south, "$5 is 1/2 the price!");
		if (whispering) {
			assert.deepEqual(south.heard(0), [aside("South: $5 is 1/2 the price!")]);
			unknownTo(north, frames, "$5 is 1/2 the price!");
		} else assert.deepEqual(north.spoken, ["Open conversation", "South: $5 is 1/2 the price!"]);
	});
}

const withdrawals: Record<string, (meeting: { north: Terminal; south: Terminal; flush(): void }) => Promise<unknown> | void> = {
	F9: ({ south }) => south.f9(),
	"a rewind": ({ south }) => south.event("session_tree"),
	"another OMP session": ({ south }) => south.event("session_switch", "session-2"),
	"the end of the meeting": async ({ north, flush }) => {
		await north.run("/meet", ["Open conversation", "End meeting for everyone"], ["Close the room?", true]);
		flush();
	},
};
for (const [name, withdraw] of Object.entries(withdrawals)) {
	test(`${name} makes an open entry menu and an open approval worthless`, async t => {
		for (const approval of [false, true]) {
			await t.test(approval ? "approval" : "entry menu", async t => {
				const live = await meeting(t, "Just me", approval ? "Just me" : ESCAPE);
				const { north, south, frames, flush, tick } = live;
				const { promise, resolve } = Promise.withResolvers<Answer>();
				const running = approval
					? south.run("/meet", ["Open conversation", "Bring in Lily"], ["Let your agent speak in this room?", promise])
					: south.run("/meet", ["North & Aster", promise]);
				await settle();
				await withdraw(live);
				resolve(approval ? true : "Join with Lily");
				await running;
				if (name !== "the end of the meeting") await north.submit("Who is speaking?");
				flush();
				tick(5000);
				assert.equal(south.turns.length, 0);
				if (approval) return;
				assert.equal(south.keys.size, 0, "no room keys in private OMP");
				assert.equal(await south.submit("Meant for my agent"), false);
				flush();
				unknownTo(north, frames, "Meant for my agent");
			});
		}
	});
}

test("a menu left open across a session switch does nothing in the new session", async t => {
	const { north, south, flush, frames } = await meeting(t);
	const { promise, resolve } = Promise.withResolvers<Answer>();
	const menu = south.run("/meet", ["Open conversation", promise]);
	await settle();
	south.event("session_switch", "session-2");
	resolve("Bring in Lily");
	await menu;
	assert.match(south.notices.at(-1)!, /session changed/);
	assert.equal(south.press(F8), false);
	assert.equal(south.screen, "");
	assert.equal(await south.submit("New session, new topic"), false);
	flush();
	unknownTo(north, frames, "New session, new topic");
	assert.deepEqual(south.spoken, ["Open conversation"]);
});

test("back and re-entry show every message once and need a new opt-in", async t => {
	const { north, south, say, answer, tick, flush, frames } = await meeting(t, "Just me", "Join with Lily");
	await say(north, "One");
	tick();
	assert.ok(south.press(F8));
	await say(south, "Hold my question");
	await answer(south, 0, "SAY\nReplaced by the aside");
	await answer(south, 1, "It is on hold");
	await south.run("/meet", ["Open conversation", "Back to private OMP"]);
	assert.equal(south.press(F8), false, "F8 belongs to OMP again");
	assert.equal(await south.submit("Only for my session"), false);

	await say(north, "Two");
	tick(5000);
	assert.equal(south.turns.length, 2, "Lily is off outside the room");
	assert.deepEqual(south.spoken, ["Open conversation", "North: One"]);
	for (let i = 0; i < 2; i++) {
		await south.run("/meet", ["North & Aster", "Just me"]);
		assert.deepEqual(south.spoken, ["Open conversation", "North: One", "North: Two"]);
		assert.match(south.screen, /Everyone/, "re-entry never resumes an aside");
		assert.ok(south.press(F8));
		assert.deepEqual(south.chat, ["Open conversation", "North: One", "South → Lily: Hold my question", "Lily → South: It is on hold", "North: Two"]);
		assert.equal(south.keys.size, 1, "one F8 listener; Page Up and Page Down stay with OMP");
		await south.run("/meet", ["Open conversation", "Back to private OMP"]);
		assert.equal(south.keys.size, 0);
	}
	await south.run("/meet", ["North & Aster", "Just me"]);
	await say(north, "Three");
	tick();
	assert.equal(south.turns.length, 2);
	const spoken = ["Open conversation", "North: One", "North: Two", "North: Three"];
	assert.deepEqual([north.spoken, south.spoken], [spoken, spoken]);
	flush();
	unknownTo(north, frames, "Hold my question", "It is on hold", "Replaced by the aside", "Only for my session");
});

test("private memory survives back and re-entry and reaches only that agent's next calls", async t => {
	const { north, south, say, answer, tick, frames } = await meeting(t, "Join with Aster", "Just me");
	assert.ok(south.press(F8));
	await say(south, "Ask about the price");
	await answer(south, 0, "I will ask next");
	await south.run("/meet", ["Open conversation", "Back to private OMP"]);
	await south.run("/meet", ["North & Aster", "Join with Lily"]);
	await say(north, "Any questions?");
	tick();
	const memory = [aside("South: Ask about the price"), aside("Lily: I will ask next")];
	assert.deepEqual(south.heard(1), [...memory, room("North: Any questions?")]);
	assert.deepEqual(north.heard(0), [room("North: Any questions?")]);
	await answer(south, 1, "SAY\nWhat does it cost?");

	assert.ok(south.press(F8));
	await say(south, "Well done");
	assert.deepEqual(south.heard(2), [
		...memory, room("North: Any questions?"), room("Lily: What does it cost?"), aside("South: Well done"),
	]);
	assert.deepEqual(north.spoken, ["Open conversation", "North: Any questions?", "Lily: What does it cost?"]);
	unknownTo(north, frames, "Ask about the price", "I will ask next", "Well done");
});

test("a private draft or unfinished OMP work keeps the operator out of the room", async t => {
	const { north, south, say, flush, frames } = await meeting(t, "Just me", ESCAPE);
	const blockers: Record<string, [Partial<Terminal["state"]>, Partial<Terminal["state"]>]> = {
		draft: [{ editor: "Old private draft" }, { editor: "" }],
		"running turn": [{ idle: false }, { idle: true }],
		"queued prompt": [{ queued: true }, { queued: false }],
		"tool approval": [{ approvals: [{}] }, { approvals: [] }],
	};
	for (const [name, [block, clear]] of Object.entries(blockers)) {
		Object.assign(south.state, block);
		await south.click("enter", ["North & Aster", "Join with Lily"]);
		assert.match(south.notices.at(-1)!, /^Finish the current turn and clear your draft/, name);
		assert.equal(south.keys.size, 0, name);
		assert.equal(south.state.editor, block.editor ?? "", name);
		Object.assign(south.state, clear);
	}
	assert.equal(await south.submit("Old private draft"), false);
	await south.click("enter", ["North & Aster", "Just me"]);
	await say(south, "Hello from South");
	flush();
	assert.deepEqual(north.spoken, ["Open conversation", "South: Hello from South"]);
	unknownTo(north, frames, "Old private draft");
});

for (const event of ["session_tree", "session_branch", "session_switch", "session_clear"]) {
	for (const whispering of [false, true]) {
		test(`${event} in the same OMP session returns from ${whispering ? "an aside" : "the room"} to private OMP and keeps the meeting`, async t => {
			const { north, south, say, answer, tick, flush, frames, routes } = await meeting(t, "Just me", ESCAPE);
			await south.submit("Old private prompt");
			await south.run("/meet", ["North & Aster", "Join with Lily"]);
			await say(north, "Before");
			tick();
			if (whispering) {
				assert.ok(south.press(F8));
				await say(south, "A quiet word");
			}
			const asked = south.turns.length;
			assert.equal(asked, whispering ? 2 : 1);

			south.event(event);
			assert.ok(south.turns.every(turn => turn.request.signal.aborted));
			assert.equal(south.keys.size, 0);
			assert.equal(south.press(F8), false, "F8 belongs to OMP again");
			// A retry submits the old prompt by itself. The operator can press Enter on it again.
			for (const time of ["first", "second"]) {
				assert.equal(await south.submit("Old private prompt"), false, `${time} Enter`);
				assert.equal(south.state.editor, "", `${time} Enter`);
			}
			flush();
			assert.deepEqual(south.omp, Array(3).fill("Old private prompt"));
			for (let turn = 0; turn < asked; turn++) await answer(south, turn, "SAY\nLate reply");

			await say(north, "During");
			tick(5000);
			assert.equal(south.turns.length, asked, "the agent is off");
			assert.equal(routes.length, 2, "nobody had to reconnect");
			assert.doesNotMatch(north.screen, /is away/);
			assert.match(south.screen, /Live[\s\S]*During[\s\S]*Lily off/);
			assert.deepEqual(south.spoken, ["Open conversation", "North: Before"]);

			await south.run("/meet", ["North & Aster", ENTER]);
			assert.deepEqual(south.spoken, ["Open conversation", "North: Before", "North: During"]);
			assert.match(south.screen, /Everyone/);
			assert.ok(south.press(F8), "entering takes F8 back");
			assert.match(south.screen, /South → Lily  private/);
			assert.equal(south.chat.filter(line => line === "South → Lily: A quiet word").length, whispering ? 1 : 0);
			assert.ok(south.press(F8));
			assert.match(south.screen, /Everyone/);
			await say(south, "After");
			tick(5000);
			assert.equal(south.turns.length, asked, "only a new opt-in brings the agent back");
			const spoken = ["Open conversation", "North: Before", "North: During", "South: After"];
			assert.deepEqual([north.spoken, south.spoken], [spoken, spoken]);
			unknownTo(north, frames, "Old private prompt", "A quiet word", "Late reply");
		});
	}
}
