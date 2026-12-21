import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { View } from "./types.ts";

type Actions = {
	say: (text: string) => void;
	typing: (active: boolean) => void;
	stop: () => void;
};

export type Pane = {
	argv: string[];
	command: string;
	update(view: View): void;
	close(): void;
};

export type PaneFrame = {
	phase: View["phase"];
	title: string;
	topic: string;
	people: string;
	lines: string[];
	typing: string;
};

// Project display fields explicitly. Never send an extension/session object to the terminal.
function frame(view: View): PaneFrame {
	const names = new Map(view.members.map(m => [m.id, m]));
	return {
		phase: view.phase,
		title: `Switchboard | ${view.phase} | ${names.get(view.self)?.human ?? "You"}`,
		topic: view.topic,
		people: view.members.map(m => `${m.human} + ${m.agent}`).join("  ·  "),
		lines: view.messages.map(m => `#${m.seq} ${names.get(m.author)?.[m.kind] ?? "Former member"} (${m.kind}): ${m.text}`),
		typing: view.typing.join(", "),
	};
}

function quote(arg: string): string {
	if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(arg)) throw new Error("Unsafe terminal launch path");
	return `'${arg.replaceAll("'", "'\\''")}'`;
}

export async function openPane(actions: Actions, initial: View): Promise<Pane> {
	// A short, local path even when WSL's TMPDIR points to a Windows filesystem.
	const dir = mkdtempSync("/tmp/switchboard-");
	const path = `${dir}/pane`;
	let view = initial;
	let peer: Socket | undefined;
	let closed = false;
	let typing = false;
	function setTyping(value: boolean) {
		if (!value && !typing) return;
		typing = value;
		actions.typing(value);
	}

	// A slow terminal only needs the latest snapshot when its write buffer drains.
	let pending = false;
	function publish() {
		if (!peer || pending) return;
		if (!peer.writableNeedDrain) {
			peer.write(`${JSON.stringify(frame(view))}\n`);
			return;
		}
		pending = true;
		const socket = peer;
		socket.once("drain", () => {
			if (peer !== socket) return;
			pending = false;
			publish();
		});
	}

	const server = createServer(socket => {
		socket.on("error", () => socket.destroy());
		if (closed || peer) return socket.destroy();
		peer = socket;
		socket.on("close", () => {
			if (peer !== socket) return;
			peer = undefined;
			pending = false;
			setTyping(false);
		});
		publish();
		const input = createInterface({ input: socket, terminal: false });
		input.on("error", () => socket.destroy());
		input.on("line", line => {
			if (peer !== socket || socket.destroyed) return;
			try {
				const request = JSON.parse(line);
				if (!Array.isArray(request)) return;
				const [op, value] = request;
				if (op === "stop" && request.length === 1) actions.stop();
				if (view.phase !== "live" || request.length !== 2) return;
				if (op === "typing" && typeof value === "boolean") setTyping(value);
				if (op === "say" && typeof value === "string" && value.trim() && !/\p{Cc}/u.test(value)) {
					setTyping(false);
					actions.say(value);
				}
			} catch {
				socket.destroy();
			}
		});
	});
	function close() {
		if (closed) return;
		closed = true;
		peer?.destroy();
		peer = undefined;
		server.close();
		rmSync(dir, { recursive: true, force: true });
		setTyping(false);
	}
	try {
		const argv = [process.execPath, fileURLToPath(new URL("./pane-client.ts", import.meta.url)), path];
		const command = argv.map(quote).join(" ");
		chmodSync(dir, 0o700);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		server.once("error", reject);
		server.listen(path, resolve);
		await promise;
		server.off("error", reject);
		server.on("error", close);
		chmodSync(path, 0o600);
		server.unref();
		return {
			argv, command, close,
			update(next: View) {
				if (closed) return;
				view = next;
				if (view.phase !== "live") setTyping(false);
				publish();
			},
		};
	} catch (error) {
		close();
		throw error;
	}
}
