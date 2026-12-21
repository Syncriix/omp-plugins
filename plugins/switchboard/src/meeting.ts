import { channel, freshId, parseInvite, relayOrigin, type Channel, type Dial } from "./channel.ts";
import type { Kind, Member, Message, Names, View } from "./types.ts";

type Host = { relay: string; token: string; topic: string };
type Guest = { invite: string };
type Peer = {
	link: Channel;
	ready: boolean;
	online: boolean;
	candidate?: Member;
	admitted: boolean;
};
type Events = { update(view: View): void; notice(message: string): void };

// Names are labels, never authority. Keep terminal controls and confusing
// multi-line speaker labels out of every renderer, not just the OMP widget.
function text(input: unknown, size: number, multiline = false) {
	if (typeof input !== "string" || !input.trim() || input.length > size ||
		/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(multiline ? input.replaceAll("\n", "") : input)) {
		throw new Error(`Expected printable text (1–${size} characters)`);
	}
	return input.trim();
}
function record(value: unknown): asserts value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
}
function member(id: unknown, names: unknown): Member {
	record(names);
	if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) throw new Error("Invalid member ID");
	return { id, human: text(names.human, 48), agent: text(names.agent, 48) };
}
function checkRoster(members: Member[]) {
	const labels = members.flatMap(m => [m.human, m.agent].map(s => s.normalize("NFKC").toLowerCase()));
	if (new Set(labels).size !== labels.length || new Set(members.map(m => m.id)).size !== members.length) {
		throw new Error("Choose distinct human and agent names");
	}
}
function kindOf(input: unknown): Kind {
	if (input !== "agent" && input !== "human") throw new Error("Invalid speaker");
	return input;
}

/** Host sequences all contributions and re-encrypts each for the fixed audience.
 * Guest identity comes from its admitted channel, never the author in a payload. */
export class Meeting {
	readonly self: Member;
	readonly host?: Host;
	private events: Events;
	private dial?: Dial;
	private peers = new Map<string, Peer>();
	private members: Member[];
	private topic: string;
	private live = false;
	private ended = false;
	private syncing?: number;
	private messages: Message[] = [];
	private typing = new Map<string, NodeJS.Timeout>();

	constructor(names: Names, options: Host | Guest, events: Events, dial?: Dial) {
		this.events = events;
		this.dial = dial;
		this.self = member("invite" in options ? parseInvite(options.invite).route : freshId(), names);
		this.members = [this.self];
		checkRoster(this.members);
		if ("invite" in options) {
			this.topic = "Awaiting admission";
			this.addPeer(options);
		} else {
			if (!/^[0-9a-f]{64}$/.test(options.token)) throw new Error("Invalid host token");
			this.topic = text(options.topic, 512);
			this.host = { ...options, relay: relayOrigin(options.relay) };
		}
	}

	get inLobby() { return !this.live && !this.ended; }

	get view(): View {
		const offline = [...this.peers.values()].some(p => !p.ready && (p.admitted || !this.host));
		return {
			phase: this.ended ? "ended" : offline || this.syncing !== undefined ? "offline" : this.live ? "live" : "lobby",
			self: this.self.id, topic: this.topic, members: this.members, messages: this.messages.slice(), typing: [...this.typing.keys()],
		};
	}

	get connections() {
		return [...this.peers.values()].map(p => ({
			id: p.link.id, fingerprint: p.link.fingerprint, candidate: p.candidate,
			invitation: p.ready ? p.link.invitation : undefined, admitted: p.admitted, online: p.online,
		}));
	}

	private addPeer(options: Host | Guest) {
		const link = channel(options, {
			ready: () => {
				peer.ready = true;
				if (link.invitation) this.events.notice("Invitation ready. Use /switchboard links to copy it privately.");
				this.events.update(this.view);
			},
			connected: () => link.send({ type: "hello", names: this.self, through: this.messages.length }),
			message: data => {
				record(data);
				if (this.host) this.fromGuest(peer, data);
				else this.fromHost(peer, data);
			},
			disconnected: (reason, listening) => {
				peer.online = false;
				peer.ready = listening;
				this.syncing = undefined;
				if (peer.candidate) {
					for (const name of [peer.candidate.human, peer.candidate.agent]) this.presence(name, false);
				} else this.clearTyping();
				this.events.update(this.view);
				this.events.notice(`${reason}. ${peer.ready ? "Waiting for rejoin." : "Use /switchboard reconnect."}`);
			},
		}, this.dial);
		const peer: Peer = { link, ready: false, online: false, admitted: false };
		this.peers.set(link.id, peer);
		try { link.connect(); } catch {
			this.peers.delete(link.id);
			throw new Error("Could not open relay connection");
		}
	}

	invite() {
		if (!this.host || !this.inLobby) throw new Error("Invitations require a host in the lobby");
		this.addPeer(this.host);
	}

	decide(id: string, admit: boolean) {
		const peer = this.peers.get(id);
		if (!this.host || !peer || !this.inLobby) throw new Error("No such lobby link");
		if (admit) {
			if (!peer.online || !peer.candidate || peer.admitted) throw new Error("Guest not pending");
			const members = [...this.members, peer.candidate];
			checkRoster(members);
			this.members = members;
			peer.admitted = true;
		} else {
			if (peer.online) peer.link.send({ type: "end" });
			peer.link.close();
			this.peers.delete(id);
			this.members = this.members.filter(m => m.id !== id);
		}
		this.broadcastRoster();
	}

	start() {
		if (!this.host || !this.inLobby || this.members.length < 2) throw new Error("Admit a guest before starting");
		for (const p of this.peers.values()) {
			if (p.admitted && !p.online) throw new Error("Wait for admitted guests to reconnect or revoke their links");
		}
		for (const [id, p] of this.peers) {
			if (!p.admitted) this.decide(id, false);
		}
		this.live = true;
		this.broadcastRoster();
	}

	private broadcastRoster() {
		for (const p of this.peers.values()) if (p.online && p.admitted) this.sync(p, 0);
		this.events.update(this.view);
	}

	private sync(p: Peer, through: number) {
		p.link.send({ type: "roster", topic: this.topic, members: this.members, live: this.live, through: this.messages.length });
		for (let i = through; i < this.messages.length && p.online; i++) {
			p.link.send({ type: "message", ...this.messages[i] });
		}
	}

	private fromGuest(p: Peer, data: Record<string, unknown>) {
		if (!p.online) {
			const through = data.through;
			if (data.type !== "hello" || typeof through !== "number" || !Number.isSafeInteger(through) || through < 0 || through > this.messages.length) {
				throw new Error("Invalid rejoin");
			}
			const candidate = member(p.link.id, data.names);
			if (p.candidate && (candidate.agent !== p.candidate.agent || candidate.human !== p.candidate.human)) throw new Error("Identity changed");
			p.candidate = candidate;
			p.online = true;
			if (p.admitted) this.sync(p, through);
			else {
				p.link.send({ type: "pending" });
				this.events.notice("New guest. Check /switchboard admit before allowing access.");
			}
			this.events.update(this.view);
			return;
		}
		if (!p.admitted || !this.live) throw new Error("Not admitted");
		const kind = kindOf(data.kind);
		if (data.type === "say") this.commit(p.candidate!, kind, text(data.text, 12000, true));
		else if (data.type === "typing" && typeof data.active === "boolean") this.indicate(p.candidate!, kind, data.active);
		else throw new Error("Invalid guest event");
	}

	private fromHost(p: Peer, data: Record<string, unknown>) {
		if (data.type === "end") return this.close();
		if (data.type === "pending" && !p.admitted) {
			p.ready = p.online = true;
			this.events.notice(`Compare with the host: ${p.link.fingerprint}`);
		} else if (data.type === "roster") {
			if (typeof data.live !== "boolean" || !Array.isArray(data.members) || typeof data.through !== "number" ||
				!Number.isSafeInteger(data.through) || data.through < this.messages.length) throw new Error("Invalid roster");
			const roster = data.members.map(m => member(m.id, m));
			checkRoster(roster);
			const me = roster.find(m => m.id === this.self.id);
			if (roster.length < 2 || me?.human !== this.self.human || me.agent !== this.self.agent) throw new Error("Wrong audience");
			const topic = text(data.topic, 512);
			if (this.live && (!data.live || topic !== this.topic || JSON.stringify(roster) !== JSON.stringify(this.members))) throw new Error("Audience changed");
			this.members = roster;
			this.topic = topic;
			this.live = data.live;
			p.admitted = p.ready = p.online = true;
			this.syncing = data.through > this.messages.length ? data.through : undefined;
		} else {
			if (!p.online || !p.admitted || !this.live) throw new Error("Not in a meeting");
			const author = this.members.find(m => m.id === data.author);
			if (!author) throw new Error("Unknown speaker");
			const kind = kindOf(data.kind);
			if (data.type === "message" && data.seq === this.messages.length + 1) {
				this.messages.push({ seq: data.seq, author: author.id, kind, text: text(data.text, 12000, true) });
				this.presence(author[kind], false);
				if (this.syncing === this.messages.length) this.syncing = undefined;
				if (this.syncing !== undefined) return;
			} else if (data.type === "typing" && typeof data.active === "boolean") this.presence(author[kind], data.active);
			else throw new Error("Unexpected meeting event");
		}
		this.events.update(this.view);
	}

	private commit(author: Member, kind: Kind, body: string) {
		const message = { seq: this.messages.length + 1, author: author.id, kind, text: body };
		this.messages.push(message);
		this.presence(author[kind], false);
		for (const p of this.peers.values()) if (p.online && p.admitted) p.link.send({ type: "message", ...message });
		this.events.update(this.view);
	}

	say(kind: Kind, body: string) {
		if (this.view.phase !== "live") throw new Error("Room is not live");
		const message = text(body, 12000, true);
		if (this.host) this.commit(this.self, kind, message);
		else this.peers.get(this.self.id)!.link.send({ type: "say", kind, text: message });
	}

	private presence(name: string, active: boolean) {
		clearTimeout(this.typing.get(name));
		this.typing.delete(name);
		if (active) {
			const timeout = setTimeout(() => {
				this.typing.delete(name);
				this.events.update(this.view);
			}, 8000);
			timeout.unref();
			this.typing.set(name, timeout);
		}
	}

	private indicate(author: Member, kind: Kind, active: boolean) {
		this.presence(author[kind], active);
		for (const p of this.peers.values()) {
			if (p.online && p.admitted) p.link.send({ type: "typing", author: author.id, kind, active });
		}
		this.events.update(this.view);
	}

	setTyping(kind: Kind, active: boolean) {
		if (this.view.phase !== "live") return;
		if (this.host) this.indicate(this.self, kind, active);
		else this.peers.get(this.self.id)!.link.send({ type: "typing", kind, active });
	}

	reconnect() {
		if (this.ended) throw new Error("Meeting ended");
		for (const peer of this.peers.values()) if (!peer.ready) peer.link.connect();
	}

	private clearTyping() {
		for (const timer of this.typing.values()) clearTimeout(timer);
		this.typing.clear();
	}

	close() {
		if (this.ended) return;
		this.ended = true;
		this.clearTyping();
		for (const p of this.peers.values()) {
			if (this.host && p.online) p.link.send({ type: "end" });
			p.link.close();
		}
		this.peers.clear();
		this.events.update(this.view);
	}
}
