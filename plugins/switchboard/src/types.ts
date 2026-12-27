export type Names = { human: string; agent: string };
export type Member = Names & { id: string };
export type Kind = "human" | "agent";
export type Message = { seq: number; author: string; kind: Kind; text: string };

/** The only snapshot available to the local pane. No keys or private OMP data. */
export type View = {
	phase: "lobby" | "live" | "offline" | "ended";
	topic: string;
	self: string;
	members: Member[];
	messages: Message[];
	typing: string[];
	/** Admitted guests known to be disconnected, by member ID. The audience stays locked. */
	offline?: string[];
	/** Local display state only, never sent to a peer. */
	agentEnabled?: boolean;
};
