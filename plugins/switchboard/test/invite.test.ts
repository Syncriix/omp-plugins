import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { mock, test } from "node:test";
import { channel, compactInvite, parseInvite } from "../src/channel.ts";
import { copyInvite } from "../src/copy.ts";
import { Meeting } from "../src/meeting.ts";
import { config, loopback } from "./loopback.ts";

// Public vectors: the P-256 base point (private key 1) and its negative (n - 1).
const route = "00112233445566778899aabbccddeeff";
const key = "ab".repeat(32);
const x = "6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296";
const odd = `04${x}4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5`;
const even = `04${x}b01cbd1c01e58065711814b583f061e9d431cca994cea1313449bf97c840ae0a`;
const shortRoute = "ABEiM0RVZneImaq7zN3u_w";
const shortKey = "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s";
const shortOdd = "A2sX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKW";
const shortEven = "AmsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKW";
const legacy = `switchboard://relay.invalid/v1/${route}#${key}.${odd}`;
const compact = `switchboard://relay.invalid/v1/${shortRoute}#${shortKey}${shortOdd}`;
const invalid = { message: "Invalid Switchboard invitation" };

test("compact and full invitations have fixed spellings and identical values", () => {
	assert.equal(compactInvite(legacy), compact);
	assert.equal(compactInvite(legacy.replace(odd, even)), compact.replace(shortOdd, shortEven));
	assert.deepEqual(parseInvite(legacy), { relay: "wss://relay.invalid", route, key, host: odd });
	assert.deepEqual(parseInvite(compact), parseInvite(legacy));
	assert.deepEqual(parseInvite(compact.replace(shortOdd, shortEven)), parseInvite(legacy.replace(odd, even)));
	assert.match(compact, /^[\x21-\x7e]+$/);
	// A full link keeps its origin rules. The compact one always has the normal form.
	for (const [origin, normal] of [["Relay.Invalid", "relay.invalid"], ["relay.invalid:443", "relay.invalid"], ["relay.invalid:8443", "relay.invalid:8443"]]) {
		const full = legacy.replace("relay.invalid", origin);
		assert.equal(compactInvite(full), compact.replace("relay.invalid", normal));
		assert.deepEqual(parseInvite(compactInvite(full)), parseInvite(full));
	}
});

test("every generated invitation survives the round trip", () => {
	const seen = new Set<string>();
	for (let i = 0; i < 64; i++) {
		const { dial, flush } = loopback();
		const host = channel(config, { ready() {}, connected() {}, message() {}, disconnected() {} }, dial);
		host.connect();
		flush();
		const full = host.invitation!;
		const short = compactInvite(full);
		assert.match(full, /^switchboard:\/\/relay\.invalid\/v1\/[0-9a-f]{32}#[0-9a-f]{64}\.04[0-9a-f]{128}$/);
		assert.match(short, /^switchboard:\/\/relay\.invalid\/v1\/[\w-]{22}#[\w-]{87}$/);
		assert.deepEqual(parseInvite(short), parseInvite(full));
		seen.add(short);
	}
	assert.equal(seen.size, 64);
});

test("malformed compact invitations fail without repeating the link", () => {
	const bytes = (hex: string) => Buffer.from(hex, "hex").toString("base64url");
	const change = (from: string, to: string) => {
		const changed = compact.replace(from, () => to);
		assert.notEqual(changed, compact);
		return changed;
	};
	const cases = {
		"empty": "",
		"one character short": compact.slice(0, -1),
		"one character long": `${compact}A`,
		"trailing newline": `${compact}\n`,
		"leading space": ` ${compact}`,
		"second fragment": `${compact}#other`,
		"other scheme": change("switchboard:", "https:"),
		"other version": change("/v1/", "/v2/"),
		"query": change("#", "?x#"),
		"no fragment": change("#", ""),
		"separator from the full form": change(shortOdd, `.${shortOdd}`),
		"padding": change(shortKey, `${shortKey}=`),
		"standard base64 route": change("_", "/"),
		"standard base64 point": change("-", "+"),
		"spare route bits": change(shortRoute, `${shortRoute.slice(0, -1)}x`),
		"spare key bits": change(shortKey, `${shortKey.slice(0, -1)}t`),
		"short route": change(shortRoute, bytes(route.slice(2))),
		"full route": change(shortRoute, route),
		"full key and point": change(shortKey + shortOdd, `${key}.${odd}`),
		"point before key": change(shortKey + shortOdd, shortOdd + shortKey),
		"uncompressed point": change(shortOdd, bytes(odd)),
		"uncompressed prefix": change(shortOdd, bytes(`04${x}`)),
		"hybrid prefix": change(shortOdd, bytes(`07${x}`)),
		"unknown prefix": change(shortOdd, bytes(`05${x}`)),
		"zero prefix": change(shortOdd, bytes("00".repeat(33))),
		"x off the curve": change(shortOdd, bytes(`02${"1".padStart(64, "0")}`)),
		"x outside the field": change(shortOdd, bytes(`02${"ff".repeat(32)}`)),
		"no origin": change("relay.invalid", ""),
		"origin with a user": change("relay.invalid", "name@relay.invalid"),
		"origin with a path": change("relay.invalid", "relay.invalid/path"),
		"origin in capitals": change("relay.invalid", "Relay.invalid"),
		"origin with the default port": change("relay.invalid", "relay.invalid:443"),
		"origin with an invalid port": change("relay.invalid", "relay.invalid:99999"),
		"origin with an empty port": change("relay.invalid", "relay.invalid:"),
	};
	for (const [name, value] of Object.entries(cases)) assert.throws(() => parseInvite(value), invalid, name);
});

test("compactInvite takes one valid full invitation, not its own output", () => {
	for (const value of [
		"", compact, legacy.slice(0, -1), `${legacy}\n`, `${legacy}#other`, legacy.replace("switchboard:", "https:"),
		legacy.replace(key, key.toUpperCase()), legacy.replace(odd, `04${"11".repeat(64)}`),
	]) assert.throws(() => compactInvite(value), invalid);
});

test("a compact invitation joins once and stays off the wire", () => {
	const wire = loopback();
	const events = { update() {}, notice() {} };
	const host = new Meeting({ human: "River", agent: "Comet" }, { ...config, topic: "Synthetic topic" }, events, wire.dial);
	host.invite();
	wire.flush();
	const full = host.connections[0].invitation!;
	const link = compactInvite(full);
	const join = (invite: string, human: string, agent: string) => {
		const guest = new Meeting({ human, agent }, { invite }, events, wire.dial);
		wire.flush();
		return guest;
	};
	const guest = join(link, "Winter", "Forest");
	assert.equal(guest.self.id, parseInvite(full).route);
	assert.equal(guest.relayHost, "relay.invalid");
	assert.ok(guest.connections[0].fingerprint);
	assert.equal(guest.connections[0].fingerprint, host.connections[0].fingerprint);
	host.decide(guest.self.id, true);
	host.start();
	wire.flush();
	guest.say("human", "Hello");
	wire.flush();
	assert.deepEqual(host.view.messages.map(message => message.text), ["Hello"]);
	assert.deepEqual(guest.view.messages, host.view.messages);
	// The link is spent, in both spellings, for as long as the room is up.
	assert.equal(host.connections[0].invitation, undefined);
	for (const spent of [link, full]) assert.equal(join(spent, "Raven", "Rain").view.phase, "offline");
	assert.equal(host.view.members.length, 2);
	assert.equal(guest.view.phase, "live");
	const observed = JSON.stringify([wire.routes, wire.frames]);
	const [, shortened] = link.split("#");
	for (const secret of [parseInvite(full).key, shortened.slice(0, 43), shortened.slice(43)]) assert.ok(!observed.includes(secret));
	host.close();
	wire.flush();
});

type Outcome = number | "missing" | "throws" | "pipe" | "hangs";
/** A machine with no real programs: no test here can reach a clipboard. */
function machine(settings: { platform?: string; release?: string; env?: Record<string, string>; outcomes?: Outcome[] }) {
	const outcomes = [...settings.outcomes ?? []];
	const calls: { file: string; args: readonly string[]; options: Record<string, unknown>; input: string; killed: unknown[] }[] = [];
	const system = {
		platform: settings.platform ?? "linux", release: settings.release ?? "6.0.0", env: settings.env ?? {},
		spawn: ((file: string, args: readonly string[], options: Record<string, unknown>) => {
			const outcome = outcomes.shift() ?? 0;
			const call = { file, args, options, input: "", killed: [] as unknown[] };
			calls.push(call);
			if (outcome === "throws") throw new Error("spawn failed");
			const child = new EventEmitter();
			const stdin = new Writable({
				write(chunk, _encoding, done) {
					call.input += chunk;
					done(outcome === "pipe" ? new Error("EPIPE") : undefined);
				},
			});
			if (outcome === "missing") queueMicrotask(() => child.emit("error", new Error("ENOENT")));
			if (typeof outcome === "number") stdin.on("finish", () => child.emit("exit", outcome));
			return Object.assign(child, { stdin, kill: (signal: unknown) => call.killed.push(signal) });
		}) as unknown as typeof spawn,
	};
	return { calls, system };
}
const wsl = "6.6.0-microsoft-standard-WSL2";
const clip = "/mnt/c/Windows/System32/clip.exe";
const desktop = { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" };

test("the link goes to one local clipboard program through stdin only", async () => {
	const secrets = { SWITCHBOARD_TOKEN: config.token, SOME_API_KEY: "synthetic", WSLENV: "SOME_API_KEY" };
	for (const [settings, file, args] of [
		[{ release: wsl, env: { ...desktop, WSL_INTEROP: "/run/WSL/1_interop" } }, clip, []],
		[{ platform: "darwin" }, "/usr/bin/pbcopy", []],
		[{ env: desktop }, "wl-copy", ["--type", "text/plain"]],
		[{ env: { DISPLAY: "unix:0.0", XAUTHORITY: "/synthetic" } }, "xclip", ["-selection", "clipboard"]],
	] as const) {
		for (const link of [compact, legacy]) {
			const env = { PATH: "/synthetic", ...("env" in settings ? settings.env : {}) };
			const { calls, system } = machine({ ...settings, env: { ...env, ...secrets } });
			assert.equal(await copyInvite(link, system), true);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].file, file);
			assert.deepEqual(calls[0].args, args);
			assert.equal(calls[0].input, link);
			assert.deepEqual(calls[0].options, { cwd: "/", env, shell: false, stdio: ["pipe", "ignore", "ignore"] });
			assert.deepEqual(calls[0].killed, []);
		}
	}
});

test("nothing starts over SSH, without a local display, or for other text", async () => {
	for (const name of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) {
		for (const platform of ["linux", "darwin"]) {
			const { calls, system } = machine({ platform, release: wsl, env: { ...desktop, [name]: "synthetic" } });
			assert.equal(await copyInvite(compact, system), false);
			assert.equal(calls.length, 0);
		}
	}
	for (const settings of [{}, { env: { DISPLAY: "localhost:10.0" } }, { platform: "win32", env: desktop }]) {
		const { calls, system } = machine(settings);
		assert.equal(await copyInvite(compact, system), false);
		assert.equal(calls.length, 0);
	}
	for (const text of ["", "Hello", `${compact}\n`, `${compact}\u00e9`, compact.slice(0, -1)]) {
		const { calls, system } = machine({ release: wsl });
		assert.equal(await copyInvite(text, system), false);
		assert.equal(calls.length, 0);
	}
});

test("a failed program gives way to the next one, then to the caller", async () => {
	for (const outcome of [1, "missing", "throws", "pipe"] as const) {
		const next = machine({ release: wsl, env: desktop, outcomes: [outcome, outcome, 0] });
		assert.equal(await copyInvite(compact, next.system), true);
		assert.deepEqual(next.calls.map(call => call.file), [clip, "wl-copy", "xclip"]);
		const none = machine({ release: wsl, outcomes: [outcome] });
		assert.equal(await copyInvite(compact, none.system), false);
		assert.equal(none.calls.length, 1);
	}
});

test("a program that hangs is killed at one short limit for the whole attempt", async () => {
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const { calls, system } = machine({ release: wsl, env: desktop, outcomes: ["hangs"] });
		const copied = copyInvite(compact, system);
		mock.timers.tick(1999);
		assert.deepEqual(calls[0].killed, []);
		mock.timers.tick(1);
		assert.equal(await copied, false);
		assert.deepEqual(calls[0].killed, ["SIGKILL"]);
		assert.equal(calls.length, 1);
	} finally {
		mock.timers.reset();
	}
});
