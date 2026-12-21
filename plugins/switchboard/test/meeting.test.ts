import assert from "node:assert/strict";
import { test } from "node:test";
import { parseInvite, relayOrigin } from "../src/channel.ts";
import { Meeting } from "../src/meeting.ts";
import { config, loopback } from "./loopback.ts";

const hostNames = { human: "River", agent: "Comet" };
const guestNames = { human: "Winter", agent: "Forest" };
const topic = "Sensitive meeting topic";

function setup() {
	const wire = loopback();
	const notices: string[] = [];
	const events = { update() {}, notice(text: string) { notices.push(text); } };
	const host = new Meeting(hostNames, { ...config, topic }, events, wire.dial);
	function issue() {
		host.invite();
		wire.flush();
		const invitation = host.connections.at(-1)?.invitation;
		assert.ok(invitation);
		return invitation;
	}
	function join(invite: string, names = guestNames) {
		const guest = new Meeting(names, { invite }, events, wire.dial);
		wire.flush();
		return guest;
	}
	const link = issue();
	const guest = join(link);
	return { host, guest, link, join, issue, notices, ...wire };
}

test("one invitation per member; only the admitted, locked roster receives speech", () => {
	const { host, guest, join, issue, link, frames, routes, notices, flush } = setup();
	assert.equal(host.connections[0].invitation, undefined);
	assert.equal(host.connections[0].fingerprint, guest.connections[0].fingerprint);
	assert.ok(host.connections[0].fingerprint);
	assert.throws(() => guest.say("human", "too early"));
	assert.throws(() => guest.invite());
	assert.throws(() => host.start());
	assert.notEqual(guest.view.topic, topic);
	host.decide(guest.self.id, true);
	const link2 = issue();
	assert.notEqual(link2, link);
	const other = join(link2, { human: "Raven", agent: "Rain" });
	host.decide(other.self.id, true);
	const excluded = join(issue(), { human: "Early", agent: "Late" });
	const unused = issue();
	host.start();
	flush();
	assert.equal(excluded.view.phase, "ended");
	assert.equal(join(unused).view.phase, "offline");
	assert.throws(() => host.invite());
	assert.throws(() => host.decide(guest.self.id, false));
	assert.deepEqual(host.view.members, guest.view.members);
	assert.deepEqual(host.view.members, other.view.members);
	assert.equal(guest.view.topic, topic);
	guest.setTyping("agent", true);
	flush();
	assert.deepEqual(other.view.typing, [guestNames.agent]);
	assert.deepEqual(host.view.messages, []);
	guest.say("agent", "Confidential response\nSecond paragraph");
	other.say("human", "Counterpoint");
	host.say("human", "Opening words");
	flush();
	assert.deepEqual(host.view.typing, []);
	assert.deepEqual(other.view.messages, host.view.messages);
	assert.deepEqual(guest.view.messages, host.view.messages);
	assert.deepEqual(guest.view.messages.map(m => m.seq), [1, 2, 3]);
	assert.equal(host.view.messages.find(m => m.kind === "agent")?.author, guest.self.id);
	assert.deepEqual(excluded.view.messages, []);
	assert.ok(frames.every(frame => frame.startsWith("E.") && frame.length <= 131072));
	const observed = JSON.stringify([routes, frames, notices]);
	for (const secret of [parseInvite(link).key, config.token, "Confidential response", "Opening words", topic, guestNames.human, hostNames.agent]) {
		assert.ok(!observed.includes(secret));
	}
	host.close();
	flush();
	assert.equal(guest.view.phase, "ended");
	assert.throws(() => other.reconnect());
	assert.throws(() => host.say("human", "late"));
});

test("typing expires without creating speech and resets on a fresh signal", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { host, guest, flush } = setup();
	host.decide(guest.self.id, true);
	host.start();
	flush();
	for (let i = 0; i < 2; i++) {
		guest.setTyping("human", true);
		flush();
		t.mock.timers.tick(5000);
		assert.deepEqual(host.view.typing, [guestNames.human]);
	}
	t.mock.timers.tick(3000);
	assert.deepEqual(host.view.typing, []);
	assert.deepEqual(guest.view.typing, []);
	assert.deepEqual(host.view.messages, []);
});

test("guest and host transport loss: rejoin with the same credentials and catch up exactly once", () => {
	const { host, guest, guests, hosts, flush } = setup();
	host.decide(guest.self.id, true);
	host.start();
	flush();
	const fingerprint = guest.connections[0].fingerprint;
	guest.say("human", "first");
	flush();
	guests[0].close();
	flush();
	assert.equal(guest.view.phase, "offline");
	assert.throws(() => guest.say("human", "lost"));
	host.say("human", "missed");
	host.say("human", "also missed");
	guest.reconnect();
	flush();
	assert.equal(guest.view.phase, "live");
	assert.deepEqual(guest.view.messages, host.view.messages);
	assert.equal(guest.connections[0].fingerprint, fingerprint);
	[...hosts.values()][0].close();
	flush();
	assert.equal(host.view.phase, "offline");
	assert.equal(guest.view.phase, "offline");
	host.reconnect();
	flush();
	guest.reconnect();
	flush();
	guest.say("human", "after recovery");
	flush();
	assert.deepEqual(guest.view.messages, host.view.messages);
	assert.equal(host.view.messages.length, 4);
});

test("a copied link cannot impersonate a disconnected member", () => {
	const { host, guest, link, join, guests, flush } = setup();
	host.decide(guest.self.id, true);
	host.start();
	flush();
	guests[0].close();
	flush();
	const duplicate = join(link);
	assert.equal(duplicate.view.phase, "offline");
	assert.notEqual(duplicate.view.topic, topic);
	host.reconnect();
	flush();
	guest.reconnect();
	flush();
	assert.equal(guest.view.phase, "live");
});

test("a revoked link and rejected guest never enter the lobby again", () => {
	const { host, guest, link, join, flush } = setup();
	host.decide(guest.self.id, false);
	flush();
	assert.equal(guest.view.phase, "ended");
	assert.equal(join(link).view.phase, "offline");
	assert.equal(host.view.members.length, 1);
});

for (const invalid of ["duplicate", "modified", "plaintext"]) {
	test(`${invalid} delivery fails closed, without adding a message`, () => {
		const { host, guest, send, guests, frames, flush } = setup();
		host.decide(guest.self.id, true);
		host.start();
		flush();
		host.say("human", "only once");
		flush();
		const frame = frames.at(-1)!;
		send(guests[0], invalid === "duplicate" ? frame : invalid === "modified" ? frame.slice(0, -2) + "!" : "plaintext");
		flush();
		assert.equal(guest.view.phase, "offline");
		assert.equal(guest.view.messages.length, 1);
	});
}

test("reject duplicate labels, terminal escapes, insecure URLs and malformed invites", () => {
	const { host, guest, issue, link, join } = setup();
	const duplicate = join(issue(), { human: hostNames.agent.toUpperCase(), agent: "New" });
	assert.throws(() => host.decide(duplicate.self.id, true));
	host.decide(guest.self.id, true);
	host.start();
	for (const value of ["", "\x1b[31m", "x\u202ey", "x".repeat(12001)]) assert.throws(() => host.say("human", value));
	for (const value of ["ws://host", "wss://name@host", "wss://host/path", "wss://host?key"]) assert.throws(() => relayOrigin(value));
	for (const value of [link.slice(0, -1), link + "#other", link.replace("switchboard:", "https:")]) assert.throws(() => parseInvite(value));
});
