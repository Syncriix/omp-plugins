export type Color = "mint" | "sky" | "lilac" | "coral" | "gold" | "rose" | "ice" | "lime";
/** A label that everyone in the room sees. It grants nothing. */
export type Seat = { name: string; color: Color };
/** A peer without seat registration has no colors. */
export type Names = { human: string; agent: string; humanColor?: Color; agentColor?: Color };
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
