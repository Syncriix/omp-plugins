import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { archivePath } from "../src/archive.ts";
import { followProfile, voiceIndexPath, voiceSessionsRoot } from "../src/archive-paths.ts";

const environment = Object.fromEntries(["XDG_DATA_HOME", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE"]
	.map(name => [name, process.env[name]]));
let temp: string;
let config: string;
let data: string;

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "native-voice-paths-"));
	config = join(temp, "config");
	data = join(temp, "data");
	for (const name of Object.keys(environment)) delete process.env[name];
	process.env.XDG_DATA_HOME = data;
	// OMP takes this name relative to the home directory, so nothing in the real one is looked at.
	process.env.PI_CONFIG_DIR = relative(homedir(), config);
});

afterEach(() => {
	followProfile(undefined);
	for (const [name, value] of Object.entries(environment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(temp, { recursive: true, force: true });
});

function assertData(agentDir: string, directory: string) {
	assert.equal(voiceIndexPath(agentDir), join(directory, "transcripts.db"));
	assert.equal(voiceSessionsRoot(agentDir), join(directory, "sessions"));
}

test("the default profile moves to the data directory once that has a folder for OMP", () => {
	const agent = join(config, "agent");
	assertData(agent, agent);
	mkdirSync(join(data, "omp"), { recursive: true });
	assertData(agent, join(data, "omp"));
	delete process.env.XDG_DATA_HOME;
	assertData(agent, agent);
});

test("a named profile moves only once the data directory has a folder for that profile", () => {
	const agent = join(config, "profiles", "work", "agent");
	const moved = join(data, "omp", "profiles", "work");
	process.env.OMP_PROFILE = "work";
	mkdirSync(join(data, "omp"), { recursive: true });
	assertData(agent, agent);
	mkdirSync(moved, { recursive: true });
	assertData(agent, moved);

	delete process.env.OMP_PROFILE;
	process.env.PI_PROFILE = "work";
	assertData(agent, moved);
	// An empty name selects the default profile, whatever the older variable says.
	process.env.OMP_PROFILE = "";
	assertData(join(config, "agent"), join(data, "omp"));
});

test("any other agent directory holds its own data", () => {
	mkdirSync(join(data, "omp", "profiles", "work"), { recursive: true });
	for (const agent of [join(temp, "agent"), join(config, "other"), join(config, "profiles", "work", "agent")]) {
		assertData(agent, agent);
	}
});

test("OMP's own profile decides for the index and the recordings, whatever the variables say", () => {
	const voice = join(data, "omp-native-voice");
	const moved = join(data, "omp");
	for (const name of ["work", "other"]) mkdirSync(join(moved, "profiles", name), { recursive: true });
	let active: string | undefined;
	followProfile(() => active);
	for (const [omp, pi] of [["other", "other"], [undefined, "other"], ["", "other"], ["../other", undefined]]) {
		for (const [name, value] of [["OMP_PROFILE", omp], ["PI_PROFILE", pi]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		// Undefined is the default profile, not a missing answer.
		active = undefined;
		assert.equal(archivePath(), voice);
		assertData(join(config, "agent"), moved);
		active = "work";
		assert.equal(archivePath(), join(voice, "profiles", "work"));
		assertData(join(config, "profiles", "work", "agent"), join(moved, "profiles", "work"));
	}
	active = "../work";
	assert.throws(() => archivePath(), /Invalid OMP profile/);
	// Without that function, the variables decide again.
	followProfile(undefined);
	process.env.OMP_PROFILE = "other";
	assert.equal(archivePath(), join(voice, "profiles", "other"));
});
