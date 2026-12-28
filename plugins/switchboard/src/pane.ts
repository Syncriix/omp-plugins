import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Kind, Names, View } from "./types.ts";

type Actions = {
	say: (text: string) => void;
	typing: (active: boolean) => void;
	stop: () => void;
};

export type Pane = {
	/** Complete launch vector, usable without a shell. The socket path is last. */
	argv: string[];
	command: string;
	update(view: View): void;
	close(): void;
};

/** What the terminal may show. Ownership is resolved here, so no member ID leaves this process. */
export type PaneFrame = {
	phase: View["phase"];
	topic: string;
	/** The whole audience, this operator first. */
	members: (Names & { self: boolean; offline: boolean })[];
	messages: { seq: number; kind: Kind; self: boolean; name: string; owner: string; text: string }[];
	/** Other people and agents. The operator sees their own draft and agent state instead. */
	typing: string[];
	/** Permission of this operator's own agent to speak. */
	agent: "off" | "on" | "typing";
};
/** Answer to one pane request. The pane shows the error and restores the draft. */
export type PaneReply = [op: "say" | "stop", error: string | null];

const CLOSED = { lobby: "the meeting has not started", offline: "you are not connected", ended: "the meeting has ended" };

// The meeting enforces its own limit. This one only makes the reason visible.
const MAX_SPEECH = 12000;

// Project display fields explicitly. Never send an extension/session object to the terminal.
function frame(view: View): PaneFrame {
	const roster = new Map(view.members.map(m => [m.id, m]));
	const me = roster.get(view.self);
	return {
		phase: view.phase,
		topic: view.topic,
		members: view.members.map(({ id, human, agent }) => ({
			human, agent, self: id === view.self, offline: !!view.offline?.includes(id),
		})).sort((a, b) => Number(b.self) - Number(a.self)),
		messages: view.messages.map(({ seq, author, kind, text }) => ({
			seq, kind, text, self: author === view.self,
			name: roster.get(author)?.[kind] ?? "Former member", owner: roster.get(author)?.human ?? "",
		})),
		typing: view.typing.filter(name => name !== me?.human && name !== me?.agent),
		// A typing signal can outlive a stop. Permission decides.
		agent: !view.agentEnabled ? "off" : me && view.typing.includes(me.agent) ? "typing" : "on",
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
		// Presence is a courtesy. A failing link must not break the pane or OMP.
		try { actions.typing(value); } catch {}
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

	function reply(...answer: PaneReply) {
		peer?.write(`${JSON.stringify(answer)}\n`);
	}
	// A dropped link does not throw, so only the committed message proves a send.
	let outgoing: { text: string; after: number } | undefined;
	function settle(error: string | null) {
		if (!outgoing) return;
		outgoing = undefined;
		reply("say", error);
	}
	function say(value: string) {
		if (outgoing) return; // The pane waits for each answer.
		const text = value.replaceAll("\t", "    ").trim();
		outgoing = { text, after: view.messages.at(-1)?.seq ?? 0 };
		if (view.phase !== "live") return settle(`Not sent: ${CLOSED[view.phase]}. Draft kept.`);
		if (text.length > MAX_SPEECH) return settle(`Not sent: ${text.length} of ${MAX_SPEECH} characters. Draft kept.`);
		if (!text || /\p{Cc}/u.test(text)) return settle("Not sent: use printable text. Draft kept.");
		setTyping(false);
		// Transport errors can contain private data. Never forward their text.
		try { actions.say(text); } catch { settle("Not sent. Draft kept. Check /switchboard in OMP."); }
	}

	const server = createServer(socket => {
		socket.on("error", () => socket.destroy());
		if (closed || peer) return socket.destroy();
		peer = socket;
		socket.on("close", () => {
			if (peer !== socket) return;
			peer = undefined;
			pending = false;
			outgoing = undefined;
			setTyping(false);
		});
		publish();
		const input = createInterface({ input: socket, terminal: false });
		input.on("error", () => socket.destroy());
		input.on("line", line => {
			if (peer !== socket || socket.destroyed) return;
			let request: unknown;
			try { request = JSON.parse(line); } catch { return; }
			if (!Array.isArray(request)) return;
			const [op, value] = request;
			if (op === "stop" && request.length === 1) {
				try {
					actions.stop();
					reply("stop", null);
				} catch {
					reply("stop", "Stop failed. Press F9 in the OMP composer.");
				}
			}
			if (request.length !== 2) return;
			if (op === "typing" && typeof value === "boolean" && view.phase === "live") setTyping(value);
			if (op === "say" && typeof value === "string") say(value);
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
		// A standalone OMP binary is its own execPath and runs a script only as Bun.
		// Plain Bun and Node ignore the variable. `env` works in any shell or none.
		const argv = ["env", "BUN_BE_BUN=1", process.execPath, fileURLToPath(new URL("./pane-client.ts", import.meta.url)), path];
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
				if (outgoing) {
					const { text, after } = outgoing;
					if (view.messages.some(m => m.seq > after && m.author === view.self && m.kind === "human" && m.text === text)) settle(null);
					else if (view.phase !== "live") settle("Not confirmed by the host. Check the transcript before resending.");
				}
			},
		};
	} catch (error) {
		close();
		throw error;
	}
}
