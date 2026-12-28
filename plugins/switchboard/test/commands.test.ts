import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import type { DiscussionTurn } from "../src/discussion.ts";
import type { Dial, Socket } from "../src/channel.ts";
import type { Kit } from "../src/room-ui.ts";
import { registerSwitchboard } from "../src/switchboard.ts";
import { config, loopback } from "./loopback.ts";

type AuditedTurn = DiscussionTurn & {
	onUsage(message: { usage: { totalTokens: number; cost: { total: number } }; content: string }): void;
};

type Node = { type: string; props: { onAction(action: string): void }; key?: string };
/** Stands in for OMP's node library in a terminal that draws buttons. */
const kit: Kit = { jsx: (type, props, key) => ({ type, props, key }), nativeSupports: () => true };

function operator(dial: Dial, { mode = "rpc", hostConfig }: { mode?: "rpc" | "tui"; hostConfig?: () => typeof config } = { hostConfig: () => config }) {
	const events = new Map();
	const commands = new Map();
	const shortcuts = new Map();
	const answers: string[] = [];
	const warnings: string[] = [];
	const notices: string[] = [];
	const asked: { title: string; placeholder?: string }[] = [];
	const confirmations: string[] = [];
	const turns: { request: AuditedTurn; answer(text: string): void }[] = [];
	let confirm = true;
	let editor = "";
	let widget = "";
	let menu: string[] = [];
	let card: Node | undefined;
	let approval: AbortSignal | undefined;
	// Keeps the next dialog of a kind on screen until the test answers it. It ignores an
	// abort, which OMP does not, so that a late "Yes" tests the plugin and not the host.
	type Dialog = "confirm" | "editor" | "select";
	const held = new Map<Dialog, Promise<any>>();
	function hold(kind: Dialog) {
		const { promise, resolve } = Promise.withResolvers<any>();
		held.set(kind, promise);
		return resolve;
	}
	function result(kind: Dialog, usual: unknown) {
		const answer = held.get(kind) ?? usual;
		held.delete(kind);
		return answer;
	}
	const ctx = {
		hasUI: true, mode, agent: { kind: "main" }, sessionManager: { getSessionId: () => "private-session" },
		ui: {
			async input(title: string, placeholder?: string, options?: { secret?: boolean }) {
				if (/invitation|link/.test(title)) assert.equal(options?.secret, true);
				asked.push({ title, placeholder });
				return answers.shift();
			},
			async editor(_title: string, value: string) { editor = value; return result("editor", undefined); },
			async select(_title: string, options: (string | { label: string })[]) {
				menu = options.map(option => typeof option === "string" ? option : option.label);
				return result("select", menu[0]);
			},
			async confirm(_title: string, message: string, options?: { initialIndex?: number; signal?: AbortSignal }) {
				assert.equal(options?.initialIndex, 1, "OMP must open on No");
				approval = options?.signal;
				confirmations.push(message);
				return result("confirm", confirm);
			},
			setWidget(_key: string, content?: string[] | (() => Node)) {
				card = typeof content === "function" ? content() : undefined;
				widget = card ? JSON.stringify(card, (key, value) => typeof value === "function" && key !== "onAction" ? value() ?? "" : value) : (content as string[] | undefined)?.join("\n") ?? "";
			},
			notify(message: string, level: string) { (level === "info" ? notices : warnings).push(message); },
		},
		runEphemeralTurn(request: AuditedTurn) {
			const { promise, resolve } = Promise.withResolvers<{ replyText: string }>();
			turns.push({ request, answer: replyText => resolve({ replyText }) });
			return promise;
		},
	};
	registerSwitchboard({
		registerMessageRenderer() {},
		on(event: string, listener: unknown) { events.set(event, listener); },
		registerCommand(name: string, value: unknown) { commands.set(name, value); },
		registerShortcut(key: string, value: unknown) { shortcuts.set(key, value); },
	} as ExtensionAPI, dial, hostConfig, async () => kit, async () => false);
	return {
		ctx, turns, warnings, notices, asked, confirmations, hold,
		approve(value: boolean) { confirm = value; },
		get editor() { return editor; }, get widget() { return widget; }, get approval() { return approval; },
		get menu() { return menu; }, get card() { return card; },
		async command(action: string, ...inputs: string[]) {
			answers.push(...inputs);
			await commands.get("switchboard").handler(action, ctx as unknown as ExtensionCommandContext);
		},
		say: (text: string) => commands.get("room").handler(text, ctx),
		press: (key: string) => shortcuts.get(key).handler(ctx),
		/** OMP updates the session ID before it announces a switch or branch. */
		event(event: string, sessionId = ctx.sessionManager.getSessionId()) {
			ctx.sessionManager.getSessionId = () => sessionId;
			events.get(event)({}, ctx);
		},
	};
}

/** North + Aster host a lobby and admit South + Lily, who paste the link as `copy` leaves it. */
async function gather(copy = (link: string) => link) {
	const wire = loopback();
	const host = operator(wire.dial);
	const guest = operator(wire.dial);
	await host.command("create", "North", "Aster", "Design review");
	await host.command("invite");
	wire.flush();
	await host.command("links");
	await guest.command("join", "South", "Lily", copy(host.editor));
	wire.flush();
	await host.command("admit");
	wire.flush();
	assert.match(guest.widget, /· lobby ·/);
	return { host, guest, ...wire };
}
async function meet() {
	const meeting = await gather();
	await meeting.host.command("start");
	meeting.flush();
	assert.match(meeting.guest.widget, /· live ·/);
	return meeting;
}

test("operator approval is local, autonomous drafts are private, revoked and session-scoped", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { dial, flush, frames, routes } = loopback();
	const host = operator(dial);
	const guest = operator(dial);
	assert.equal(routes.length, 0);
	await host.command("create", "North", "Aster", "Design review");
	await host.command("invite");
	flush();
	await host.command("links");
	assert.match(host.editor, /^switchboard:/);
	guest.approve(false);
	await guest.command("join", "South", "Lily", host.editor);
	assert.equal(routes.length, 1);
	guest.approve(true);
	await guest.command("join", "South", "Lily", host.editor);
	flush();
	await host.command("admit");
	flush();
	await host.command("start");
	flush();
	await host.say("New idea");
	flush();
	t.mock.timers.tick(1000);
	assert.equal(guest.turns.length, 0);
	guest.approve(false);
	await guest.command("enable");
	assert.match(guest.confirmations.at(-1)!, /Design review[\s\S]*North[\s\S]*Lily[\s\S]*no spending cap/);
	assert.match(guest.widget, /Lily off/);
	guest.approve(true);
	await guest.command("enable");
	assert.match(guest.widget, /Lily ON/);
	await host.say("Thoughts?");
	flush();
	t.mock.timers.tick(500);
	assert.equal(host.turns.length, 0);
	assert.equal(guest.turns.length, 1);
	const [first] = guest.turns;
	assert.equal(first.request.tools, false);
	assert.match(first.request.promptText, /Thoughts\?/);
	assert.doesNotMatch(first.request.promptText, /switchboard:\/\/|private-session/);
	first.request.onTextDelta("SAY\nUnfinished draft");
	flush();
	assert.match(host.widget, /Lily is typing/);
	assert.doesNotMatch(host.widget, /Unfinished draft/);
	await guest.command("stop");
	assert.ok(first.request.signal.aborted);
	first.request.onUsage({ usage: { totalTokens: 251, cost: { total: 0.003 } }, content: "Unfinished draft" });
	first.answer("SAY\nLate answer");
	await Promise.resolve();
	flush();
	assert.doesNotMatch(host.widget, /is typing|Late answer/);
	await guest.command("enable");
	await host.say("Again");
	flush();
	t.mock.timers.tick(500);
	guest.turns[1].answer("SAY\nActual reply");
	await Promise.resolve();
	flush();
	assert.match(host.widget, /Lily: .*Actual reply/);
	await guest.command("audit");
	assert.match(guest.editor, /through #2[\s\S]+through #3/);
	assert.match(guest.editor, /251 tokens · est\. \$0\.00300/);
	assert.doesNotMatch(guest.editor, /Unfinished draft|Late answer|Thoughts\?/);
	await host.command("transcript");
	assert.doesNotMatch(host.editor, /Late answer|Unfinished draft/);
	assert.match(host.editor, /Lily \(agent\): .*Actual reply/);
	await host.say("One more");
	flush();
	t.mock.timers.tick(500);
	guest.event("session_switch", "another-session");
	assert.ok(guest.turns[2].request.signal.aborted);
	guest.turns[2].answer("SAY\nWrong session");
	await Promise.resolve();
	flush();
	assert.equal(guest.widget, "");
	assert.doesNotMatch(host.widget, /Wrong session/);
	assert.deepEqual([host.warnings, guest.warnings], [[], []]);
	assert.ok(frames.length > 5);
	host.event("session_shutdown");
	assert.equal(host.widget, "");
});

test("Ctrl-G or a lost link stops only the agent: an open message, brief, reconnect or leave goes through", { timeout: 5000 }, async t => {
	const { host, guest, guests, flush } = await meet();
	await guest.command("pane");
	const pane = createConnection(/'([^']+\/pane)'$/.exec(guest.editor)![1]);
	pane.on("error", () => {}).resume();
	t.after(() => {
		pane.destroy();
		guest.event("session_shutdown");
	});
	async function ctrlGDuring(dialog: "editor" | "select", action: string, answer: string) {
		await guest.command("enable");
		assert.match(guest.widget, /Lily ON/);
		const submit = guest.hold(dialog);
		const done = guest.command(action);
		pane.write('["stop"]\n');
		while (guest.widget.includes("Lily ON")) await setImmediate();
		submit(answer);
		await done;
		flush();
	}
	await ctrlGDuring("editor", "say", "Human point");
	assert.match(host.widget, /South: "Human point"/);
	await ctrlGDuring("editor", "brief", "Mention the budget");
	await guest.command("brief");
	assert.equal(guest.editor, "Mention the budget");
	const choose = guest.hold("select");
	const menu = guest.command("");
	guests[0].close();
	flush();
	assert.match(guest.widget, /· offline ·/);
	choose("reconnect");
	await menu;
	flush();
	assert.match(guest.widget, /· live ·/);
	await ctrlGDuring("select", "", "leave");
	assert.equal(guest.widget, "");
	assert.deepEqual(guest.warnings, []);
});

type Operator = { command(action: string): Promise<void>; event(name: string, sessionId?: string): void; press(key: string): void; readonly widget: string };
type Meeting = { host: Operator; guest: Operator; guests: Socket[]; flush(): void };
const interruptions: Record<string, (meeting: Meeting) => unknown> = {
	"stopping the agent": ({ guest }) => guest.command("stop"),
	async "a lost link, even after reconnecting"({ guest, guests, flush }) {
		guests[0].close();
		flush();
		await guest.command("reconnect");
		flush();
		assert.match(guest.widget, /· live ·/);
	},
	async "the host leaving"({ host, flush }) {
		await host.command("leave");
		flush();
	},
	"a session switch": ({ guest }) => guest.event("session_switch", "another-session"),
	"rewinding the same session": ({ guest }) => guest.event("session_tree"),
};
for (const [name, interrupt] of Object.entries(interruptions)) {
	test(`${name} withdraws an approval that is still on screen`, async t => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const meeting = await meet();
		const { host, guest, flush } = meeting;
		const answer = guest.hold("confirm");
		const enabling = guest.command("enable");
		await interrupt(meeting);
		assert.ok(guest.approval?.aborted, "OMP must close the dialog");
		answer(true);
		await enabling;
		assert.match(guest.warnings.join("\n"), /^Approval withdrawn[^\n]*$/);
		assert.doesNotMatch(guest.widget, /Lily ON/);
		await host.say("Anyone there?");
		flush();
		t.mock.timers.tick(1000);
		assert.equal(guest.turns.length, 0);
	});
}

const interrupted: Record<string, (guest: Operator) => void> = {
	"F9": guest => guest.press("f9"),
	"a rewind, edit or retry": guest => guest.event("session_tree"),
	"a context reset": guest => guest.event("session_clear"),
	"a session reload": guest => guest.event("session_switch"),
};
for (const [name, interrupt] of Object.entries(interrupted)) {
	test(`${name} stops the agent at once but keeps the room and an open message`, async t => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { host, guest, flush } = await meet();
		await guest.command("enable");
		await host.say("Thoughts?");
		flush();
		t.mock.timers.tick(500);
		const [{ request, answer }] = guest.turns;
		request.onTextDelta("SAY\nOld context");
		const submit = guest.hold("editor");
		const saying = guest.command("say");
		interrupt(guest);
		assert.ok(request.signal.aborted);
		assert.match(guest.widget, /· live ·[\s\S]*Lily off/);
		answer("SAY\nOld context");
		submit("Human point");
		await saying;
		flush();
		assert.match(host.widget, /· live ·.*\nSouth: "Human point"\n/);
		await host.say("Anyone there?");
		flush();
		t.mock.timers.tick(1000);
		assert.equal(guest.turns.length, 1);
		await guest.command("enable");
		await host.say("Welcome back");
		flush();
		t.mock.timers.tick(500);
		assert.equal(guest.turns.length, 2);
		assert.deepEqual(guest.warnings, []);
	});
}

test("another OMP session or a shutdown closes the room; F9 without a room does nothing", async () => {
	for (const [event, sessionId] of [
		["session_switch", "another-session"], ["session_branch", "another-session"], ["session_shutdown", undefined],
	] as const) {
		const { host, guest, flush } = await meet();
		guest.event(event, sessionId);
		flush();
		assert.equal(guest.widget, "");
		assert.match(host.widget, /South is away/);
		guest.press("f9");
		assert.equal(guest.widget, "");
	}
});

test("a cancelled or stale message is never posted; one that failed is offered again", async () => {
	const { host, guest, guests, flush } = await meet();
	async function write(text: string, meanwhile = () => {}) {
		const submit = guest.hold("editor");
		const saying = guest.command("say");
		meanwhile();
		submit(text);
		await saying;
		flush();
	}
	await write("Typed as the link dropped", () => {
		guests[0].close();
		flush();
	});
	assert.match(guest.warnings.join("\n"), /^Not sent: the room is offline\.[^\n]*$/);
	await guest.command("reconnect");
	flush();
	await guest.command("say"); // Reopened, then cancelled.
	flush();
	assert.equal(guest.editor, "Typed as the link dropped");
	await host.command("transcript");
	assert.equal(host.editor, "");
	await write(guest.editor);
	await guest.command("say");
	assert.equal(guest.editor, "");
	await write("For the previous session", () => {
		guest.ctx.sessionManager.getSessionId = () => "another-session";
	});
	assert.match(guest.warnings.at(-1)!, /session changed/);
	assert.equal(guest.warnings.length, 2);
	await host.command("transcript");
	assert.equal(host.editor, '#1 South (human): "Typed as the link dropped"');
});

test("starting with an audience that changed during review fails visibly", async () => {
	const { host, flush } = await gather();
	const answer = host.hold("confirm");
	const starting = host.command("start");
	await host.command("revoke");
	answer(true);
	await starting;
	flush();
	assert.match(host.warnings.join("\n"), /^The audience changed[^\n]*$/);
	assert.match(host.widget, /· lobby ·/);
});

test("a disconnected guest is named while the locked audience stays whole", async () => {
	const { host, guest, guests, hosts, flush } = await meet();
	assert.doesNotMatch(host.widget, /away/);
	guests[0].close();
	flush();
	assert.match(host.widget, /· live ·[\s\S]*South is away/);
	await host.command("status");
	assert.match(host.editor, /"North" with "Aster"\n"South" with "Lily" · disconnected\nSouth · waiting/);
	host.approve(false);
	await host.command("enable");
	assert.match(host.confirmations.at(-1)!, /"South" with "Lily" · disconnected/);
	await host.say("Still here");
	await guest.command("reconnect");
	flush();
	assert.doesNotMatch(host.widget, /away/);
	assert.match(guest.widget, /North: "Still here"/);
	[...hosts.values()][0].close();
	flush();
	await host.command("status");
	assert.match(host.editor, /South · lost: Connection lost/);
	assert.deepEqual(host.warnings, []);
});

test("a link copied out of a framed terminal dialog still joins", async () => {
	// OMP's one-line input turns the pasted line breaks into spaces.
	const { guest } = await gather(link => `${link}▏`.replace(/.{1,40}/g, "│ │ $& │ │ "));
	assert.deepEqual(guest.warnings, []);
});

test("no headless, spawned or implicit join; bad secret stays out of notifications", async () => {
	const { dial, routes } = loopback();
	const host = operator(dial);
	host.ctx.hasUI = false;
	await host.command("create");
	host.ctx.hasUI = true;
	host.ctx.agent.kind = "sub";
	await host.command("create");
	host.ctx.agent.kind = "main";
	await host.command("join", "South", "Lily", "switchboard://private.invalid/#never-record-this");
	assert.equal(host.warnings.length, 1);
	assert.doesNotMatch(host.warnings[0], /private.invalid|never-record-this/);
	assert.equal(routes.length, 0);
});

test("the first menu explains both paths; an old action name still answers an RPC menu", async () => {
	const { dial } = loopback();
	const host = operator(dial);
	host.hold("select")(undefined);
	await host.command("");
	assert.deepEqual(host.menu, ["Host a meeting", "Join a meeting"]);
	host.hold("select")("create");
	await host.command("", "North", "Aster", "Design review");
	assert.match(host.widget, /· lobby · Design review[\s\S]*Aster off/);
	assert.deepEqual(host.asked.map(({ title }) => title), ["Your public human name", "Your public agent name (initially off)", "Meeting topic and purpose"]);
});

test("a host without a usable relay file learns the fix before typing anything, and never sees the file's content", async t => {
	const home = mkdtempSync(join(tmpdir(), "switchboard-home-"));
	const before = process.env.HOME;
	process.env.HOME = home;
	t.after(() => {
		if (before === undefined) delete process.env.HOME;
		else process.env.HOME = before;
		rmSync(home, { recursive: true });
	});
	const host = operator(loopback().dial, {});
	const dir = join(home, ".config", "omp-switchboard");
	const file = join(dir, "host.json");
	await host.command("create", "North");
	assert.match(host.warnings.at(-1)!, /own relay[\s\S]*You can join a meeting without it/);
	mkdirSync(dir, { recursive: true });
	writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
	chmodSync(file, 0o644);
	await host.command("create");
	assert.match(host.warnings.at(-1)!, /chmod 600/);
	chmodSync(file, 0o600);
	writeFileSync(file, '{"relay": "wss://relay.invalid", "token": "never-show-this"');
	await host.command("create");
	assert.match(host.warnings.at(-1)!, /"relay"[\s\S]*"token"/);
	assert.doesNotMatch(host.warnings.join("\n"), /never-show-this|relay\.invalid/);
	assert.deepEqual(host.asked, []);
	writeFileSync(file, JSON.stringify(config));
	await host.command("create", "Aster", "Design review");
	assert.equal(host.warnings.length, 3);
	assert.equal(host.asked.length, 3);
});

/** Host in OMP's own interface, with one link ready. */
async function lobby() {
	const wire = loopback();
	const host = operator(wire.dial, { mode: "tui", hostConfig: () => config });
	const guest = operator(wire.dial, { mode: "tui", hostConfig: () => config });
	await host.command("create", "North", "Aster", "Design review");
	const click = async (who: typeof host, action: string, card = who.card!) => {
		card.props.onAction(action);
		await setImmediate();
		wire.flush();
	};
	return { host, guest, click, ...wire };
}

test("the card leads through a meeting by clicks; routine notices and link secrets stay out of the transcript and card", async () => {
	const { host, guest, click, flush, routes } = await lobby();
	assert.equal(routes.length, 0, "opening a room contacts nobody");
	await click(host, "invite");
	assert.match(host.widget, /Guest link ready/);
	await click(host, "links");
	const link = host.editor;
	assert.match(link, /^switchboard:/);
	await guest.command("join", "South", "Lily", link);
	flush();
	const [fingerprint] = /[0-9a-f]{24}/.exec(guest.widget)!;
	await click(host, "admit");
	assert.match(host.confirmations.at(-1)!, new RegExp(`"South" with agent "Lily"[\\s\\S]*privately first:\\n${fingerprint}$`));
	assert.match(guest.widget, /You are in/);
	await click(host, "start");
	assert.match(host.widget, /"Live"/);
	for (const { widget } of [host, guest]) {
		assert.doesNotMatch(widget, /switchboard:\/\/|relay\.invalid/);
		assert.ok(!widget.includes(link.split("#")[1].split(".")[0]));
	}
	assert.deepEqual([host.notices, guest.notices, host.warnings, guest.warnings], [[], [], [], []]);
});

test("RPC clients keep every notice", async () => {
	const { host, guest } = await gather();
	assert.equal(host.notices.length, 2);
	assert.match(guest.notices.join("\n"), /[0-9a-f]{24}/);
});

test("an undelivered message is reported even where the card replaces notices", async () => {
	const { host, guest, click, flush, drop, guests } = await lobby();
	await click(host, "invite");
	await host.command("links");
	await guest.command("join", "South", "Lily", host.editor);
	flush();
	await host.command("admit");
	flush();
	await host.command("start");
	flush();
	await guest.say("Did this arrive?");
	drop();
	guests[0].close();
	flush();
	assert.match(guest.notices.join("\n"), /unconfirmed/);
});

test("clicks never stack dialogs, always stop the agent, and do nothing once the room is gone", async () => {
	const { host, guest, click, flush, routes } = await lobby();
	await click(host, "invite");
	await host.command("links");
	await guest.command("join", "South", "Lily", host.editor);
	flush();
	await host.command("admit");
	await host.command("start");
	flush();
	await guest.command("enable");
	assert.match(guest.widget, /Lily ON/);
	const submit = guest.hold("editor");
	const saying = guest.command("say");
	const asked = guest.confirmations.length;
	await click(guest, "leave");
	assert.equal(guest.confirmations.length, asked);
	await click(guest, "stop");
	assert.match(guest.widget, /Lily off/);
	submit("Human point");
	await saying;
	flush();
	assert.match(host.widget, /Human point/);

	const old = guest.card!;
	guest.event("session_switch", "another-session");
	assert.equal(guest.widget, "");
	const count = routes.length;
	for (const action of ["stop", "reconnect", "say", ""]) await click(guest, action, old);
	assert.equal(guest.widget, "", "a late click must not bring the card back");
	assert.equal(routes.length, count);
});

test("closing a room with something to lose asks first and opens on No", async () => {
	const { host, guest, click, flush } = await lobby();
	await click(host, "invite");
	await host.command("links");
	await guest.command("join", "South", "Lily", host.editor);
	flush();
	await host.command("admit");
	flush();
	host.approve(false);
	await host.command("leave");
	assert.match(host.confirmations.at(-1)!, /for everyone/);
	assert.notEqual(host.widget, "");
	host.approve(true);
	await host.command("leave");
	flush();
	assert.equal(host.widget, "");
	assert.match(guest.widget, /Meeting ended/);
});

test("an incomplete link is asked for again; only names a room accepted are offered later", async () => {
	const { host, guest, click, flush } = await lobby();
	await click(host, "invite");
	await host.command("links");
	await guest.command("join", "South", "South", host.editor);
	assert.match(guest.warnings.join("\n"), /different name/);
	await guest.command("join", "South", "Lily", host.editor.slice(0, -4), host.editor);
	flush();
	assert.equal(guest.warnings.length, 2);
	assert.match(guest.widget, /Waiting for the host/);
	assert.equal(guest.asked.some(({ placeholder }) => placeholder), false);
	await guest.command("leave");
	guest.asked.length = 0;
	await guest.command("join", "", "", "");
	assert.deepEqual(guest.asked.map(({ placeholder }) => placeholder), ["South", "Lily", undefined]);
	assert.equal(guest.asked[0].title, "Your name in the room · 1 of 3");
	assert.ok(guest.asked.every(item => !item.title.includes("\n")));
});

test("a different private session never offers the last operator's public identity", async () => {
	const { host } = await lobby();
	await host.command("leave");
	host.event("session_switch", "new-session");
	host.asked.length = 0;
	await host.command("create", "River", "Blue", "New topic");
	assert.equal(host.asked.length, 3);
	assert.ok(host.asked.every(({ placeholder }) => !placeholder));
});
