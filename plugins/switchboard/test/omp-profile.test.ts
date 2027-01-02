import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Dial } from "../src/channel.ts";
import { chooseTools, editProfile, introduction, readProfile, saveProfile, seatDefaults, settingsDir, toolLabels, type SavedPair } from "../src/profile.ts";
import { defaultIntroduction } from "../src/prompts.ts";
import { registerSwitchboard } from "../src/switchboard.ts";
import { config, loopback } from "./loopback.ts";

const environment = Object.fromEntries(["HOME", "OMP_PROFILE", "PI_PROFILE"].map(name => [name, process.env[name]]));
let home: string;
let base: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "switchboard-omp-profile-"));
	base = join(home, ".config", "omp-switchboard");
	use();
	process.env.HOME = home;
});
afterEach(() => {
	for (const [name, value] of Object.entries(environment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(home, { recursive: true, force: true });
});

function use(omp?: string, pi?: string) {
	for (const [name, value] of [["OMP_PROFILE", omp], ["PI_PROFILE", pi]] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}
const pair = (human: string, agent: string): SavedPair =>
	({ names: { human, humanColor: "mint", agent, agentColor: "ice" }, participation: "addressed" });
/** Every file below the settings directory with its content. */
const files = () => Object.fromEntries(readdirSync(base, { recursive: true, encoding: "utf8" }).sort()
	.filter(name => statSync(join(base, name)).isFile()).map(name => [name, readFileSync(join(base, name), "utf8")]));

/** The files of an operator who never used a named profile, as Switchboard 0.2.0 wrote them. */
function legacy() {
	mkdirSync(base, { recursive: true, mode: 0o700 });
	writeFileSync(join(home, "persona.md"), "Default persona");
	const save = (name: string, data: unknown) => writeFileSync(join(base, name), JSON.stringify(data), { mode: 0o600 });
	save("profile.json", { introduction: "Default introduction", file: join(home, "persona.md"), tools: "omp" });
	save("last-host.json", pair("North", "Aster"));
	save("last-guest.json", pair("South", "Lily"));
	save("host.json", config);
	return files();
}

test("the default profile keeps the existing directory, however it is selected", () => {
	const before = legacy();
	for (const [omp, pi] of [[], ["default"], [""], ["  "], ["", "work"], ["default", "work"], [undefined, "default"], [undefined, ""]]) {
		use(omp, pi);
		assert.equal(settingsDir(), base);
		assert.equal(introduction(readProfile()), "Default introduction\n\nDefault persona");
		assert.equal(seatDefaults(true).read()?.names.human, "North");
		assert.equal(seatDefaults(false).read()?.names.human, "South");
	}
	assert.deepEqual(files(), before);
});

test("a named profile follows OMP's variables and prefers OMP's own answer to them", () => {
	const work = join(base, "profiles", "work");
	for (const [omp, pi] of [["work"], [" work "], ["work", "home"], [undefined, "work"]]) {
		use(omp, pi);
		assert.equal(settingsDir(), work);
	}
	// An .env file can add a variable after OMP chose the profile.
	use(undefined, "stray");
	assert.equal(settingsDir(() => undefined), base);
	assert.equal(settingsDir(() => "work"), work);
	for (const name of ["a", "7", "team.a_b-c", "x".repeat(64)]) {
		use(name);
		assert.equal(settingsDir(), join(base, "profiles", name));
	}
});

test("a named profile starts without the default identity and never changes it", async () => {
	const before = legacy();
	use("work");
	assert.deepEqual(readProfile(), { introduction: defaultIntroduction });
	assert.equal(seatDefaults(true).read(), undefined);
	assert.equal(seatDefaults(false).read(), undefined);
	assert.deepEqual(files(), before, "reading creates nothing");

	writeFileSync(join(home, "work.md"), "Work persona");
	const choices = ["Edit default introduction", "Load persona file", "Save locally", toolLabels.deny];
	const titles: string[] = [];
	const ctx = { cwd: home, ui: {
		async select(title: string) { titles.push(title); return choices.shift(); },
		editor: async () => "Work introduction", input: async () => "~/work.md",
	} } as unknown as ExtensionContext;
	const { signal } = new AbortController();
	assert.equal(await editProfile(ctx, signal), "Work introduction\n\nWork persona");
	assert.equal(await chooseTools(ctx, signal), "deny");
	assert.match(titles.at(-1)!, /in this OMP profile$/);
	seatDefaults(true).save(pair("Mira", "Pip"));
	seatDefaults(false).save(pair("Jonas", "Kit"));

	const work = join(base, "profiles", "work");
	assert.deepEqual(readdirSync(work).sort(), ["last-guest.json", "last-host.json", "profile.json"]);
	for (const path of [dirname(work), work]) assert.equal(statSync(path).mode & 0o777, 0o700);
	assert.deepEqual(readProfile(), { introduction: "Work introduction", file: join(home, "work.md"), tools: "deny" });
	assert.deepEqual([seatDefaults(true).read(), seatDefaults(false).read()], [pair("Mira", "Pip"), pair("Jonas", "Kit")]);
	const now = files();
	for (const [name, text] of Object.entries(before)) assert.equal(now[name], text, name);

	use("home");
	assert.deepEqual(readProfile(), { introduction: defaultIntroduction });
	assert.equal(seatDefaults(true).read(), undefined);
	use();
	assert.equal(introduction(readProfile()), "Default introduction\n\nDefault persona");
	assert.deepEqual(seatDefaults(true).read(), pair("North", "Aster"));
});

test("damaged files of a named profile are reported under their own path, not replaced by the default ones", () => {
	legacy();
	use("work");
	const work = join(base, "profiles", "work");
	mkdirSync(work, { recursive: true });
	for (const name of ["profile.json", "last-host.json"]) writeFileSync(join(work, name), "{", { mode: 0o600 });
	assert.throws(() => readProfile(), /Cannot read ~\/\.config\/omp-switchboard\/profiles\/work\/profile\.json\./);
	assert.equal(seatDefaults(true).read(), undefined);
	rmSync(work, { recursive: true });
	writeFileSync(work, "not a directory");
	assert.throws(() => saveProfile({ introduction: "Work" }), /Could not save ~\/\.config\/omp-switchboard\/profiles\/work\/profile\.json\./);

	use();
	writeFileSync(join(base, "profile.json"), "{");
	assert.throws(() => readProfile(), /Cannot read ~\/\.config\/omp-switchboard\/profile\.json\./);
});

test("an unusable profile name stops before any saved identity is read or written", () => {
	const before = legacy();
	for (const name of ["..", ".", "../..", "../../default", "work/../..", "/etc", "a/b", "a\\b", "work\0", "work\nhome", "Work", "work.", "-work", "x".repeat(65)]) {
		// process.env ends a value at NUL, so OMP's own answer stands in for the variable.
		for (const activeProfile of [() => name, ...(name.includes("\0") ? [] : [undefined])]) {
			use(activeProfile ? undefined : name, "work");
			assert.throws(() => settingsDir(activeProfile), /not valid/, JSON.stringify(name));
		}
		if (name.includes("\0")) continue;
		for (const action of [() => readProfile(), () => saveProfile({ introduction: "Lost" }), () => seatDefaults(true), () => seatDefaults(false)]) {
			assert.throws(action, /not valid/, JSON.stringify(name));
		}
	}
	assert.deepEqual(files(), before);
});

/** The interactive main agent with scripted dialogs and the real settings and relay files. */
function operator({ dial, flush }: { dial: Dial; flush(): void }) {
	const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
	const hooks = new Map<string, Function[]>();
	const answers: string[] = [];
	const seen: string[] = [];
	const invites: string[] = [];
	const ask = async (title: string, options: (string | { label: string })[] = []) => {
		seen.push(title, ...options.map(option => typeof option === "string" ? option : option.label));
		return answers.shift();
	};
	const ctx = {
		hasUI: true, mode: "tui", agent: { kind: "main" }, cwd: home, isIdle: () => true,
		sessionManager: { getSessionId: () => "session" },
		ui: {
			select: ask, input: (title: string) => ask(title), editor: (title: string) => ask(title), confirm: async () => true,
			notify(message: string) { seen.push(message); }, setWidget() {}, onTerminalInput: () => () => {},
		},
	};
	registerSwitchboard({
		registerAssistantTextRenderer() {}, registerMessageRenderer() {}, registerShortcut() {}, sendMessage() {},
		on(name: string, hook: Function) { hooks.set(name, [...hooks.get(name) ?? [], hook]); },
		registerCommand(name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) { commands.set(name, command); },
	} as unknown as ExtensionAPI, dial, undefined, async () => undefined, async invite => !!invites.push(invite));
	return {
		seen, invites,
		async meet(args: string, ...script: string[]) {
			answers.push(...script);
			await commands.get("meet")!.handler(args, ctx);
			assert.deepEqual(answers, [], "every scripted dialog opened");
			flush();
		},
		/** What the plugin adds to the system prompt of the main agent. */
		get prompt(): string {
			return hooks.get("before_agent_start")!.map(hook => hook({ prompt: "Hi", systemPrompt: [] }, ctx)?.systemPrompt?.join("\n") ?? "").join("\n");
		},
	};
}

test("a named profile hosts through the shared relay with its own seats and introduction", async () => {
	const before = legacy();
	const identity = /North|Aster|South|Lily|Default (introduction|persona)/;
	use("work");
	saveProfile({ introduction: "Work introduction" });
	const wire = loopback();
	const host = operator(wire);
	await host.meet("host", "Mira", "Name my agent", "Pip", "Start and copy invite");
	assert.equal(wire.hosts.size, 1, "host.json in the parent directory opened the relay");
	assert.doesNotMatch(host.seen.join("\n"), identity);

	// The default profile joins at once with the guest pair it had.
	use();
	const guest = operator(wire);
	await guest.meet("join", host.invites[0]);
	use("work");
	await host.meet("", "Admit and start");
	assert.match(host.prompt, /You are "Pip"\. Your human is "Mira"\.\n\nWork introduction\n/);
	assert.doesNotMatch(host.prompt, identity);
	assert.match(guest.prompt, /You are "Lily"\. Your human is "South"\.\n\nDefault introduction\n\nDefault persona\n/);
	assert.doesNotMatch(guest.prompt, /Mira|Pip|Work/);

	await host.meet("leave");
	host.seen.length = 0;
	await host.meet("");
	assert.ok(host.seen.includes("Start as Mira & Pip"));
	assert.ok(host.seen.includes("Join a meeting"), "no guest pair is offered from another profile");
	assert.doesNotMatch(host.seen.join("\n"), identity);
	const work = join("profiles", "work");
	assert.deepEqual(files(), { ...before, [join(work, "last-host.json")]: files()[join(work, "last-host.json")],
		[join(work, "profile.json")]: files()[join(work, "profile.json")] }, "only the two files of this profile are new");
});

test("with an unusable profile name /meet explains the problem and opens no meeting", async () => {
	const before = legacy();
	use("../..");
	const wire = loopback();
	const host = operator(wire);
	for (const action of ["", "host", "join", "create", "profile", "tools"]) {
		await host.meet(action);
		assert.match(host.seen.pop()!, /profile name in OMP_PROFILE or PI_PROFILE is not valid/, action);
		assert.deepEqual(host.seen, [], action);
	}
	assert.equal(wire.routes.length, 0);
	assert.deepEqual(files(), before);
});
