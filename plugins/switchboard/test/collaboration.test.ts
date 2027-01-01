import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Collaboration, registerCollaboration, type Participation } from "../src/collaboration.ts";
import { readDecision, registerChatDisplay } from "../src/delivery.ts";
import { chooseTools, editProfile, introduction, readProfile, saveProfile, seatDefaults, toolLabels } from "../src/profile.ts";
import { chooseSeat } from "../src/seat.ts";
import type { View } from "../src/types.ts";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

function setup(t: TestContext, participation: Participation = "natural", tools?: "ask" | "deny" | "omp") {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const wake: string[] = [], published: string[] = [];
	let busy = false;
	const chat = new Collaboration({
		introduction: "My local persona", guidance: "My briefing", participation, tools,
		publish: body => published.push(body), wake: (_, marker) => wake.push(marker), changed() {}, available: () => !busy,
	});
	let view: View = { phase: "live", topic: "Our review", self: "a", typing: [], messages: [], members: [
		{ id: "a", human: "Mira", agent: "Pip" }, { id: "b", human: "Jonas", agent: "Kit" },
	] };
	chat.update(view);
	return {
		chat, published, wake, tick() { t.mock.timers.tick(600); }, busy(value: boolean) { busy = value; },
		snapshot() {
			const msg = chat.project([])?.at(-1);
			assert.ok(msg && msg.role === "user" && Array.isArray(msg.content) && msg.content[0].type === "text");
			return { ...JSON.parse(msg.content[0].text.slice(msg.content[0].text.indexOf("{"))), ticket: chat.grant };
		},
		update(change: Partial<View>) { view = { ...view, ...change }; chat.update(view); },
		incoming(text: string, author = "b") {
			view = { ...view, messages: [...view.messages, { seq: view.messages.length + 1, author, text, kind: "agent" }] };
			chat.update(view);
		},
	};
}

test("distinguish passing from failure, a private request and never being invoked", t => {
	const { chat, incoming, wake, tick } = setup(t);
	assert.equal(chat.activity, undefined);
	chat.enable();
	assert.equal(chat.activity, "Idle");
	incoming("Question"); assert.equal(chat.activity, "Queued"); tick(); chat.begin(wake[0]);
	assert.equal(chat.activity, "Responding to #1");
	chat.finish("passed"); chat.settle();
	assert.equal(chat.activity, "Idle · passed on #1");
	chat.whisper("An aside"); tick(); chat.begin(wake[1]); chat.settle();
	assert.equal(chat.activity, "Idle · passed on #1");
	assert.equal(chat.activityLog.length, 1);
	incoming("Next"); tick(); chat.begin(wake[2]); chat.settle();
	assert.equal(chat.activity, "Failed on #2");
	incoming("Tool request"); tick(); chat.begin(wake[3]); chat.toolsDeclined(); chat.settle();
	assert.equal(chat.activity, "Tools declined on #3");
	chat.stop();
	assert.equal(chat.activity, undefined);
});

test("a crossing agent reply records three positions and a public echo does not wake the sender", t => {
	const { chat, incoming, wake, tick } = setup(t);
	chat.enable(); incoming("Question"); tick(); chat.begin(wake[0]);
	incoming("Other side finished");
	chat.send(chat.grant, "room", "My answer"); chat.settle();
	assert.match(chat.activityLog[0], /no echo/);
	incoming("My answer", "a");
	assert.deepEqual(chat.activityLog, ["Saw through #1 · sent at #2 · published #3"]);
	tick(); chat.begin(wake[1]); chat.finish("passed"); chat.settle(); tick();
	assert.equal(wake.length, 2);
});

test("saved pairs are role-specific and contain no topics, invitations or permissions", t => {
	const dir = mkdtempSync(join(tmpdir(), "switchboard-seats-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const host = seatDefaults(true, dir), guest = seatDefaults(false, dir);
	const seat = { names: { human: "Mira", humanColor: "mint", agent: "Pip", agentColor: "ice" }, participation: "natural" } as const;
	const extra = { ...seat, invite: "do not save", tools: "omp", topic: "secret", enabled: true };
	host.save(extra);
	assert.equal(guest.read(), undefined);
	guest.save({ names: { ...seat.names, human: "Jonas", agent: "Kit" }, participation: "addressed" });
	assert.deepEqual(host.read(), seat);
	assert.equal(guest.read()?.names.agent, "Kit");
	assert.equal(guest.read()?.participation, "addressed");
	const path = join(dir, "last-host.json");
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), seat);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	writeFileSync(path, JSON.stringify({ names: { ...seat.names, agent: "Mira" } }));
	assert.equal(host.read(), undefined);
});

test("the room tools chooser is local, sticky, reversible and preserves the introduction", async t => {
	const dir = mkdtempSync(join(tmpdir(), "switchboard-tools-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "profile.json");
	saveProfile({ introduction: "Local prose", file: "/not-read-here" }, path);
	const choices = [toolLabels.omp, undefined, toolLabels.deny, toolLabels.ask];
	const ctx = { ui: { select: async () => choices.shift() } } as unknown as ExtensionContext;
	const signal = new AbortController().signal;
	for (const expected of ["omp", "omp", "deny", "ask"]) {
		await chooseTools(ctx, signal, undefined, path);
		assert.deepEqual(readProfile(path), { introduction: "Local prose", file: "/not-read-here", tools: expected });
	}
	writeFileSync(path, JSON.stringify({ introduction: "Local prose", tools: true }));
	assert.equal(readProfile(path).tools, "ask");
});

for (const policy of ["omp", "deny"] as const) {
	test(`${policy}: no Switchboard prompt, no bypass after cancellation, private tools unchanged`, async t => {
		const { chat, incoming, tick, wake } = setup(t, "natural", policy);
		const hooks = new Map<string, Function>();
		const ctx = { agent: { kind: "main" }, ui: { confirm() { assert.fail("unexpected Switchboard confirmation"); } } };
		registerCollaboration({
			registerAssistantTextRenderer() {}, on(name: string, hook: Function) { hooks.set(name, hook); },
		} as unknown as ExtensionAPI, () => chat);
		const start = hooks.get("before_agent_start")!;
		const tool = hooks.get("tool_call")!;
		chat.enable(); incoming("Check the build"); tick(); start({ prompt: wake[0], systemPrompt: [] }, ctx);
		for (const toolName of ["read", "bash"]) {
			const result = await tool({ toolName }, ctx);
			assert.equal(result?.block, policy === "deny" ? true : undefined);
		}
		chat.stop();
		assert.equal((await tool({ toolName: "bash" }, ctx)).block, true);
		chat.whisper("Private question"); tick(); start({ prompt: wake[1], systemPrompt: [] }, ctx);
		assert.equal(await tool({ toolName: "bash" }, ctx), undefined);
	});
}

test("the active agent can initiate a private line and work locally without a broadcast", t => {
	const { chat, tick, wake, incoming, snapshot, published } = setup(t);
	chat.join(); tick();
	assert.equal(chat.begin(wake[0]), "join");
	const { ticket } = snapshot();
	chat.send(ticket, "private", "Double-check the backup");
	assert.equal(chat.unread, 1);
	assert.deepEqual(published, []);
	chat.readPrivate(); assert.equal(chat.unread, 0);
	chat.send(ticket, "room", "When was the backup taken?");
	assert.throws(() => chat.send(ticket, "room", "twice"));
	incoming("When was the backup taken?", "a"); tick();
	assert.equal(wake.length, 1);
	assert.deepEqual(published, ["When was the backup taken?"]);
	assert.deepEqual(snapshot().turns.map((m: { audience: string }) => m.audience), ["private", "room"]);
	chat.settle(); assert.throws(() => chat.send(ticket, "private", "late"));
});

test("paused reads catch up in both ordinary OMP and private requests; no private turn can initiate public speech", t => {
	const { chat, tick, wake, incoming, snapshot, published } = setup(t);
	chat.enable(); chat.stop(); incoming("First"); incoming("Second"); tick();
	assert.deepEqual(wake, []); assert.equal(snapshot().turns.length, 2);
	chat.whisper("Your opinion?"); tick(); assert.equal(chat.begin(wake[0]), "private");
	assert.throws(() => chat.send(snapshot().ticket, "room", "Not here"));
	chat.send(snapshot().ticket, "private", "Ask for a restore."); chat.settle();
	chat.enable(); tick(); assert.equal(wake.length, 1);
	assert.deepEqual(published, []);
	incoming("Third"); tick(); chat.begin(wake[1]);
	assert.deepEqual(snapshot().turns.map((m: { text: string }) => m.text), ["First", "Second", "Your opinion?", "Ask for a restore.", "Third"]);
	chat.whisper("Wait"); tick(); chat.begin(wake[2]);
	assert.throws(() => chat.send(snapshot().ticket, "room", "Too late"));
});

test("a public question arriving during a private exchange has a separate, later turn", t => {
	const { chat, tick, wake, incoming, snapshot, published } = setup(t);
	chat.enable(); chat.whisper("Hold that thought"); incoming("Is that still true?"); tick();
	assert.equal(chat.begin(wake[0]), "private");
	assert.equal(snapshot().canSendToRoom, false);
	assert.throws(() => chat.send(snapshot().ticket, "room", "Not public"));
	chat.send(snapshot().ticket, "private", "Understood.");
	chat.settle(); tick();
	assert.equal(chat.begin(wake[1]), "room");
	chat.send(snapshot().ticket, "room", "Yes.");
	assert.deepEqual(published, ["Yes."]);
});

test("a concurrent speaker does not cancel a valid reply; a private interruption still does", t => {
	const { chat, incoming, snapshot, published, tick, wake } = setup(t);
	chat.enable(); incoming("First"); tick(); chat.begin(wake[0]);
	const started = snapshot();
	incoming("Second");
	chat.send(started.ticket, "room", "I finished too.");
	assert.deepEqual(published, ["I finished too."]);
	chat.settle(); tick(); assert.equal(chat.begin(wake[1]), "room");
	const held = snapshot(); chat.whisper("Wait");
	assert.throws(() => chat.send(held.ticket, "room", "not now"));
});

test("the speaking grant does not survive a stop, rejoin, or changed room", t => {
	const { chat, incoming, snapshot, update, published, tick, wake } = setup(t);
	chat.enable(); incoming("First"); tick(); chat.begin(wake[0]);
	const next = snapshot(); chat.stop(); chat.enable();
	assert.throws(() => chat.send(next.ticket, "room", "stopped"));
	chat.whisper("aside"); update({ phase: "offline" }); assert.equal(chat.project([]), undefined);
	update({ phase: "live" }); assert.equal(chat.enabled, false); assert.equal(chat.privateLines.length, 1);
	chat.enable(); update({ topic: "Changed" }); assert.equal(chat.enabled, false); assert.deepEqual(chat.privateLines, []);
	chat.dispose(); assert.equal(chat.prompt, undefined); assert.deepEqual(published, []);
});

test("addressed participation waits for the agent's name; busy work batches a later wake", t => {
	const { chat, tick, wake, incoming, busy } = setup(t, "addressed");
	chat.join(); incoming("Pipelines work"); tick(); assert.equal(wake.length, 0);
	busy(true); incoming("Pip, can you check?"); tick(); assert.equal(wake.length, 0);
	busy(false); chat.settle(); tick(); assert.equal(wake.length, 1);
});

test("profile snapshots are local, editable and reload file contents without storing them", t => {
	const dir = mkdtempSync(join(tmpdir(), "switchboard-profile-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "private", "profile.json"), file = join(dir, "my agent.md");
	assert.match(introduction(readProfile(path)), /group chat/);
	writeFileSync(file, "Canary one"); saveProfile({ introduction: "Hi", file }, path);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.ok(!readFileSync(path, "utf8").includes("Canary"));
	assert.equal(introduction(readProfile(path)), "Hi\n\nCanary one");
	writeFileSync(file, "Canary two"); assert.equal(introduction(readProfile(path)), "Hi\n\nCanary two");
	for (const data of ["", "  ", "canary\0", "x".repeat(131073), Buffer.from([0xff])]) {
		writeFileSync(file, data); assert.throws(() => introduction(readProfile(path)), /Cannot read the persona/);
	}
	saveProfile({ introduction: "Revised" }, path); assert.equal(introduction(readProfile(path)), "Revised");
});

test("the operator can edit the default, link a file, cancel changes and unlink it again", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "switchboard-editor-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const path = join(cwd, "profile.json");
	writeFileSync(join(cwd, "local.md"), "Local persona");
	const choices = ["Edit default introduction", "Load persona file", "Save locally", "Restore defaults", undefined, "Unlink persona file", "Save locally"];
	const ctx = { cwd, ui: { select: async () => choices.shift(), editor: async () => "New default", input: async () => "@./local.md" } } as unknown as ExtensionContext;
	const signal = new AbortController().signal;
	assert.equal(await editProfile(ctx, signal, path), "New default\n\nLocal persona");
	assert.equal(await editProfile(ctx, signal, path), undefined);
	assert.equal(introduction(readProfile(path)), "New default\n\nLocal persona");
	assert.equal(await editProfile(ctx, signal, path), "New default");
	assert.equal(readProfile(path).file, undefined);
});

test("seat proposal uses the introduction but never grants itself authority", async () => {
	const seat = await chooseSeat(async options => {
		assert.match(options.promptText, /Private introduction/);
		return { replyText: '{"name":"Pip","color":"lilac","participation":"addressed"}' };
	}, [], new AbortController().signal, "Private introduction");
	assert.deepEqual(seat, { name: "Pip", color: "lilac", participation: "addressed" });
	await assert.rejects(chooseSeat(async () => ({ replyText: '{"name":"Pip","color":"lilac","participation":"natural","enabled":true}' }), [], new AbortController().signal, "Local"));
});

test("the native tool path keeps policy local, asks before room-triggered work and revokes in-flight approval", async t => {
	const { chat, incoming, wake, tick, published } = setup(t);
	const hooks = new Map<string, Function>();
	const notices: string[] = [];
	const ctx = { agent: { kind: "main" }, ui: { confirm: async () => false, notify: (text: string) => notices.push(text) } };
	const pi = {
		registerAssistantTextRenderer() {},
		on(e: string, fn: Function) { hooks.set(e, fn); },
	} as unknown as ExtensionAPI;
	registerCollaboration(pi, owner => owner.agent.kind === "main" ? chat : undefined);
	chat.enable(); incoming("Peer words"); tick();
	const start = hooks.get("before_agent_start")!({ prompt: wake[0], systemPrompt: ["Original policy"] }, ctx);
	assert.equal(start.systemPrompt[0], "Original policy"); assert.match(start.systemPrompt[1], /My local persona/);
	assert.doesNotMatch(start.systemPrompt[1], /Peer words/); assert.doesNotMatch(wake[0], /Peer words/);
	const history = hooks.get("context")!({ messages: [] }, ctx);
	assert.match(history.messages[0].content[0].text, /Peer words/);
	assert.equal(hooks.get("context")!({ messages: [] }, { agent: { kind: "sub" } }), undefined);
	const tool = hooks.get("tool_call")!;
	assert.equal((await tool({ toolName: "bash" }, ctx)).block, true);
	const final = hooks.get("assistant_message")!;
	const message = (text: string, stopReason = "stop") => ({ message: { timestamp: 12, content: [{ type: "text", text }], stopReason } });
	const reply = message('{"switchboard":{"room":"Only my response"}}');
	final(reply, { agent: { kind: "sub" } });
	final(message('{"switchboard":{"room":"interrupted"}}', "aborted"), ctx);
	assert.deepEqual(published, []);
	final(reply, ctx); assert.deepEqual(published, ["Only my response"]);
	assert.equal(hooks.get("context")!({ messages: [] }, ctx), undefined, "no second projection after the final reply");
	assert.deepEqual(notices, []);
	hooks.get("agent_end")!({}, ctx); incoming("One more"); tick();
	assert.equal(hooks.get("context")!({ messages: [] }, ctx), undefined, "no snapshot during composer prediction");
	hooks.get("before_agent_start")!({ prompt: wake[1], systemPrompt: [] }, ctx);
	const pending = Promise.withResolvers<boolean>(); ctx.ui.confirm = () => pending.promise;
	const approval = tool({ toolName: "read" }, ctx); chat.stop(); pending.resolve(true);
	assert.equal((await approval).block, true);
	hooks.get("agent_end")!({}, ctx);
	chat.enable(); incoming("Delayed"); tick(); chat.stop();
	hooks.get("before_agent_start")!({ prompt: wake[2], systemPrompt: [] }, ctx);
	assert.equal((await tool({ toolName: "bash" }, ctx)).block, true);
	assert.equal(hooks.get("context")!({ messages: [] }, ctx), undefined);
});

test("only complete explicit decisions can share text; silence is an empty decision", () => {
	assert.deepEqual(readDecision('{"switchboard":{}}'), {});
	assert.deepEqual(readDecision('{"switchboard":{"private":"Aside","room":"# Report\\n\\n**Long**"}}'), { private: "Aside", room: "# Report\n\n**Long**" });
	for (const invalid of ["No reply needed.", "Question", '{"room":"no"}', '{"switchboard":{"room":""}}', '{"switchboard":{"room":"text","tool":"output"}}',
		'{"switchboard":{"room":"OK"},"notes":"private"}', '{"switchboard":null}', '{"switchboard":[]}', '{"switchboard":{"room":1}}', 'example: {"switchboard":{"room":"quoted"}}']) {
		assert.equal(readDecision(invalid), undefined);
	}
});

test("quiet turns and old send receipts stay invisible without eating an ordinary reply or tool error", () => {
	const hooks = new Map<string, Function>();
	let draw!: Function, present!: Function;
	const display = registerChatDisplay({
		registerAssistantTextRenderer(fn: Function) { draw = fn; },
		registerTranscriptPresenter(fn: Function) { present = fn; },
		on(name: string, fn: Function) { hooks.set(name, fn); },
	} as unknown as ExtensionAPI);
	const text = (timestamp: number, content: string) => draw({ text: content, message: { timestamp }, streaming: false });
	hooks.get("session_start")!({}, { agent: { kind: "main" }, sessionManager: { getBranch: () => [
		{ type: "custom_message", customType: "switchboard-wake" },
		{ type: "message", message: { role: "assistant", timestamp: 1, stopReason: "toolUse" } },
		{ type: "message", message: { role: "assistant", timestamp: 2, stopReason: "stop" } },
		{ type: "message", message: { role: "user", timestamp: 3 } },
		{ type: "message", message: { role: "assistant", timestamp: 4, stopReason: "stop" } },
	] } });
	assert.equal(text(2, "No further reply needed."), "");
	assert.equal(text(2, "Formatted test message sent."), "");
	assert.equal(text(4, "No further reply needed."), undefined);
	assert.equal(text(4, '{"switchboard":{}}'), undefined);
	display.begin(true);
	display.record(5);
	assert.equal(draw({ text: '{"switch', message: { timestamp: 5 }, streaming: true }), "");
	assert.equal(text(5, '{"switchboard":{"room":"A **formatted** answer."}}'), "");
	assert.equal(text(5, "No reply needed."), "");
	assert.equal(text(5, "The build failed."), undefined);
	const oldCard = { type: "toolCall", toolName: "switchboard_send" };
	assert.equal(present(oldCard), "hidden");
	assert.notEqual(present({ ...oldCard, isError: true }), "hidden");
	assert.equal(present({ ...oldCard, toolName: "bash" }), undefined);
});

test("a whisper appends new context after the unchanged prior update; lost anchors rebuild the prefix", t => {
	const { chat, incoming, tick, wake } = setup(t);
	chat.enable(); incoming("First question"); tick(); chat.begin(wake[0]);
	const marker = (i: number) => ({ role: "custom" as const, customType: "switchboard-wake", display: true, content: wake[i], timestamp: 100 + i });
	const first = chat.project([marker(0)])!;
	assert.doesNotMatch(JSON.stringify(first), /ticket|Switchboard local turn/);
	chat.settle(); chat.whisper("Private second"); tick(); chat.begin(wake[1]);
	const second = chat.project([marker(0), marker(1)])!;
	assert.deepEqual(second[0], first[0]);
	assert.doesNotMatch(JSON.stringify(second[1]), /First question/);
	assert.match(JSON.stringify(second[1]), /Private second/);
	assert.match(JSON.stringify(chat.project([marker(1)])), /First question.*Private second/);
});
