import { timingSafeEqual } from "node:crypto";

const protocol = "switchboard-v1";
const token = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

type Env = { HOST_TOKEN?: string; PAIRS: DurableObjectNamespace };

function role(request: Request, secret: string | undefined) {
	if (typeof secret !== "string" || !token.test(secret)) return;
	const offered = request.headers.get("Sec-WebSocket-Protocol");
	if (!offered || /[^\t\x20-\x7e]/.test(offered)) return;
	const parts = offered.split(",", 3).map(part => part.trim());
	if (parts.length !== 2 || parts[0] !== protocol) return;
	if (parts[1] === "guest") return "guest";
	const credential = parts[1].slice(5);
	if (!parts[1].startsWith("host.") || !token.test(credential)) return;
	if (timingSafeEqual(encoder.encode(credential), encoder.encode(secret))) return "host";
}

export default {
	async fetch(request: Request, env: Env) {
		const url = new URL(request.url);
		const route = /^\/v1\/([0-9a-f]{32})$/.exec(url.pathname)?.[1];
		if (!route || !["https:", "wss:"].includes(url.protocol) || url.href !== url.origin + url.pathname) {
			return new Response(null, { status: 404 });
		}
		if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response(null, { status: 426 });
		}
		const peer = role(request, env.HOST_TOKEN);
		if (!peer) return new Response(null, { status: 403 });

		// Never proxy the incoming headers (in particular the host credential) to the object.
		// An uncaught error can be reported together with the request that carries the credential.
		try {
			return await env.PAIRS.getByName(route).fetch(`https://pair/${peer}`, {
				headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": protocol },
			});
		} catch {
			return new Response(null, { status: 503 });
		}
	},
};

function send(socket: WebSocket, text: string) {
	try {
		socket.send(text);
		return true;
	} catch {
		socket.close(4001);
		return false;
	}
}

// Fetch-only Durable Object. No storage: role tags and one paired bit live on the sockets.
export class Pair {
	readonly state: DurableObjectState;

	constructor(state: DurableObjectState) {
		this.state = state;
	}

	// Closing sockets can still appear after hibernation. Reconcile the live pair, not the
	// role of a possibly stale close/error event. No await between lookup and acceptance.
	private live() {
		const host = this.state.getWebSockets("host").find(ws => ws.readyState === WebSocket.OPEN);
		const guest = this.state.getWebSockets("guest").find(ws => ws.readyState === WebSocket.OPEN);
		if (!host) {
			guest?.close(1000);
			return {};
		}
		if (!guest && host.deserializeAttachment()) {
			host.serializeAttachment(false);
			if (!send(host, "waiting")) return {};
		}
		return { host, guest };
	}

	fetch(request: Request) {
		const path = new URL(request.url).pathname;
		if (path !== "/host" && path !== "/guest") return new Response(null, { status: 404 });
		const { host, guest } = this.live();
		if (path === "/guest" && !host) return new Response(null, { status: 404 });
		if (path === "/guest" && guest) return new Response(null, { status: 409 });

		const { 0: client, 1: server } = new WebSocketPair();
		if (path === "/guest") {
			this.state.acceptWebSocket(server, ["guest"]);
			host!.serializeAttachment(true);
			if (!send(host!, "paired") || !send(server, "paired")) this.live();
		} else {
			// After a silent link loss the old host socket stays open here until Cloudflare notices.
			// The token proves the same authority, so replace it. Its guest must pair again.
			host?.close(1000);
			this.live();
			this.state.acceptWebSocket(server, ["host"]);
			send(server, "ready");
		}
		return new Response(null, {
			status: 101,
			headers: { "Sec-WebSocket-Protocol": protocol },
			webSocket: client,
		});
	}

	webSocketMessage(socket: WebSocket, frame: string | ArrayBuffer) {
		const { host, guest } = this.live();
		if (socket !== host && socket !== guest) return;
		if (typeof frame !== "string" || frame.length > 131072 || !frame.startsWith("E.") || /[^\x00-\x7f]/.test(frame)) {
			socket.close(4000);
			this.live();
			return;
		}
		const peer = socket === host ? guest : host;
		if (peer && !send(peer, frame)) this.live();
	}

	webSocketClose(socket: WebSocket) {
		socket.close();
		this.live();
	}

	webSocketError(socket: WebSocket) {
		socket.close(4001);
		this.live();
	}
}
