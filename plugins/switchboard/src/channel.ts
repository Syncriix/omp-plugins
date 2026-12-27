import { createCipheriv, createDecipheriv, createECDH, createHash, hkdfSync, randomBytes } from "node:crypto";

// One independent host ↔ guest channel per invitation. Never put a link fragment
// or an application frame in the WebSocket URL, headers, errors or relay logs.
const VERSION = "switchboard-v1";
const MAX_FRAME = 131072;
const PUB = /^04[0-9a-f]{128}$/;
const NONCE = /^[0-9a-f]{64}$/;
export const freshId = () => randomBytes(16).toString("hex");
const nonce = () => randomBytes(32).toString("hex");

export function relayOrigin(value: string): string {
	if (!/^wss:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(value)) throw new Error("Expected wss://relay.example.org");
	return new URL(value).origin;
}

export function parseInvite(value: string) {
	const parts = /^switchboard:\/\/([a-zA-Z0-9.:-]+)\/v1\/([0-9a-f]{32})#([0-9a-f]{64})\.(04[0-9a-f]{128})$/.exec(value);
	if (!parts) throw new Error("Invalid Switchboard invitation");
	return { relay: relayOrigin(`wss://${parts[1]}`), route: parts[2], key: parts[3], host: parts[4] };
}

export type Socket = Pick<WebSocket, "send" | "close" | "onclose" | "onerror" | "onmessage">;
export type Dial = (url: string, protocols: string[]) => Socket;
type Direction = { seal(plain: string): string; open(body: string): unknown };
export interface Channel {
	id: string;
	readonly invitation: string | undefined;
	readonly fingerprint: string;
	connect(): void;
	send(data: unknown): void;
	close(): void;
}
const dialWebSocket: Dial = (url, protocols) => new WebSocket(url, protocols);

type Events = {
	ready(): void;
	connected(): void;
	message(data: unknown): void;
	disconnected(reason: string, listening: boolean): void;
};

// Both ends contribute fresh randomness on each pairing. Session keys are
// directional; counters restart only with fresh keys. The invitation pins the
// host key. After redemption the host also pins the guest key across reconnects.
function direction(master: Buffer, salt: Buffer, context: string) {
	const key = Buffer.from(hkdfSync("sha256", master, salt, context, 32));
	let counter = 0n;
	function next() {
		const iv = Buffer.alloc(12);
		iv.writeBigUInt64BE(counter++, 4);
		return iv;
	}
	return {
		seal(plain: string) {
			const cipher = createCipheriv("aes-256-gcm", key, next());
			return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString("base64url");
		},
		open(body: string) {
			const bytes = Buffer.from(body, "base64url");
			if (bytes.length <= 16 || bytes.toString("base64url") !== body) throw new Error("Invalid frame");
			const cipher = createDecipheriv("aes-256-gcm", key, next());
			cipher.setAuthTag(bytes.subarray(-16));
			return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]).toString());
		},
	};
}

export function channel(settings: { relay: string; token: string } | { invite: string }, events: Events, dial: Dial = dialWebSocket): Channel {
	const ec = createECDH("prime256v1");
	const local = ec.generateKeys("hex");
	const host = "token" in settings;
	if (host && !NONCE.test(settings.token)) throw new Error("Invalid host token");
	const info = host ? { relay: relayOrigin(settings.relay), route: freshId(), key: nonce(), host: local } : parseInvite(settings.invite);
	const { relay, route, key } = info;
	const url = `${relay}/v1/${route}`;
	let guest = host ? "" : local;
	let candidate = "";
	let socket: Socket | undefined;
	let state: "connecting" | "waiting" | "handshake" | "open" = "connecting";
	let challenge = "";
	let tx: Direction | undefined;
	let rx: Direction | undefined;

	function close() {
		const old = socket;
		socket = tx = rx = undefined;
		old?.close();
	}
	function fail(reason: string) {
		close();
		events.disconnected(reason, false);
	}
	function establish(remote: string, otherNonce: string) {
		const master = ec.computeSecret(Buffer.from(remote, "hex"));
		const context = [VERSION, route, info.host, host ? remote : local, challenge, otherNonce].join(":");
		const salt = Buffer.from(key, "hex");
		tx = direction(master, salt, `${context}:${host ? "host" : "guest"}`);
		rx = direction(master, salt, `${context}:${host ? "guest" : "host"}`);
		state = "open";
	}
	function receive(frame: unknown) {
		if (typeof frame !== "string" || frame.length > MAX_FRAME) throw new Error("Invalid frame");
		if (host && state === "connecting" && frame === "ready") {
			state = "waiting";
			return events.ready();
		}
		if (host && frame === "waiting" && (state === "open" || state === "handshake")) {
			tx = rx = undefined;
			state = "waiting";
			return events.disconnected("Guest disconnected", true);
		}
		if (frame === "paired" && state === (host ? "waiting" : "connecting")) {
			state = "handshake";
			if (host) {
				challenge = nonce();
				socket!.send(`E.${challenge}`);
			}
			return;
		}
		const [mark, first, second, extra] = frame.split(".");
		if (mark !== "E" || extra !== undefined) throw new Error("Invalid frame");
		if (state === "handshake") {
			if (host) {
				if (!PUB.test(first) || !NONCE.test(second) || (guest && first !== guest)) throw new Error("Wrong peer");
				establish(first, second);
				candidate = first;
			} else {
				if (!NONCE.test(first) || second !== undefined) throw new Error("Invalid challenge");
				challenge = first;
				const response = nonce();
				establish(info.host, response);
				socket!.send(`E.${local}.${response}`);
				events.connected();
			}
			return;
		}
		if (!rx || second !== undefined) throw new Error("Unexpected data");
		const data = rx.open(first);
		if (host && !guest) guest = candidate; // Pin only after proof of possession.
		events.message(data);
	}

	return {
		id: route,
		get invitation() { return host && !guest ? `switchboard://${url.slice(6)}#${key}.${local}` : undefined; },
		get fingerprint() {
			return guest && createHash("sha256").update(`${VERSION}:${route}:${info.host}:${guest}`).digest("hex").slice(0, 24);
		},
		connect() {
			close();
			state = "connecting";
			const ws = dial(url, [VERSION, host ? `host.${settings.token}` : "guest"]);
			socket = ws;
			ws.onclose = ws.onerror = () => { if (socket === ws) fail("Relay disconnected"); };
			ws.onmessage = event => {
				if (socket !== ws) return;
				try { receive(event.data); } catch { fail("Invalid meeting data; connection closed"); }
			};
		},
		send(data: unknown) {
			if (!socket || !tx) throw new Error("Not connected");
			const plain = JSON.stringify(data);
			if (Buffer.byteLength(plain) > 98000) throw new Error("Frame too large");
			try { socket.send(`E.${tx.seal(plain)}`); } catch { fail("Could not send; reconnect"); }
		},
		close,
	};
}
