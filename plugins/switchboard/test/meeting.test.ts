import assert from "node:assert/strict";
import { test } from "node:test";
import { channel, parseInvite, relayOrigin, type Channel, type Dial, type Socket } from "../src/channel.ts";
import { InputError, Meeting } from "../src/meeting.ts";
import type { Names, View } from "../src/types.ts";
import { config, loopback } from "./loopback.ts";

const hostNames = { human: "River", agent: "Comet" };
const guestNames = { human: "Winter", agent: "Forest" };
const topic = "Sensitive meeting topic";

function setup(names: Names = hostNames) {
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
	const host = new Meeting(names, { ...config, topic }, events, wire.dial);
	function issue() {
		host.invite();
		wire.flush();
		const invitation = host.connections.at(-1)?.invitation;
		assert.ok(invitation);
		return invitation;
	}
	function join(invite: string, names: Names = guestNames) {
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

/** A peer that runs other code: the encryption is real, the payloads are free. */
function foreign(settings: Parameters<typeof channel>[0], dial: Dial, speak: (link: Channel) => void) {
	const host = "token" in settings;
	const link: Channel = channel(settings, {
		ready() {}, disconnected() {},
		connected() { if (!host) speak(link); },
		message() { if (host) speak(link); },
	}, dial);
	link.connect();
	return link;
}
/** A real host and a foreign guest that says hello with any names. */
function foreignGuest(names: Record<string, unknown>) {
	const room = setup();
	const { host, guests, issue, flush } = room;
	const hello = { names };
	const link = foreign({ invite: issue() }, room.dial, link => link.send({ type: "hello", names: hello.names, through: 0 }));
	flush();
	const status = () => host.connections.find(c => c.id === link.id)!;
	function rejoin(names: Record<string, unknown>) {
		guests.at(-1)!.close();
		flush();
		assert.equal(status().state, "waiting");
		hello.names = names;
		link.connect();
		flush();
		return status();
	}
	return { ...room, link, status, rejoin };
}
/** A real guest and a foreign host that answers each hello with any roster. */
function foreignHost(names: Names) {
	const wire = loopback();
	const other = { id: "ab".repeat(16), ...hostNames };
	const roster = { topic, live: true, through: 0, offline: [], members: [] as Record<string, unknown>[] };
	const link = foreign(config, wire.dial, link => link.send({ type: "roster", ...roster }));
	wire.flush();
	const guest = new Meeting(names, { invite: link.invitation! }, { update() {}, notice() {} }, wire.dial);
	function answer(own: Record<string, unknown>, theirs: Record<string, unknown> = {}) {
		roster.members = [{ ...other, ...theirs }, { id: guest.self.id, ...guestNames, ...own }];
		wire.flush();
		return guest.view;
	}
	function rejoin(own: Record<string, unknown>, theirs?: Record<string, unknown>) {
		wire.guests.at(-1)!.close();
		wire.flush();
		guest.reconnect();
		return answer(own, theirs);
	}
	return { guest, other, answer, rejoin };
}

test("colors reach the whole room and survive a reconnect; peers without them stay as they were", () => {
	const { host, guest, guests, join, issue, flush } = setup({ ...hostNames, humanColor: "mint", agentColor: "sky" });
	const names: Names = { human: "Raven", agent: "Rain", humanColor: "coral", agentColor: "coral" };
	const other = join(issue(), names);
	host.decide(guest.self.id, true);
	host.decide(other.self.id, true);
	host.start();
	flush();
	const members = [
		{ id: host.self.id, ...hostNames, humanColor: "mint", agentColor: "sky" },
		{ id: guest.self.id, ...guestNames },
		{ id: other.self.id, ...names },
	];
	for (const { view } of [host, guest, other]) assert.deepEqual(view.members, members);
	for (const socket of guests) socket.close();
	flush();
	for (const meeting of [guest, other]) meeting.reconnect();
	flush();
	for (const { view } of [host, guest, other]) {
		assert.equal(view.phase, "live");
		assert.deepEqual(view.offline, []);
		assert.deepEqual(view.members, members);
	}
});

test("an unknown color is left out, and its owner can still join", () => {
	for (const humanColor of ["red", "Mint", "", "toString", "__proto__", "\x1b[31m", 79, ["mint"], { mint: 1 }, true, null]) {
		const { host, link, status } = foreignGuest({ ...guestNames, human: "Raven", agent: "Rain", humanColor, agentColor: "gold" });
		const expected = { id: link.id, human: "Raven", agent: "Rain", agentColor: "gold" };
		assert.deepEqual(status().candidate, expected);
		host.decide(link.id, true);
		assert.deepEqual(host.view.members.at(-1), expected);

		const { answer, other } = foreignHost(guestNames);
		const view = answer({}, { humanColor, agentColor: "ice" });
		assert.equal(view.phase, "live");
		assert.deepEqual(view.members[0], { ...other, agentColor: "ice" });
	}
});

test("a guest cannot change, add or remove a color when it reconnects", () => {
	const plain = { human: "Raven", agent: "Rain" };
	const colored = { ...plain, humanColor: "coral", agentColor: "gold" };
	for (const [first, second] of [
		[colored, { ...colored, agentColor: "rose" }], [colored, { ...colored, humanColor: "red" }], [colored, plain],
		[plain, colored], [plain, { ...plain, human: "Forger" }],
	]) {
		const { host, link, rejoin } = foreignGuest(first);
		host.decide(link.id, true);
		assert.equal(rejoin(first).state, "connected");
		const { state, problem } = rejoin(second);
		assert.deepEqual({ state, problem }, { state: "lost", problem: "invalid" });
		assert.deepEqual(host.view.members.at(-1), { id: link.id, ...first });
	}
});

test("a guest accepts a host without colors, but no other color for its own seat or a locked roster", () => {
	const own = { humanColor: "coral", agentColor: "gold" } as const;
	const colored = { ...guestNames, ...own };
	const old = foreignHost(colored);
	assert.equal(old.answer({}).phase, "live");
	assert.deepEqual(old.guest.view.members, [old.other, { id: old.guest.self.id, ...guestNames }]);
	assert.deepEqual(old.guest.self, { id: old.guest.self.id, ...colored });
	assert.equal(old.rejoin({}).phase, "live");

	assert.equal(foreignHost(colored).answer({ ...own, agentColor: "rose" }).phase, "offline");
	assert.equal(foreignHost(guestNames).answer(own).phase, "offline");

	for (const theirs of [{ humanColor: "sky" }, {}]) {
		const { answer, rejoin, guest } = foreignHost(colored);
		assert.equal(answer(own, { humanColor: "mint" }).phase, "live");
		assert.equal(rejoin(own, { humanColor: "mint" }).phase, "live");
		assert.equal(rejoin(own, theirs).phase, "offline");
		assert.equal(guest.connections[0].problem, "invalid");
	}
});

test("names from two machines cannot look the same, with or without colors", () => {
	const attempt = (occupied: string, name: string, color: Pick<Names, "humanColor" | "agentColor"> = {}) => {
		const { host, join, issue } = setup({ human: "River", agent: occupied, ...color });
		const guest = join(issue(), { human: "Raven", agent: name, ...color });
		return () => host.decide(guest.self.id, true);
	};
	const colored = { humanColor: "mint", agentColor: "mint" } as const;
	for (const [occupied, name] of [
		["Comet", "comet"], ["Comet", "Ｃｏｍｅｔ"], ["Comet", "Com\u200bet"], ["Comet", "Com\u034fet"], ["Comet", "\u3164Comet"], ["Comet", "Comet\u2800"],
		["Comet", "Com\ufff9et"], ["Comet", "Comet\u{e0041}"], ["Cómet", "Co\u200b\u0301met"], ["North Star", "North\u2003Star"], ["North Star", "North \u2800 Star"],
	]) {
		for (const color of [{}, colored]) assert.throws(attempt(occupied, name, color), InputError, JSON.stringify([occupied, name]));
	}
	assert.throws(() => attempt("Comet", "\u2800"), /visible name/);
	// Registered seats must be clearly different. Names without a color keep the older rule.
	for (const [occupied, name] of [["Comet", "C0met"], ["Comet", "Сomet"], ["Comet", "Co-met"], ["Cómet", "Comet"]]) {
		assert.throws(attempt(occupied, name, colored), InputError);
		attempt(occupied, name)();
	}
	for (const color of [{}, colored]) attempt("🦊", "🐻", color)();
});

test("speech keeps its indentation and outer space; tabs become spaces and count", () => {
	const { host, guest, other, guests, flush } = trio();
	host.say("human", "\n  if ready:\n\tgo\t\n\n");
	guest.say("agent", "    nested\n  ");
	flush();
	guests[0].close();
	flush();
	other.say("human", "\t- item");
	flush();
	guest.reconnect();
	flush();
	for (const { view } of [host, guest, other]) {
		assert.deepEqual(view.messages.map(m => m.text), ["\n  if ready:\n    go    \n\n", "    nested\n  ", "    - item"]);
	}
	const limit = "x".repeat(11_996);
	for (const meeting of [host, guest]) {
		for (const value of [" ", "\n\t \n", `${limit}x\t`, `${limit}     `, "a\rb"]) assert.throws(() => meeting.say("human", value), InputError);
		meeting.say("human", `${limit}\t`);
		flush();
		assert.equal(other.view.messages.at(-1)?.text, `${limit}    `);
	}
	assert.throws(() => new Meeting({ human: "Ri\tver", agent: "Comet" }, { ...config, topic }, { update() {}, notice() {} }), InputError);
	const { self, view } = new Meeting({ human: " River ", agent: "Comet " }, { ...config, topic: ` ${topic} ` }, { update() {}, notice() {} });
	assert.deepEqual([self.human, self.agent, view.topic], [hostNames.human, hostNames.agent, topic]);
});

test("the host applies the same speech rules to a guest that runs other code", () => {
	const { host, guest, link, status, flush } = foreignGuest({ human: "Raven", agent: "Rain" });
	host.decide(guest.self.id, true);
	host.decide(link.id, true);
	host.start();
	flush();
	link.send({ type: "say", kind: "human", text: "\tindented " });
	flush();
	link.send({ type: "say", kind: "human", text: `x${"\t".repeat(3000)}` });
	flush();
	assert.equal(status().problem, "invalid");
	for (const { view } of [host, guest]) assert.deepEqual(view.messages.map(m => m.text), ["    indented "]);
});
