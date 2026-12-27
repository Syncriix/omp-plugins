import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import type { DiscussionTurn } from "../src/discussion.ts";
import type { Dial, Socket } from "../src/channel.ts";
import { registerSwitchboard } from "../src/switchboard.ts";
import { config, loopback } from "./loopback.ts";

type AuditedTurn = DiscussionTurn & {
	onUsage(message: { usage: { totalTokens: number; cost: { total: number } }; content: string }): void;
};

function operator(dial: Dial) {
	const events = new Map();
	const commands = new Map();
	const shortcuts = new Map();
	const answers: string[] = [];
	const warnings: string[] = [];
	const confirmations: string[] = [];
	const turns: { request: AuditedTurn; answer(text: string): void }[] = [];
	let confirm = true;
	let editor = "";
	let widget = "";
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
		hasUI: true, agent: { kind: "main" }, sessionManager: { getSessionId: () => "private-session" },
		ui: {
			async input(title: string, _placeholder?: string, options?: { secret?: boolean }) {
				if (title.includes("invitation")) assert.equal(options?.secret, true);
				return answers.shift();
			},
			async editor(_title: string, value: string) { editor = value; return result("editor", undefined); },
			async select(_title: string, options: string[]) { return result("select", options[0]); },
			async confirm(_title: string, message: string, options?: { initialIndex?: number; signal?: AbortSignal }) {
				assert.equal(options?.initialIndex, 1, "OMP must open on No");
				approval = options?.signal;
				confirmations.push(message);
				return result("confirm", confirm);
			},
			setWidget(_key: string, lines?: string[]) { widget = lines?.join("\n") ?? ""; },
			notify(message: string, level: string) { if (level !== "info") warnings.push(message); },
		},
		runEphemeralTurn(request: AuditedTurn) {
			const { promise, resolve } = Promise.withResolvers<{ replyText: string }>();
			turns.push({ request, answer: replyText => resolve({ replyText }) });
			return promise;
		},
	};
	registerSwitchboard({
		on(event: string, listener: unknown) { events.set(event, listener); },
		registerCommand(name: string, value: unknown) { commands.set(name, value); },
		registerShortcut(key: string, value: unknown) { shortcuts.set(key, value); },
	} as ExtensionAPI, dial, () => config);
	return {
		ctx, turns, warnings, confirmations, hold,
		approve(value: boolean) { confirm = value; },
		get editor() { return editor; }, get widget() { return widget; }, get approval() { return approval; },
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
	assert.match(host.widget, /Typing: Lily/);
	assert.doesNotMatch(host.widget, /Unfinished draft/);
	await guest.command("stop");
	assert.ok(first.request.signal.aborted);
	first.request.onUsage({ usage: { totalTokens: 251, cost: { total: 0.003 } }, content: "Unfinished draft" });
	first.answer("SAY\nLate answer");
	await Promise.resolve();
	flush();
	assert.doesNotMatch(host.widget, /Typing|Late answer/);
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
		assert.match(guest.widget, /· live · Lily off/);
		answer("SAY\nOld context");
		submit("Human point");
		await saying;
		flush();
		assert.match(host.widget, /· live ·.*\n#2 South: "Human point"$/);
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
		assert.match(host.widget, /\nDisconnected: South \+ Lily$/);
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
	assert.doesNotMatch(host.widget, /Disconnected/);
	guests[0].close();
	flush();
	assert.match(host.widget, /· live ·.*\nDisconnected: South \+ Lily$/);
	await host.command("status");
	assert.match(host.editor, /"North" with "Aster"\n"South" with "Lily" · disconnected\nSouth · waiting/);
	host.approve(false);
	await host.command("enable");
	assert.match(host.confirmations.at(-1)!, /"South" with "Lily" · disconnected/);
	await host.say("Still here");
	await guest.command("reconnect");
	flush();
	assert.doesNotMatch(host.widget, /Disconnected/);
	assert.match(guest.widget, /North: "Still here"/);
	[...hosts.values()][0].close();
	flush();
	await host.command("status");
	assert.match(host.editor, /South · lost here, use \/switchboard reconnect/);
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
