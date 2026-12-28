import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import worker, { Pair } from "../src/index.ts";

const route = "ab".repeat(16);
const endpoint = `https://relay.invalid/v1/${route}`;
const secret = "cd".repeat(32);
const hostOffer = `switchboard-v1, host.${secret}`;
const guestOffer = "switchboard-v1,guest";

class Socket {
	readyState: number = WebSocket.OPEN;
	sent: string[] = [];
	attachment: unknown = null;
	broken = false;

	send(text: string) {
		if (this.broken || this.readyState !== WebSocket.OPEN) throw new Error("not writable");
		this.sent.push(text);
	}
	close() { this.readyState = WebSocket.CLOSING; }
	serializeAttachment(value: unknown) { this.attachment = value; }
	deserializeAttachment() { return this.attachment; }
}

// Node has neither WebSocketPair nor upgrade Responses. Only replace these in this test file.
const originalResponse = globalThis.Response;
before(() => {
	Object.assign(globalThis, {
		WebSocketPair: class {
			1 = new Socket();
			0 = { server: this[1] };
		},
		Response: class {
			constructor(_body: null, init: ResponseInit) {
				Object.assign(this, init, { headers: new Headers(init.headers) });
			}
		},
	});
});
after(() => {
	globalThis.Response = originalResponse;
	Reflect.deleteProperty(globalThis, "WebSocketPair");
});

function relay(token = secret) {
	const forwarded: Request[] = [];
	const routes = new Map<string, Map<Socket, string>>();
	// Recreate the object for every event; retain even CLOSING sockets as the runtime may do.
	function wake(name = route) {
		const sockets = routes.get(name) ?? new Map<Socket, string>();
		routes.set(name, sockets);
		return new Pair({
			acceptWebSocket(ws: Socket, [tag]: string[]) { sockets.set(ws, tag); },
			getWebSockets(tag: string) { return [...sockets.keys()].filter(ws => sockets.get(ws) === tag); },
		} as unknown as ConstructorParameters<typeof Pair>[0]);
	}
	const env = {
		HOST_TOKEN: token,
		PAIRS: {
			getByName(name: string) {
				return {
					fetch(url: string, init: RequestInit) {
						const request = new Request(url, init);
						forwarded.push(request);
						return wake(name).fetch(request);
					},
				};
			},
		},
	};
	async function dial(offer: string, url = endpoint, method = "GET", upgrade = "WebSocket") {
		return worker.fetch(new Request(url, {
			method,
			headers: { Upgrade: upgrade, "Sec-WebSocket-Protocol": offer, Cookie: "private" },
		}), env as unknown as Parameters<typeof worker.fetch>[1]);
	}
	async function open(offer: string) {
		const response = await dial(offer);
		assert.equal(response.status, 101);
		assert.deepEqual([...response.headers], [["sec-websocket-protocol", "switchboard-v1"]]);
		return (response as Response & { webSocket: { server: Socket & WebSocket } }).webSocket.server;
	}
	return { forwarded, wake, dial, open };
}

test("bad upgrades, paths, credentials and ambiguous offers never reach a pair", async () => {
	const { dial, forwarded } = relay();
	for (const url of [endpoint.slice(0, -1), endpoint + "0", endpoint + "?q", endpoint + "/",
		endpoint.replace(route, route.toUpperCase()), endpoint.replace("https", "http")]) {
		assert.equal((await dial(hostOffer, url)).status, 404);
	}
	assert.equal((await dial(hostOffer, endpoint, "POST")).status, 426);
	assert.equal((await dial(hostOffer, endpoint, "GET", "")).status, 426);
	for (const offer of ["", "guest", "host", "guest, switchboard-v1", "switchboard-v1", hostOffer + ",guest",
		hostOffer.slice(0, -1), hostOffer.replace(secret, "ef".repeat(32)), guestOffer + ",guest"]) {
		assert.equal((await dial(offer)).status, 403);
	}
	assert.equal(forwarded.length, 0);
	assert.equal((await relay("").dial(guestOffer)).status, 403);
	assert.equal((await relay("placeholder").dial("switchboard-v1,host.placeholder")).status, 403);
});

test("host first, one of each per route, no credential or other client headers forwarded", async () => {
	const { dial, open, wake, forwarded } = relay();
	assert.equal((await dial(guestOffer)).status, 404);
	const host = await open(hostOffer);
	assert.deepEqual(host.sent, ["ready"]);
	assert.equal((await dial(guestOffer, endpoint.replace(route, "0".repeat(32)))).status, 404);
	wake().webSocketMessage(host, "E.before");
	const guest = await open(guestOffer);
	assert.equal((await dial(guestOffer)).status, 409);
	for (const request of forwarded) {
		assert.match(request.url, /^https:\/\/pair\/(host|guest)$/);
		assert.deepEqual([...request.headers], [["sec-websocket-protocol", "switchboard-v1"], ["upgrade", "websocket"]]);
	}
	const frame = "E." + "x".repeat(131070);
	wake().webSocketMessage(host, frame);
	wake().webSocketMessage(guest, "E.opaque");
	assert.deepEqual(guest.sent, ["paired", frame]);
	assert.deepEqual(host.sent, ["ready", "paired", "E.opaque"]);
});

test("guest loss permits reconnect; late frames and closes cannot touch the new pair", async () => {
	const { open, wake } = relay();
	const host = await open(hostOffer);
	const first = await open(guestOffer);
	wake().webSocketClose(first);
	assert.deepEqual(host.sent, ["ready", "paired", "waiting"]);
	const second = await open(guestOffer);
	wake().webSocketMessage(first, "E.late");
	wake().webSocketError(first);
	wake().webSocketMessage(second, "E.now");
	assert.deepEqual(host.sent, ["ready", "paired", "waiting", "paired", "E.now"]);
	wake().webSocketError(host);
	assert.equal(second.readyState, WebSocket.CLOSING);
	const replacement = await open(hostOffer);
	const guest = await open(guestOffer);
	wake().webSocketClose(host);
	wake().webSocketClose(second);
	wake().webSocketMessage(replacement, "E.new");
	assert.deepEqual(replacement.sent, ["ready", "paired"]);
	assert.deepEqual(guest.sent, ["paired", "E.new"]);
});

test("only an authenticated host replaces a stale host socket, and its guest must pair again", async () => {
	const { dial, open, wake } = relay();
	const stale = await open(hostOffer);
	const orphan = await open(guestOffer);
	assert.equal((await dial(hostOffer.replace(secret, "ef".repeat(32)))).status, 403);
	assert.equal(stale.readyState, WebSocket.OPEN);
	const host = await open(hostOffer);
	assert.equal(stale.readyState, WebSocket.CLOSING);
	assert.equal(orphan.readyState, WebSocket.CLOSING);
	assert.deepEqual(stale.sent, ["ready", "paired"]);
	const guest = await open(guestOffer);
	for (const late of [stale, orphan]) {
		wake().webSocketMessage(late, "E.late");
		wake().webSocketClose(late);
	}
	wake().webSocketMessage(host, "E.now");
	assert.deepEqual(host.sent, ["ready", "paired"]);
	assert.deepEqual(guest.sent, ["paired", "E.now"]);
});

test("a failing pair object yields a bare 503, not an error that can carry the request", async () => {
	const env = {
		HOST_TOKEN: secret,
		PAIRS: { getByName: () => ({ fetch: async () => { throw new Error("object reset"); } }) },
	};
	const response = await worker.fetch(new Request(endpoint, {
		headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": hostOffer },
	}), env as unknown as Parameters<typeof worker.fetch>[1]);
	assert.equal(response.status, 503);
	assert.deepEqual([...response.headers], []);
});

test("control impersonation, binary, non-ASCII and oversize frames disconnect the sender", async () => {
	const { open, wake } = relay();
	const host = await open(hostOffer);
	for (const invalid of ["paired", "E.\u0080", new ArrayBuffer(4), "E." + "x".repeat(131071)]) {
		const guest = await open(guestOffer);
		const before = host.sent.length;
		wake().webSocketMessage(guest, invalid);
		assert.equal(guest.readyState, WebSocket.CLOSING);
		assert.deepEqual(host.sent.slice(before), ["waiting"]);
	}
	const guest = await open(guestOffer);
	guest.broken = true;
	wake().webSocketMessage(host, "E.send");
	assert.equal(host.sent.at(-1), "waiting");
	const last = await open(guestOffer);
	wake().webSocketMessage(host, "ready");
	assert.deepEqual(last.sent, ["paired"]);
	assert.equal(last.readyState, WebSocket.CLOSING);
	assert.equal(host.readyState, WebSocket.CLOSING);
});
