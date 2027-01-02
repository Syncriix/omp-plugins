import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let activeProfile: (() => string | undefined) | undefined;

/**
 * Takes the profile from OMP's own function from now on, which returns undefined for the default one. A `.env` file can
 * change the variables after OMP has selected its profile. Without this function, as in an exporter, they decide.
 */
export function followProfile(getActiveProfile: (() => string | undefined) | undefined): void {
	activeProfile = getActiveProfile;
}

/** The named OMP profile in use, or "" for the default one. OMP refuses an invalid name, but this is not checked here. */
export function selectedProfile(): string {
	// As in OMP, an empty OMP_PROFILE selects the default profile, whatever the older PI_PROFILE says.
	const name = (activeProfile ? activeProfile() : process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim();
	return name && name !== "default" ? name : "";
}

/** OMP's full-text index of this profile, as OMP spells the path. `agentDir` is what OMP's `getAgentDir()` returns. */
export function voiceIndexPath(agentDir: string): string {
	return join(dataDirectory(agentDir), "transcripts.db");
}

/** The directory with one folder of saved chats per project, spelled as OMP's `getSessionsDir()` spells it. */
export function voiceSessionsRoot(agentDir: string): string {
	return join(dataDirectory(agentDir), "sessions");
}

/**
 * OMP does not tell extensions these paths, so this is its own rule: a profile in its default place keeps its data in
 * `$XDG_DATA_HOME/omp` once that has a directory for the profile. Any other agent directory holds its own data.
 */
function dataDirectory(agentDir: string): string {
	const data = process.env.XDG_DATA_HOME;
	const name = selectedProfile();
	const profile = name ? join("profiles", name) : "";
	if (data && agentDir === join(homedir(), process.env.PI_CONFIG_DIR || ".omp", profile, "agent")) {
		const moved = join(data, "omp", profile);
		if (existsSync(moved)) return moved;
	}
	return agentDir;
}
