import assert from "node:assert/strict";
import { test } from "node:test";
import type { Socket } from "../src/channel.ts";
import { InputError, Meeting } from "../src/meeting.ts";
import { config, loopback } from "./loopback.ts";

const host = { human: "Alex", agent: "Birch" };
const guest = { human: "Jo", agent: "Juniper" };
const settings = { ...config, topic: "Next steps" };

function reportError(socket: Socket, code: string, message = "unsafe detail: " + config.token) {
	// Bun puts ENOTFOUND on ErrorEvent.error. Raw messages can include the entire route.
	const error = Object.assign(new Error(message), { code });
	const event = Object.assign(new Event("error"), { error });
	socket.onerror?.call(socket as WebSocket, event);
}

test("roster labels must look distinct after ignoring invisible formatting", () => {
	const events = { update() {}, notice() {} };
	for (const agent of ["\u200b", "Al\u200bex", "ALEX\u2060", "Ａｌｅｘ"]) {
		assert.throws(() => new Meeting({ ...host, agent }, settings, events), InputError);
	}
	const labeled = new Meeting({ human: "Míra", agent: "北星" }, settings, events);
	assert.equal(labeled.self.human, "Míra");
	assert.equal(labeled.self.agent, "北星");
});

test("a failed lookup explains the missing invitation; retry reuses the same slot and clears the problem", () => {
	const wire = loopback();
	const notices: string[] = [];
	const room = new Meeting(host, settings, { update() {}, notice: text => notices.push(text) }, wire.dial);
	room.invite();
	const first = wire.hosts.get(wire.routes[0])!;
	reportError(first, "ENOTFOUND");
	wire.flush(); // Late ready and close from the failed socket must not undo the error.
	assert.equal(room.connections[0].problem, "dns");
	assert.equal(room.connections[0].state, "lost");
	assert.equal(room.connections[0].invitation, undefined);
	assert.equal(room.relayHost, "relay.invalid");
	assert.equal(notices.length, 1);
	assert.ok(!notices[0].includes(room.relayHost));
	assert.match(notices[0], /DNS/);
	assert.match(notices[0], /reconnect/);
	assert.ok(!notices[0].includes(config.token) && !notices[0].includes(room.connections[0].id));
	room.reconnect();
	assert.equal(room.connections[0].problem, undefined);
	assert.equal(room.connections[0].state, "connecting");
	wire.flush();
	assert.equal(wire.routes[0], wire.routes[1]);
	assert.equal(room.connections.length, 1);
	assert.ok(room.connections[0].invitation);
	reportError(first, "ENOTFOUND"); // Replaced sockets no longer own this invitation.
	assert.equal(room.connections[0].problem, undefined);
	room.close();
});

for (const [status, problem] of [[403, "refused"], [404, "missing"], [409, "busy"], [503, "unavailable"]] as const) {
	test(`the Bun upgrade response ${status} has safe, specific recovery guidance`, () => {
		const wire = loopback();
		const notices: string[] = [];
		const room = new Meeting(host, settings, { update() {}, notice: text => notices.push(text) }, wire.dial);
		room.invite();
		const socket = wire.hosts.get(wire.routes[0])!;
		reportError(socket, "", `WebSocket connection to '${wire.routes[0]}' failed: Expected 101 status code: ${status}`);
		wire.flush();
		assert.equal(room.connections[0].problem, problem);
		assert.equal(notices.length, 1);
		assert.ok(!notices[0].includes(room.connections[0].id));
		assert.ok(!notices[0].includes("WebSocket"));
		room.close();
	});
}

test("guest errors distinguish failed setup, interrupted conversations and rejected meeting data", () => {
	const wire = loopback();
	const notices: string[] = [];
	const events = { update() {}, notice: (text: string) => notices.push(text) };
	const room = new Meeting(host, settings, events, wire.dial);
	room.invite();
	wire.flush();
	const invite = room.connections[0].invitation!;
	const peer = new Meeting(guest, { invite }, events, wire.dial);
	reportError(wire.guests[0], "ECONNREFUSED");
	wire.flush();
	assert.equal(peer.connections[0].problem, "unavailable");
	assert.equal(peer.relayHost, "relay.invalid");
	assert.ok(!notices.some(message => message.includes(config.token) || message.includes(invite) || message.includes("DNS")));
	peer.reconnect();
	wire.flush();
	room.decide(peer.self.id, true);
	room.start();
	wire.flush();
	wire.guests.at(-1)!.close();
	wire.flush();
	assert.equal(peer.connections[0].problem, "closed");
	assert.equal(room.connections[0].state, "waiting");
	assert.equal(room.connections[0].problem, undefined);
	peer.reconnect();
	wire.flush();
	assert.equal(peer.connections[0].problem, undefined);
	wire.send(wire.guests.at(-1)!, "invalid");
	wire.flush();
	assert.equal(peer.connections[0].problem, "invalid");
	room.close();
	peer.close();
});

test("a send error stays on its own link; a synchronous reconnect failure never exposes the socket exception", () => {
	const wire = loopback();
	const notices: string[] = [];
	const events = { update() {}, notice: (text: string) => notices.push(text) };
	let broken = false;
	const room = new Meeting(host, settings, events, (url, offer) => {
		if (broken) throw new Error(config.token);
		return wire.dial(url, offer);
	});
	room.invite();
	wire.flush();
	const peer = new Meeting(guest, { invite: room.connections[0].invitation! }, events, wire.dial);
	wire.flush();
	room.decide(peer.self.id, true);
	room.start();
	wire.flush();
	wire.hosts.get(wire.routes[0])!.send = () => { throw new Error(config.token); };
	room.say("human", "A note");
	wire.flush();
	assert.equal(room.connections[0].problem, "send");
	broken = true;
	room.reconnect();
	assert.equal(room.connections[0].problem, "unavailable");
	assert.ok(!notices.some(message => message.includes(config.token)));
	room.close();
	peer.close();
});
