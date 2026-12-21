import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import type { DiscussionTurn } from "../src/discussion.ts";
import type { Dial } from "../src/channel.ts";
import { registerSwitchboard } from "../src/switchboard.ts";
import { config, loopback } from "./loopback.ts";

function operator(dial: Dial) {
	const events = new Map();
	const commands = new Map();
	const answers: string[] = [];
	const warnings: string[] = [];
	const confirmations: string[] = [];
	const turns: { request: DiscussionTurn; answer(text: string): void }[] = [];
	let confirm = true;
	let editor = "";
	let widget = "";
	const ctx = {
		hasUI: true, agent: { kind: "main" }, sessionManager: { getSessionId: () => "private-session" },
		ui: {
			async input(title: string, _placeholder?: string, options?: { secret?: boolean }) {
				if (title.includes("invitation")) assert.equal(options?.secret, true);
				return answers.shift();
			},
			async editor(_title: string, value: string) { editor = value; return undefined; },
			async select(_title: string, options: string[]) { return options[0]; },
			async confirm(_title: string, message: string) { confirmations.push(message); return confirm; },
			setWidget(_key: string, lines?: string[]) { widget = lines?.join("\n") ?? ""; },
			notify(message: string, level: string) { if (level !== "info") warnings.push(message); },
		},
		runEphemeralTurn(request: DiscussionTurn) {
			const { promise, resolve } = Promise.withResolvers<{ replyText: string }>();
			turns.push({ request, answer: replyText => resolve({ replyText }) });
			return promise;
		},
	};
	registerSwitchboard({
		on(event: string, listener: unknown) { events.set(event, listener); },
		registerCommand(name: string, value: unknown) { commands.set(name, value); },
	} as ExtensionAPI, dial, () => config);
	return {
		ctx, turns, warnings, confirmations,
		approve(value: boolean) { confirm = value; },
		get editor() { return editor; }, get widget() { return widget; },
		async command(action: string, ...inputs: string[]) {
			answers.push(...inputs);
			await commands.get("switchboard").handler(action, ctx as unknown as ExtensionCommandContext);
		},
		say: (text: string) => commands.get("room").handler(text, ctx),
		event: (event: string) => events.get(event)({}, ctx),
	};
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
	await host.command("transcript");
	assert.doesNotMatch(host.editor, /Late answer|Unfinished draft/);
	assert.match(host.editor, /Lily \(agent\): .*Actual reply/);
	await host.say("One more");
	flush();
	t.mock.timers.tick(500);
	guest.event("session_switch");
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
