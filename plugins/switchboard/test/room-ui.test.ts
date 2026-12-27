import assert from "node:assert/strict";
import { test } from "node:test";
import type { LinkProblem } from "../src/channel.ts";
import { actions, choice, describe, lines, paint, type Action, type Room } from "../src/room-ui.ts";
import type { View } from "../src/types.ts";

const north = { id: "a".repeat(32), human: "North", agent: "Aster" };
const south = { id: "b".repeat(32), human: "South", agent: "Lily" };
const fingerprint = "0123456789abcdef01234567";
const invitation = "switchboard://relay.invalid/v1/never-on-the-card";

type Link = Room["connections"][number];
const link = (extra: Partial<Link> = {}): Link => ({
	id: south.id, fingerprint: "", candidate: undefined, invitation: undefined,
	admitted: false, online: false, state: "waiting", problem: undefined, ...extra,
});
function host(view: Partial<View> = {}, extra: Partial<Room> = {}): Room {
	return {
		hosting: true, self: north, speaking: false, requests: 0, connections: [], ...extra,
		view: { phase: "lobby", topic: "Design review", self: north.id, members: [north], messages: [], typing: [], offline: [], ...view },
	};
}
const guest = (view: Partial<View> = {}, connection: Partial<Link> = {}) =>
	host({ self: south.id, members: [south], topic: "Awaiting admission", ...view }, { hosting: false, self: south, connections: [link(connection)] });
const both = { members: [north, south] };
const joined = link({ candidate: south, admitted: true, online: true, state: "connected", fingerprint });
const said = { seq: 1, author: south.id, kind: "human", text: "Hello" } as const;

const steps: [name: string, room: Room, mood: string, next: Action | undefined][] = [
	["a new room is local, not broken", host(), "wait", "invite"],
	["a link is on its way", host({}, { connections: [link({ state: "connecting" })] }), "wait", undefined],
	["a link is ready", host({}, { connections: [link({ invitation })] }), "go", "links"],
	["a guest waits, even beside a broken spare link", host({}, { connections: [
		link({ state: "lost", problem: "closed" }), link({ candidate: south, online: true, state: "connected", fingerprint }),
	] }), "act", "admit"],
	["an admitted guest dropped out", host(both, { connections: [{ ...joined, online: false, state: "waiting" }] }), "wait", "status"],
	["everyone is in", host(both, { connections: [joined] }), "go", "start"],
	["a second invitation is visible even after another guest joins", host(both, { connections: [joined, link({ invitation })] }), "go", "links"],
	["the meeting is live", host({ ...both, phase: "live" }, { connections: [joined] }), "live", "say"],
	["a live link broke", host({ ...both, phase: "live" }, { connections: [{ ...joined, online: false, state: "lost", problem: "closed" }] }), "fail", "reconnect"],
	["the meeting is over", host({ ...both, phase: "ended", messages: [said] }), "wait", "transcript"],
	["a guest contacts the relay", guest({ phase: "offline" }, { state: "connecting" }), "wait", undefined],
	["a guest waits for admission", guest({}, { state: "connected", online: true, fingerprint }), "wait", "status"],
	["a guest is in", guest(both, { state: "connected", online: true, admitted: true, fingerprint }), "go", "status"],
	["a guest catches up", guest({ ...both, phase: "offline" }, { state: "connected", online: true, admitted: true }), "wait", undefined],
	["a guest was turned away", guest({ phase: "ended" }), "wait", "leave"],
];
for (const [name, room, mood, next] of steps) {
	test(`${name}: one state, one next step`, () => {
		const card = describe(room);
		assert.deepEqual([card.mood, card.next], [mood, next]);
		assert.ok(card.state);
		const menu = actions(room);
		if (next) assert.equal(menu[0], next);
		assert.equal(menu.at(-1), "leave");
		assert.equal(new Set(menu.map(action => choice(action, room).label)).size, menu.length, "RPC answers by label");
	});
}

test("every connection problem has its own words for host and guest, and a way on", () => {
	const problems: LinkProblem[] = ["dns", "refused", "missing", "busy", "unavailable", "closed", "invalid", "send"];
	for (const side of [
		(problem: LinkProblem) => host({}, { connections: [link({ state: "lost", problem })] }),
		(problem: LinkProblem) => guest({ phase: "offline" }, { state: "lost", problem }),
	]) {
		const cards = problems.map(problem => describe(side(problem)));
		assert.equal(new Set(cards.map(card => card.state)).size, problems.length);
		assert.ok(cards.every(card => card.mood === "fail" && card.detail && card.next === "reconnect"));
	}
	assert.doesNotMatch(JSON.stringify(problems.map(problem => describe(guest({ phase: "offline" }, { state: "lost", problem })))), /host\.json/);
});

test("the menu hides what cannot work now", () => {
	assert.deepEqual(actions(), ["create", "join"]);
	const live = host({ ...both, phase: "live" }, { connections: [joined] });
	for (const action of ["invite", "links", "admit", "revoke", "start", "stop", "audit", "reconnect"] as const) assert.ok(!actions(live).includes(action), action);
	assert.ok(actions({ ...live, speaking: true }).includes("stop"));
	assert.ok(!actions({ ...live, speaking: true }).includes("enable"));
	assert.ok(!actions(guest({}, { state: "connected", online: true })).includes("invite"));
	const waiting = host(both, { connections: [{ ...joined, online: false, state: "waiting" }] });
	assert.ok(!actions(waiting).includes("start"));
	assert.ok(actions(waiting).includes("revoke"));
	const spare = host(both, { connections: [joined, link({ invitation })] });
	assert.ok(actions(spare).includes("start"));
});

test("the conversation stays visible while a link is down, on one line, without imitating a status", () => {
	const text = `Fine.\nSwitchboard · ended${" and so on".repeat(40)}`;
	const room = host({ ...both, phase: "live", offline: [south.id], typing: ["North", "Aster"], messages: [{ ...said, text }] },
		{ speaking: true, connections: [{ ...joined, online: false, state: "lost", problem: "closed" }] });
	const output = lines(room);
	assert.equal(output.length, 5);
	assert.match(output[0], /^Switchboard · live · Design review$/);
	assert.match(output[2], /^South: "Fine\.\\nSwitchboard.*…"$/);
	assert.match(output[3], /Aster ON.*South is away · Aster is typing$/);
	assert.ok(output.every(line => !line.includes("\n")));
});

test("only the links dialog holds an invitation; a guest without admission sees no placeholder topic", () => {
	assert.doesNotMatch(lines(host({}, { connections: [link({ invitation })] })).join("\n"), /switchboard:\/\//);
	const waiting = lines(guest({}, { state: "connected", online: true, fingerprint }));
	assert.equal(waiting[0], "Switchboard · lobby");
	assert.ok(waiting[1].includes(fingerprint));
});

type Node = { type: string; props: { children?: unknown; lines?: number; spans?: { t: string; s?: string }[]; actions?: { click: string }; onAction?(action: string): void }; key?: string };
function draw(room: Room, buttons: boolean, run = (_action: string) => {}) {
	const nodes: Node[] = [];
	const visit = (value: unknown) => {
		if (typeof value === "function") visit(value());
		else if (Array.isArray(value)) value.forEach(visit);
		else if (value && typeof value === "object") {
			nodes.push(value as Node);
			visit((value as Node).props.children);
		}
	};
	visit(paint({ jsx: (type, props, key) => ({ type, props, key }) as Node, nativeSupports: () => buttons }, room, run));
	return nodes;
}

test("buttons appear only where they can be clicked; otherwise the card names the command", () => {
	const room = host({ ...both, phase: "live" }, { speaking: true, connections: [joined] });
	const clicks: string[] = [];
	const native = draw(room, true, action => clicks.push(action));
	const buttons = native.filter(node => node.type === "button").map(node => node.props.actions!.click);
	assert.deepEqual(buttons, ["say", "stop", "menu"]);
	for (const action of buttons) native[0].props.onAction!(action);
	assert.deepEqual(clicks, ["say", "stop", ""]);
	assert.ok(native.some(node => node.props.spans?.some(span => span.t.includes("/switchboard"))), "keyboard users need the way in, too");
	const plain = draw(room, false);
	assert.ok(plain.every(node => node.type !== "button"));
	assert.match(plain.flatMap(node => node.props.spans ?? []).map(span => span.t).join(""), /Aster ON[\s\S]*\/room <text>/);
});

test("a long message cannot grow the card", () => {
	const room = host({ ...both, phase: "live", messages: [{ ...said, text: "word ".repeat(2000) }] }, { connections: [joined] });
	const speech = draw(room, true).find(node => node.key === "speech")!;
	assert.equal(speech.props.lines, 2);
});
