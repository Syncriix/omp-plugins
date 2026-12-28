import assert from "node:assert/strict";
import type { Dial, Socket } from "../src/channel.ts";

export const config = { relay: "wss://relay.invalid", token: "ab".repeat(32) };

// Advance a deterministic pair of socket queues. The endpoint protocol (including
// crypto) is real; no DNS, browser, Cloudflare or user credentials are involved.
export function loopback() {
	const hosts = new Map<string, Socket>();
	const peers = new Map<Socket, Socket>();
	const frames: string[] = [];
	const pending: (() => void)[] = [];
	const guests: Socket[] = [];
	const routes: string[] = [];
	const send = (peer: Socket, data: string) => pending.push(() => {
		peer.onmessage?.call(peer as WebSocket, new MessageEvent("message", { data }));
	});
	const dial: Dial = (url, offer) => {
		assert.match(url, /^wss:\/\/relay\.invalid\/v1\/[a-f0-9]{32}$/);
		assert.equal(offer[0], "switchboard-v1");
		routes.push(url);
		const host = offer[1] === `host.${config.token}`;
		const client: Socket = {
			onclose: null, onmessage: null, onerror: null,
			send(data) {
				assert.equal(typeof data, "string");
				frames.push(String(data));
				const peer = peers.get(client);
				if (peer) send(peer, String(data));
			},
			close() {
				if (hosts.get(url) === client) hosts.delete(url);
				const peer = peers.get(client);
				peers.delete(client);
				pending.push(() => client.onclose?.call(client as WebSocket, new CloseEvent("close")));
				if (!peer) return;
				peers.delete(peer);
				if (host) peer.close();
				else send(peer, "waiting");
			},
		};
		if (host) {
			assert.ok(!hosts.has(url));
			hosts.set(url, client);
			send(client, "ready");
		} else {
			assert.equal(offer[1], "guest");
			guests.push(client);
			const server = hosts.get(url);
			if (!server || peers.has(server)) client.close();
			else {
				peers.set(server, client);
				peers.set(client, server);
				send(server, "paired");
				send(client, "paired");
			}
		}
		return client;
	};
	function flush() {
		for (let i = 0; pending.length; i++) {
			assert.ok(i < 1000, "wire did not settle");
			pending.shift()!();
		}
	}
	/** Lose everything still in flight, as a network cut does. */
	function drop() { pending.length = 0; }
	return { dial, flush, drop, frames, hosts, guests, routes, send };
}
