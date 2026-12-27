import { channel, freshId, parseInvite, relayOrigin, type Channel, type Dial } from "./channel.ts";
import type { Kind, Member, Message, Names, View } from "./types.ts";

type Host = { relay: string; token: string; topic: string };
type Guest = { invite: string };
/** "waiting": our relay socket is up and the guest has to come back.
 * "lost": our own socket is gone; only a local reconnect restores it. */
type LinkState = "connecting" | "waiting" | "connected" | "lost";
type Peer = {
	link: Channel;
	state: LinkState;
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
function absentees(input: unknown, members: Member[]) {
	if (!Array.isArray(input)) throw new Error("Invalid presence");
	return members.filter(m => input.includes(m.id)).map(m => m.id);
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
	/** Guest only: other offline guests, as last reported by the host. */
	private absent: string[] = [];
	/** Guest only: own messages the host has not echoed yet, oldest first. */
	private unconfirmed: string[] = [];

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
		const up = this.host || (this.syncing === undefined && this.peers.get(this.self.id)?.state === "connected");
		return {
			phase: this.ended ? "ended" : !up ? "offline" : this.live ? "live" : "lobby",
			self: this.self.id, topic: this.topic, members: this.members, messages: this.messages.slice(), typing: [...this.typing.keys()],
			offline: this.offline,
		};
	}

	private get offline() {
		const down = [...this.peers.values()].filter(p => p.admitted && p.state !== "connected").map(p => p.link.id);
		return [...this.absent, ...down];
	}

	get connections() {
		return [...this.peers.values()].map(p => ({
			id: p.link.id, fingerprint: p.link.fingerprint, candidate: p.candidate,
			invitation: p.state === "waiting" ? p.link.invitation : undefined, admitted: p.admitted,
			online: p.state === "connected", state: p.state,
		}));
	}

	// Socket and timer callbacks run outside OMP's handler isolation. A local UI
	// error there would end the session, or look like a peer's invalid frame.
	private update() {
		try { this.events.update(this.view); } catch {}
	}
	private notice(message: string) {
		try { this.events.notice(message); } catch {}
	}

	private addPeer(options: Host | Guest) {
		const link = channel(options, {
			ready: () => {
				peer.state = "waiting";
				if (link.invitation) this.notice("Invitation ready. Use /switchboard links to copy it privately.");
				this.update();
			},
			connected: () => link.send({ type: "hello", names: this.self, through: this.messages.length }),
			message: data => {
				record(data);
				if (this.host) this.fromGuest(peer, data);
				else this.fromHost(peer, data);
			},
			disconnected: (reason, listening) => {
				if (this.ended) return;
				const left = peer.admitted && peer.state === "connected";
				peer.state = listening ? "waiting" : "lost";
				this.syncing = undefined;
				if (this.host) {
					this.quiet([link.id]);
					if (left) this.sharePresence();
				} else this.clearTyping();
				this.update();
				const unsure = this.unconfirmed.length ? " A sent message is unconfirmed; reconnect to check it." : "";
				this.notice(`${reason}. ${listening ? "Waiting for rejoin." : "Use /switchboard reconnect."}${unsure}`);
			},
		}, this.dial);
		const peer: Peer = { link, state: "connecting", admitted: false };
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
			if (peer.state !== "connected" || !peer.candidate || peer.admitted) throw new Error("Guest not pending");
			const members = [...this.members, peer.candidate];
			checkRoster(members);
			this.members = members;
			peer.admitted = true;
		} else {
			if (peer.state === "connected") peer.link.send({ type: "end" });
			peer.link.close();
			this.peers.delete(id);
			this.members = this.members.filter(m => m.id !== id);
		}
		this.broadcastRoster();
	}

	start() {
		if (!this.host || !this.inLobby || this.members.length < 2) throw new Error("Admit a guest before starting");
		for (const p of this.peers.values()) {
			if (p.admitted && p.state !== "connected") throw new Error("Wait for admitted guests to reconnect or revoke their links");
		}
		for (const [id, p] of this.peers) {
			if (!p.admitted) this.decide(id, false);
		}
		this.live = true;
		this.broadcastRoster();
	}

	private broadcastRoster() {
		for (const p of this.peers.values()) if (p.state === "connected" && p.admitted) this.sync(p, 0);
		this.update();
	}

	// Read the list for each send: a failed send takes that guest offline too.
	private sharePresence() {
		for (const p of this.peers.values()) {
			if (p.state === "connected" && p.admitted) p.link.send({ type: "presence", offline: this.offline });
		}
	}

	private sync(p: Peer, through: number) {
		p.link.send({
			type: "roster", topic: this.topic, members: this.members, live: this.live,
			through: this.messages.length, offline: this.offline,
		});
		for (let i = through; i < this.messages.length && p.state === "connected"; i++) {
			p.link.send({ type: "message", ...this.messages[i] });
		}
	}

	private fromGuest(p: Peer, data: Record<string, unknown>) {
		if (p.state !== "connected") {
			const through = data.through;
			if (data.type !== "hello" || typeof through !== "number" || !Number.isSafeInteger(through) || through < 0 || through > this.messages.length) {
				throw new Error("Invalid rejoin");
			}
			const candidate = member(p.link.id, data.names);
			if (p.candidate && (candidate.agent !== p.candidate.agent || candidate.human !== p.candidate.human)) throw new Error("Identity changed");
			p.candidate = candidate;
			p.state = "connected";
			if (p.admitted) {
				this.sync(p, through);
				this.sharePresence();
			} else {
				p.link.send({ type: "pending" });
				this.notice("New guest. Check /switchboard admit before allowing access.");
			}
			this.update();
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
			p.state = "connected";
			this.notice(`Compare with the host: ${p.link.fingerprint}`);
		} else if (data.type === "roster") {
			if (typeof data.live !== "boolean" || !Array.isArray(data.members) || typeof data.through !== "number" ||
				!Number.isSafeInteger(data.through) || data.through < this.messages.length) throw new Error("Invalid roster");
			const roster = data.members.map(m => member(m.id, m));
			checkRoster(roster);
			const me = roster.find(m => m.id === this.self.id);
			if (roster.length < 2 || me?.human !== this.self.human || me.agent !== this.self.agent) throw new Error("Wrong audience");
			const topic = text(data.topic, 512);
			const absent = absentees(data.offline, roster);
			if (this.live && (!data.live || topic !== this.topic || JSON.stringify(roster) !== JSON.stringify(this.members))) throw new Error("Audience changed");
			this.members = roster;
			this.topic = topic;
			this.live = data.live;
			this.absent = absent;
			p.admitted = true;
			p.state = "connected";
			this.syncing = data.through > this.messages.length ? data.through : undefined;
			if (this.syncing === undefined) this.reportLost();
		} else if (data.type === "presence" && p.admitted && p.state === "connected") {
			this.absent = absentees(data.offline, this.members);
			this.quiet(this.absent);
		} else {
			if (p.state !== "connected" || !p.admitted || !this.live) throw new Error("Not in a meeting");
			const author = this.members.find(m => m.id === data.author);
			if (!author) throw new Error("Unknown speaker");
			const kind = kindOf(data.kind);
			if (data.type === "message" && data.seq === this.messages.length + 1) {
				this.messages.push({ seq: data.seq, author: author.id, kind, text: text(data.text, 12000, true) });
				this.showTyping(author[kind], false);
				if (author.id === this.self.id) this.unconfirmed.shift();
				if (this.syncing === this.messages.length) {
					this.syncing = undefined;
					this.reportLost();
				}
				if (this.syncing !== undefined) return;
			} else if (data.type === "typing" && typeof data.active === "boolean") this.showTyping(author[kind], data.active);
			else throw new Error("Unexpected meeting event");
		}
		this.update();
	}

	// The link delivers in order, so once the host's log is complete, whatever is
	// still unconfirmed never reached the room. Its author decides about resending.
	private reportLost() {
		for (const body of this.unconfirmed.splice(0)) this.notice(`Not delivered; send it again if it still applies: ${body}`);
	}

	private commit(author: Member, kind: Kind, body: string) {
		const message = { seq: this.messages.length + 1, author: author.id, kind, text: body };
		this.messages.push(message);
		this.showTyping(author[kind], false);
		for (const p of this.peers.values()) if (p.state === "connected" && p.admitted) p.link.send({ type: "message", ...message });
		this.update();
	}

	say(kind: Kind, body: string) {
		if (this.view.phase !== "live") throw new Error("Room is not live");
		const message = text(body, 12000, true);
		if (this.host) this.commit(this.self, kind, message);
		else {
			this.unconfirmed.push(message);
			this.peers.get(this.self.id)!.link.send({ type: "say", kind, text: message });
		}
	}

	private showTyping(name: string, active: boolean) {
		clearTimeout(this.typing.get(name));
		this.typing.delete(name);
		if (active) {
			const timeout = setTimeout(() => {
				this.typing.delete(name);
				this.update();
			}, 8000);
			timeout.unref();
			this.typing.set(name, timeout);
		}
	}

	private quiet(ids: string[]) {
		for (const m of this.members) {
			if (ids.includes(m.id)) for (const name of [m.human, m.agent]) this.showTyping(name, false);
		}
	}

	private indicate(author: Member, kind: Kind, active: boolean) {
		this.showTyping(author[kind], active);
		for (const p of this.peers.values()) {
			if (p.state === "connected" && p.admitted) p.link.send({ type: "typing", author: author.id, kind, active });
		}
		this.update();
	}

	setTyping(kind: Kind, active: boolean) {
		if (this.view.phase !== "live") return;
		if (this.host) this.indicate(this.self, kind, active);
		else this.peers.get(this.self.id)!.link.send({ type: "typing", kind, active });
	}

	reconnect() {
		if (this.ended) throw new Error("Meeting ended");
		for (const peer of this.peers.values()) {
			if (peer.state === "waiting" || peer.state === "connected") continue;
			peer.state = "connecting";
			try { peer.link.connect(); } catch {
				peer.state = "lost";
				this.notice("Could not open relay connection. Use /switchboard reconnect.");
			}
		}
		this.update();
	}

	private clearTyping() {
		for (const timer of this.typing.values()) clearTimeout(timer);
		this.typing.clear();
	}

	close() {
		if (this.ended) return;
		this.ended = true;
		this.clearTyping();
		this.absent = [];
		for (const p of this.peers.values()) {
			if (this.host && p.state === "connected") p.link.send({ type: "end" });
			p.link.close();
		}
		this.peers.clear();
		this.update();
		this.reportLost();
	}
}
