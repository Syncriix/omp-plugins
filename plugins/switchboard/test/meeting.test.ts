import assert from "node:assert/strict";
import { test } from "node:test";
import { parseInvite, relayOrigin, type Socket } from "../src/channel.ts";
import { Meeting } from "../src/meeting.ts";
import type { View } from "../src/types.ts";
import { config, loopback } from "./loopback.ts";

const hostNames = { human: "River", agent: "Comet" };
const guestNames = { human: "Winter", agent: "Forest" };
const topic = "Sensitive meeting topic";

function setup() {
	const wire = loopback();
	const notices: string[] = [];
	const views: View[] = [];
	const ui = { broken: false };
	const events = {
		update(view: View) {
			if (ui.broken) throw new Error("UI gone");
			views.push(view);
		},
		notice(text: string) {
			if (ui.broken) throw new Error("UI gone");
			notices.push(text);
		},
	};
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
	/** The host's own socket for one guest. */
	const hostSocket = (id: string) => wire.hosts.get(`${config.relay}/v1/${id}`)!;
	return { host, guest, link, join, issue, notices, views, ui, hostSocket, ...wire };
}

function trio() {
	const room = setup();
	const { host, guest, join, issue, flush } = room;
	const other = join(issue(), { human: "Raven", agent: "Rain" });
	host.decide(guest.self.id, true);
	host.decide(other.self.id, true);
	host.start();
	flush();
	return { ...room, other };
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
	assert.equal(host.view.phase, "live");
	assert.equal(host.connections[0].state, "lost");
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
	assert.equal(host.view.phase, "live");
	assert.deepEqual(host.view.offline, [guest.self.id]);
	host.reconnect();
	flush();
	assert.deepEqual(host.view.offline, [guest.self.id]);
	guest.reconnect();
	flush();
	assert.equal(guest.view.phase, "live");
	assert.deepEqual(host.view.offline, []);
});

type Cut = {
	host: Meeting;
	guest: Meeting;
	guests: Socket[];
	hostSocket(id: string): Socket;
	send(peer: Socket, data: string): void;
};
const failures: Record<string, { state: string; cut(room: Cut): void }> = {
	"a closed guest socket": { state: "waiting", cut: ({ guests }) => guests[0].close() },
	"a closed host socket": { state: "lost", cut: ({ guest, hostSocket }) => hostSocket(guest.self.id).close() },
	"an invalid guest frame": { state: "lost", cut: ({ guest, hostSocket, send }) => send(hostSocket(guest.self.id), "plaintext") },
	"a failed host send": {
		state: "lost",
		cut({ host, guest, hostSocket }) {
			hostSocket(guest.self.id).send = () => { throw new Error("socket gone"); };
			host.setTyping("human", false);
		},
	},
};
for (const [name, { state, cut }] of Object.entries(failures)) {
	test(`${name} takes only that guest offline until it rejoins`, () => {
		const room = trio();
		const { host, guest, other, views, flush } = room;
		const { members } = host.view;
		const status = () => {
			const { online, state } = host.connections.find(c => c.id === guest.self.id)!;
			return { online, state };
		};
		guest.setTyping("human", true);
		flush();
		assert.deepEqual(other.view.typing, [guestNames.human]);
		views.length = 0;
		cut(room);
		flush();
		assert.equal(guest.view.phase, "offline");
		assert.deepEqual(guest.view.offline, [guest.self.id]);
		assert.deepEqual(status(), { online: false, state });
		for (const { view } of [host, other]) {
			assert.deepEqual(view.offline, [guest.self.id]);
			assert.deepEqual(view.typing, []);
		}
		host.say("human", "still here");
		other.say("agent", "me too");
		flush();
		assert.equal(host.view.messages.length, 2);
		assert.deepEqual(other.view.messages, host.view.messages);
		assert.deepEqual(guest.view.messages, []);
		host.reconnect();
		flush();
		assert.deepEqual(status(), { online: false, state: "waiting" });
		assert.deepEqual(other.view.offline, [guest.self.id]);
		guest.reconnect();
		flush();
		guest.say("human", "back");
		flush();
		assert.deepEqual(status(), { online: true, state: "connected" });
		assert.equal(host.view.messages.length, 3);
		for (const { view } of [host, guest, other]) {
			assert.equal(view.phase, "live");
			assert.deepEqual(view.offline, []);
			assert.deepEqual(view.messages, host.view.messages);
		}
		// Consent depends on phase and audience: neither may flicker for the others.
		for (const view of views.filter(v => v.self !== guest.self.id)) {
			assert.equal(view.phase, "live");
			assert.deepEqual(view.members, members);
		}
	});
}

test("several links failing during one broadcast neither stop the host nor lose the message", () => {
	const { host, guest, other, hostSocket, flush } = trio();
	for (const { self } of [guest, other]) hostSocket(self.id).send = () => { throw new Error("socket gone"); };
	host.say("human", "into the void");
	flush();
	assert.equal(host.view.phase, "live");
	assert.deepEqual(host.view.offline, [guest.self.id, other.self.id]);
	host.reconnect();
	flush();
	guest.reconnect();
	flush();
	assert.equal(guest.view.phase, "live");
	assert.deepEqual(guest.view.offline, [other.self.id]);
	other.reconnect();
	flush();
	for (const { view } of [host, guest, other]) {
		assert.deepEqual(view.offline, []);
		assert.deepEqual(view.messages.map(m => m.text), ["into the void"]);
	}
});

test("a guest that drops in the lobby is marked for everyone, including later admissions", () => {
	const { host, guest, guests, join, issue, flush } = setup();
	host.decide(guest.self.id, true);
	flush();
	guests[0].close();
	flush();
	assert.equal(host.view.phase, "lobby");
	assert.deepEqual(host.view.offline, [guest.self.id]);
	const other = join(issue(), { human: "Raven", agent: "Rain" });
	host.decide(other.self.id, true);
	flush();
	assert.deepEqual(other.view.offline, [guest.self.id]);
	assert.throws(() => host.start());
	guest.reconnect();
	flush();
	assert.deepEqual(other.view.offline, []);
	host.start();
	flush();
	for (const { view } of [host, guest, other]) assert.equal(view.phase, "live");
});

test("a guest learns that its message was lost in flight; nothing is resent for it", () => {
	const { host, guest, guests, notices, drop, flush } = trio();
	const lost = () => notices.filter(n => n.startsWith("Not delivered"));
	guest.say("agent", "lost in flight");
	drop();
	guests[0].close();
	flush();
	assert.ok(notices.some(n => n.includes("unconfirmed")));
	assert.deepEqual(lost(), []);
	host.say("human", "meanwhile");
	guest.reconnect();
	flush();
	assert.equal(lost().length, 1);
	assert.match(lost()[0], /lost in flight$/);
	assert.deepEqual(host.view.messages.map(m => m.text), ["meanwhile"]);
	guest.say("human", "ending soon");
	host.close();
	flush();
	assert.equal(guest.view.phase, "ended");
	assert.match(lost()[1], /ending soon$/);
});

test("a message whose echo was lost is recovered once and not reported as lost", () => {
	const { host, guest, hostSocket, notices, flush } = trio();
	guest.say("human", "committed");
	hostSocket(guest.self.id).close();
	flush();
	assert.equal(host.view.messages.length, 1);
	assert.deepEqual(guest.view.messages, []);
	host.reconnect();
	flush();
	guest.reconnect();
	flush();
	assert.deepEqual(guest.view.messages, host.view.messages);
	assert.ok(!notices.some(n => n.startsWith("Not delivered")));
});

test("local UI errors neither escape the typing timer nor drop a peer; closing clears the timer", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { host, guest, ui, views, flush } = trio();
	guest.setTyping("human", true);
	flush();
	ui.broken = true;
	t.mock.timers.tick(8000);
	assert.deepEqual(host.view.typing, []);
	guest.say("human", "still connected");
	flush();
	assert.deepEqual(host.view.offline, []);
	assert.equal(guest.view.phase, "live");
	assert.deepEqual(guest.view.messages, host.view.messages);
	assert.equal(host.view.messages.length, 1);
	ui.broken = false;
	host.setTyping("human", true);
	flush();
	host.close();
	flush();
	views.length = 0;
	t.mock.timers.tick(8000);
	assert.deepEqual(views, []);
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
