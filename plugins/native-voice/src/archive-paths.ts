import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
	// OMP sets both variables when it changes the profile. An empty one selects the default profile.
	const name = (process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim();
	const profile = name && name !== "default" ? join("profiles", name) : "";
	if (data && agentDir === join(homedir(), process.env.PI_CONFIG_DIR || ".omp", profile, "agent")) {
		const moved = join(data, "omp", profile);
		if (existsSync(moved)) return moved;
	}
	return agentDir;
}
