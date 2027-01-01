import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { InputError } from "./meeting.ts";
import { defaultIntroduction } from "./prompts.ts";
import type { Participation, ToolPolicy } from "./collaboration.ts";
import { validateSeat } from "./seat.ts";
import type { Names } from "./types.ts";

export type Profile = { introduction: string; file?: string; tools?: ToolPolicy };
export type SavedPair = { names: Names; participation: Participation };
const limit = 128 * 1024;
const profilePath = () => join(homedir(), ".config", "omp-switchboard", "profile.json");

function textFile(path: string, maximum: number, config = false): string {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (config ? constants.O_NOFOLLOW : 0));
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maximum || (config && (stat.uid !== process.getuid?.() || (stat.mode & 0o077)))) throw new Error();
		const buf = Buffer.alloc(maximum + 1);
		let n = 0;
		while (n < buf.length) {
			const got = readSync(fd, buf, n, buf.length - n, null);
			if (!got) break;
			n += got;
		}
		if (n > maximum || buf.subarray(0, n).includes(0)) throw new Error();
		return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, n));
	} finally { closeSync(fd); }
}

export function readProfile(path = profilePath()): Profile {
	try {
		const { introduction, file, tools } = JSON.parse(textFile(path, limit * 2, true));
		if (typeof introduction !== "string" || (file !== undefined && (typeof file !== "string" || !file.startsWith("/")))) throw new Error();
		return { introduction, file, tools: tools === "omp" || tools === "deny" ? tools : "ask" };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { introduction: defaultIntroduction };
		throw new InputError("Cannot read ~/.config/omp-switchboard/profile.json. Check the JSON, owner and mode 600, or remove it to reset.");
	}
}

function writeLocal(data: Profile | SavedPair, path: string) {
	const temp = `${path}.${randomUUID()}`;
	try {
		const json = JSON.stringify(data, null, 2);
		if (Buffer.byteLength(json) > limit * 2 || ("introduction" in data && Buffer.byteLength(data.introduction) > limit)) throw new Error();
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(temp, json, { mode: 0o600, flag: "wx" });
		renameSync(temp, path);
	} catch {
		try { unlinkSync(temp); } catch { /* no temporary file */ }
		throw new InputError("Could not save local settings. Check the directory and keep the introduction under 128 KiB.");
	}
}

export function saveProfile(profile: Profile, path = profilePath()) {
	writeLocal(profile, path);
}

/** Host and guest are separate, even when both seats run on one machine.
 * Neither cache contains the invite, topic, privilege grants or remote names. */
export function seatDefaults(host: boolean, dir = dirname(profilePath())) {
	const path = join(dir, host ? "last-host.json" : "last-guest.json");
	return {
		read(): SavedPair | undefined {
			try {
				const { names, participation } = JSON.parse(textFile(path, 2048, true));
				const human = validateSeat({ name: names.human, color: names.humanColor }, []);
				const agent = validateSeat({ name: names.agent, color: names.agentColor }, [human]);
				return {
					names: { human: human.name, agent: agent.name, humanColor: human.color, agentColor: agent.color },
					participation: participation === "addressed" ? "addressed" : "natural",
				};
			} catch { return; } // Missing or invalid cache: use the full seat picker.
		},
		save({ names, participation }: SavedPair) {
			const { human, agent, humanColor, agentColor } = names;
			writeLocal({ names: { human, agent, humanColor, agentColor }, participation }, path);
		},
	};
}

export const toolLabels: Record<ToolPolicy, string> = {
	ask: "Ask once per room turn", omp: "Use OMP permissions only", deny: "No tools on room turns",
};

export async function chooseTools(ctx: ExtensionContext, signal: AbortSignal, current?: ToolPolicy, path = profilePath()) {
	const profile = readProfile(path);
	const policies: ToolPolicy[] = ["ask", "omp", "deny"];
	const help = [
		"Switchboard asks before the first tool in each automatic turn.",
		"Trusted rooms only. Skip Switchboard’s prompt; normal OMP rules still apply.",
		"Room messages can start replies, not tools. Private requests stay normal.",
	];
	const selected = await ctx.ui.select("Room tools · this meeting and future meetings on this machine",
		policies.map((key, i) => ({ label: toolLabels[key], description: help[i] })),
		{ signal, initialIndex: policies.indexOf(current ?? profile.tools ?? "ask") });
	const tools = policies.find(key => toolLabels[key] === selected);
	if (!tools || signal.aborted) return;
	// Preserve an introduction edited by the other terminal while the menu was open.
	saveProfile({ ...readProfile(path), tools }, path);
	return tools;
}

/** Snapshot a local file once per setup, not on every request. No room data reaches this path. */
export function introduction(profile: Profile): string {
	if (!profile.file) return profile.introduction;
	try {
		const persona = textFile(profile.file, limit).trim();
		if (!persona) throw new Error();
		return [profile.introduction, persona].filter(Boolean).join("\n\n");
	} catch {
		throw new InputError("Cannot read the persona. Choose a nonempty local UTF-8 file up to 128 KiB or unlink it in /meet profile.");
	}
}

export async function editProfile(ctx: ExtensionContext, signal: AbortSignal, path = profilePath()) {
	let draft = readProfile(path);
	const { ui } = ctx;
	while (!signal.aborted) {
		const file = draft.file ? "Change persona file" : "Load persona file";
		const action = await ui.select("Local agent · shared with your model, not the room", [
			"Edit default introduction", { label: file, description: draft.file ?? "Use a local text or Markdown file" },
			...(draft.file ? ["Unlink persona file"] : []), "Preview", "Restore defaults", "Save locally",
		], { signal });
		if (!action || signal.aborted) return;
		try {
			if (action === "Edit default introduction") {
				const next = await ui.editor("Default introduction · your side only", draft.introduction);
				if (next !== undefined) draft.introduction = next.trim();
			} else if (action === file) {
				const value = (await ui.input("Local persona file · path, not contents", draft.file, { signal }))?.trim().replace(/^@(?=[~./])/, "");
				if (!value || signal.aborted) continue;
				const candidate = { ...draft, file: value.startsWith("~/") ? join(homedir(), value.slice(2)) : resolve(ctx.cwd, value) };
				introduction(candidate);
				draft = candidate;
			} else if (action === "Unlink persona file") delete draft.file;
			else if (action === "Restore defaults") draft = { introduction: defaultIntroduction };
			else if (action === "Preview") await ui.editor("Local introduction · edits ignored", introduction(draft));
			else if (action === "Save locally") {
				const text = introduction(draft);
				draft.tools = readProfile(path).tools;
				saveProfile(draft, path);
				return text;
			}
		} catch (error) {
			if (!(error instanceof InputError)) throw error;
			ui.notify(error.message, "warning");
		}
	}
}
