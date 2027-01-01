import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, InputEvent } from "@oh-my-pi/pi-coding-agent";
import type { Participation } from "./collaboration.ts";
import type { Discussion } from "./discussion.ts";
import { createInline, type Inline } from "./inline.ts";
import { InputError, type Meeting } from "./meeting.ts";
import { chooseSeat, colors, validateSeat } from "./seat.ts";
import type { Color, Names, Seat } from "./types.ts";

const HOW = `One chat
All messages appear in your OMP chat, in order and in full. A name alone means that everyone got the message. A name with an arrow, “private” and a bar at the side means that only you and your agent have it.

Enter
The line above the composer shows who gets your next message. Use /meet to go back to normal OMP input.

F8
Changes who gets your next message: everyone, or only your agent. The composer must be empty. The chat stays as it is.

F9
Pauses your agent’s public replies. Your agent can still read the room and answer you privately.

Your agent
It can use your local tools and start a private message. /meet tools controls the extra confirmation on room turns. Your agent’s state above the composer is visible only to you. /meet audit shows which public lines it saw and when its replies landed. There is no automatic spending cap.

What OMP saves
OMP saves this chat in your local session, with your private messages. Only messages to everyone go to the room.

Use /meet profile for your own default introduction and persona. Older hosts without extension tools use text-only side replies.`;

export async function howItWorks(ctx: ExtensionContext) {
	await ctx.ui.editor("How it works", HOW);
}

/** Registration is a local proposal, never an implicit grant to speak. */
export async function setupSeats(ctx: ExtensionCommandContext, previous: Names | undefined, signal: AbortSignal, host: boolean, introduction?: string, style: Participation = "natural") {
	const ui = ctx.ui;
	let human: Seat | undefined = previous && { name: previous.human, color: previous.humanColor ?? "mint" };
	let agent: Seat | undefined = previous && { name: previous.agent, color: previous.agentColor ?? "lilac" };
	let topic = "Open conversation";
	let participation = style;
	async function askName(title: string, color: Color, taken: Seat[]) {
		const name = (await ui.input(title, undefined, { signal }))?.trim();
		if (!name || signal.aborted) return;
		try { return validateSeat({ name, color }, taken); }
		catch { throw new InputError("Pick a distinct name, starting with a letter or number, up to 16 columns."); }
	}
	while (!signal.aborted) {
		if (!human) human = await askName("Your name in the room", host ? "mint" : "gold", []);
		if (!human) return;
		if (!agent) {
			const manual = "Name my agent";
			const pick = "Let my agent choose";
			const choice = await ui.select("Your agent’s seat", [
				{ label: manual, description: "No model call. Your agent starts off." },
				{ label: pick, description: introduction === undefined ? "One private model call to pick a name and colour." : "One private call to choose a name, colour and when to join in." },
			], { signal });
			if (!choice || signal.aborted) return;
			if (choice === pick) {
				if (!ctx.runEphemeralTurn) throw new InputError("This OMP can’t ask the agent. Choose a name yourself.");
				try {
					const chosen = await chooseSeat(options => ctx.runEphemeralTurn!(options), [human], signal, introduction);
					agent = chosen;
					participation = chosen.participation ?? "natural";
				} catch {
					if (signal.aborted) return;
					ui.notify("No usable name came back. Pick one or ask again.", "warning");
					continue;
				}
			} else if (choice === manual) agent = await askName("Agent name", host ? "lilac" : "coral", [human]);
			if (!agent) return;
		}
		const go = host ? "Start and copy invite" : "Paste invite";
		const palette = `Your colour · ${human.color}`;
		const subject = `Topic · ${topic}`;
		const choice = await ui.select(`${human.name} & ${agent.name}`, [
			{ label: go, description: `${human.name} · ${human.color}    ${agent.name} · ${agent.color}` },
			palette, ...(host ? [subject] : []), "Change names", "How it works",
			...(introduction === undefined ? [] : [`Participation · ${participation}`]),
		], { signal });
		if (!choice || signal.aborted) return;
		if (choice === go) return { names: { human: human.name, humanColor: human.color, agent: agent.name, agentColor: agent.color }, topic, participation };
		if (choice === `Participation · ${participation}`) participation = participation === "natural" ? "addressed" : "natural";
		if (choice === "Change names") { human = agent = undefined; participation = "natural"; continue; }
		if (choice === "How it works") await howItWorks(ctx);
		if (choice === palette) {
			const names = Object.keys(colors) as Color[];
			const selected = await ui.select("Your colour", names, { initialIndex: names.indexOf(human.color), signal });
			if (selected && Object.hasOwn(colors, selected)) human = { ...human, color: selected as Color };
		}
		if (host && choice === subject) {
			const text = (await ui.input("Meeting topic", topic, { signal }))?.trim();
			if (text && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(text) && text.length <= 100) topic = text;
		}
	}
}

export type Chat = {
	readonly active: boolean;
	readonly aside: boolean;
	enter(): void;
	back(): void;
	update(menuOpen: boolean): void;
	input(event: InputEvent, ctx: ExtensionContext): { handled: true } | undefined;
	flip(): void;
	close(): void;
};

/** The private OMP composer changes audience only after a local operator action.
 * Relay traffic is display output; it never becomes an OMP input event. */
export function meetingChat(pi: ExtensionAPI, ctx: ExtensionCommandContext, room: Meeting, discussion: Discussion): Chat {
	const { ui } = ctx;
	const session = ctx.sessionManager.getSessionId();
	let inline: Inline | undefined;
	let active = false;
	let aside = false;
	let dialog = false;
	let unlisten: (() => void) | undefined;
	function refresh() {
		if (!active) return;
		// The chat shows private lines too, so nothing stays unread while it is open.
		discussion.readPrivate?.();
		inline!.update(room.view, { aside, enabled: discussion.enabled, timeline: discussion.timeline, privateLines: discussion.privateLines,
			activity: discussion.activity, whispering: discussion.whispering, lost: !!room.host && room.connections.some(p => p.state === "lost") });
	}
	function flip() {
		if (!active || dialog || room.view.phase !== "live") return;
		if (ui.getEditorText().trim()) return ui.notify("Send or clear this draft before you change who gets it.", "info");
		if (!aside && !discussion.native && !ctx.runEphemeralTurn) return ui.notify("Private replies need OMP side turns.", "warning");
		aside = !aside;
		refresh();
	}
	function back() {
		active = false;
		aside = false;
		unlisten?.();
		unlisten = undefined;
		inline?.hide();
	}
	return {
		get active() { return active; },
		get aside() { return aside; },
		enter() {
			if (!ctx.isIdle() || ctx.hasPendingMessages() || ctx.getPendingToolApprovals().length || ui.getEditorText().trim()) {
				throw new InputError("Finish the current turn and clear your draft before entering the room.");
			}
			if (active || room.view.phase !== "live" || ctx.sessionManager.getSessionId() !== session) return;
			inline ??= createInline(pi, ctx);
			// Scope the key to the live room: do not take F8 from voice recording in normal OMP.
			unlisten = ui.onTerminalInput(data => {
				if (!active || dialog || !/^\x1b\[(?:19(?:;(?:1|65|129|193))?~|57371(?:;1)?u)$/.test(data)) return;
				flip();
				return { consume: true };
			});
			active = true;
			try { refresh(); } catch (e) { back(); throw e; }
		},
		back,
		update(menuOpen) { dialog = menuOpen; refresh(); },
		input(event, source) {
			if (!active || event.source !== "interactive" || source.agent.kind !== "main" || source.mode !== "tui" ||
				source.sessionManager.getSessionId() !== session || /^\s*(?:[\/!]|\$\$?\s|[-=]>)/.test(event.text)) return;
			try {
				if (dialog || (!discussion.native && !source.isIdle()) || source.getPendingToolApprovals().length || event.images?.length) {
					throw new InputError("Not sent. Use plain text in the room after the current action finishes.");
				}
				if (!event.text.trim()) return { handled: true };
				if (aside) discussion.whisper(event.text);
				else room.say("human", event.text);
			} catch (error) {
				// Never let an error in the UI submit a room message as a normal OMP prompt.
				try {
					if (!ui.getEditorText()) ui.setEditorText(event.text);
					ui.notify(error instanceof InputError ? error.message : "Not sent. Check the room with /meet.", "warning");
				} catch {}
			}
			return { handled: true };
		},
		flip,
		close() {
			back();
			inline?.close();
			inline = undefined;
		},
	};
}
