import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer, type Server } from "node:net";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import upstreamCheck from "../src/upstream-check.ts";

// Keep the developer's git settings, proxies and any surrounding repository out of the tests.
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT"]) {
	delete process.env[name];
}
Object.assign(process.env, {
	GIT_CONFIG_GLOBAL: devNull,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CEILING_DIRECTORIES: tmpdir(),
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
	no_proxy: "127.0.0.1",
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function commit(dir: string, name: string): void {
	writeFileSync(join(dir, `${name}.txt`), `${name}\n`);
	git(dir, "add", "--all");
	git(dir, "commit", "--quiet", "--message", name);
}

function push(dir: string, remote = "origin", branch = "main"): void {
	git(dir, "push", "--quiet", remote, `HEAD:refs/heads/${branch}`);
}

/** A bare remote, a colleague's clone that pushes to it, and the checkout OMP starts in. */
function setup(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "omp-upstream-check-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const remote = join(root, "remote.git");
	const colleague = join(root, "colleague");
	const local = join(root, "local");
	git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
	git(root, "clone", "--quiet", remote, colleague);
	commit(colleague, "base");
	push(colleague);
	git(root, "clone", "--quiet", remote, local);
	return { root, remote, colleague, local };
}

function setEnv(t: TestContext, name: string, value: string): void {
	const previous = process.env[name];
	process.env[name] = value;
	t.after(() => {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	});
}

function writeScript(path: string, body: string): string {
	writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return path;
}

/** Runs `server` on a free local port until the test ends; returns the URL of a repository on it. */
async function serve(t: TestContext, server: Server, user = ""): Promise<string> {
	await once(server.listen(0, "127.0.0.1"), "listening");
	t.after(() => server.close());
	const { port } = server.address() as AddressInfo;
	return `http://${user}127.0.0.1:${port}/repo.git`;
}

/** Points `dir` at a remote that accepts connections and never answers. */
async function silenceRemote(t: TestContext, dir: string) {
	const connected = Promise.withResolvers<void>();
	const disconnected = Promise.withResolvers<void>();
	const server = createServer(socket => {
		connected.resolve();
		socket.on("error", () => {});
		socket.on("close", () => disconnected.resolve());
		socket.resume();
	});
	git(dir, "remote", "set-url", "origin", await serve(t, server));
	return { connected: connected.promise, disconnected: disconnected.promise };
}

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

/**
 * Loads the extension for a session in `cwd`. `shown` is what the user sees of it.
 * Await each `emit` before the next: OMP too waits for a handler before it sends the extension another event.
 */
function load(cwd: string, options: { mode?: string; kind?: string; timeoutMs?: number; locationEvents?: boolean } = {}) {
	const { mode = "tui", kind = "main", timeoutMs, locationEvents = true } = options;
	const listeners = new Set<() => void>();
	const transcript: string[] = [];
	const widgets = new Map<string, readonly string[]>();
	const handlers = new Map<string, Handler>();
	const pi = { setLabel() {}, on: (event: string, handler: Handler) => handlers.set(event, handler) };
	upstreamCheck(pi as never, timeoutMs);
	const ctx = {
		sessionManager: {
			getCwd: () => cwd,
			onLocationChanged: locationEvents ? (listener: () => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			} : undefined,
		},
		mode,
		agent: { kind },
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			notify: (message: string) => transcript.push(message),
			setWidget: (key: string, lines: readonly string[] | undefined) => {
				if (lines) widgets.set(key, lines);
				else widgets.delete(key);
			},
		},
	};
	const emit = async (type: string, fields: object = {}, context: { cwd?: string } = {}) => {
		if (context.cwd !== undefined) cwd = context.cwd;
		// Extension contexts are snapshots. Moving updates the manager, not the old ctx.cwd.
		await handlers.get(type)?.({ type, ...fields }, { ...ctx, cwd });
	};
	const move = (destination: string) => {
		cwd = destination;
		for (const listener of [...listeners]) listener();
	};
	const shown = () => [...transcript, ...[...widgets.values()].flat()];
	return { emit, move, shown, transcript, listeners };
}

/** Starts OMP in `cwd`, sends a first message and returns what the user was shown. */
async function start(cwd: string, options?: Parameters<typeof load>[1]) {
	const session = load(cwd, options);
	await session.emit("session_start");
	await session.emit("before_agent_start");
	return session.shown();
}

const BEFORE_WORK = "then run /new to reload the project instructions before you start work.";
const AFTER_UPDATE = "After updating it, run /new to reload the project instructions.";

const warning = (message: string) => [`upstream-check: ${message}`];
const behind = (state: string) => warning(`branch ${state}. Update it with git pull, ${BEFORE_WORK}`);
const DIVERGED = warning(
	`branch main is 1 commit behind origin/main and 1 commit ahead (diverged). Run git fetch and reconcile them, ${BEFORE_WORK}`,
);
const undetermined = (upstream: string) =>
	warning(`couldn't get the current state of ${upstream}. Branch main may be behind it. ${AFTER_UPDATE}`);
const unchecked = (problem: string) =>
	warning(`${problem}. This checkout may be behind its upstream. ${AFTER_UPDATE}`);

/** Everything a check could disturb. Symbolic refs are recorded by target. */
function snapshot(dir: string) {
	const refs = git(
		dir,
		"for-each-ref",
		"--format=%(refname) %(if)%(symref)%(then)%(symref)%(else)%(objectname)%(end)",
	);
	return {
		head: readFileSync(join(dir, ".git/HEAD"), "utf8"),
		index: readFileSync(join(dir, ".git/index"), "base64"),
		config: readFileSync(join(dir, ".git/config"), "utf8"),
		fetchHead: existsSync(join(dir, ".git/FETCH_HEAD")),
		files: Object.fromEntries(
			readdirSync(dir)
				.filter(name => name !== ".git")
				.map(name => [name, readFileSync(join(dir, name), "utf8")]),
		),
		refs: refs.split("\n"),
	};
}

test("warns with the number of commits pushed since the last fetch", async t => {
	const { colleague, local } = setup(t);
	commit(colleague, "one");
	commit(colleague, "two");
	push(colleague);
	const subdirectory = join(local, "src");
	mkdirSync(subdirectory);

	assert.deepEqual(await start(subdirectory), behind("main is 2 commits behind origin/main"));
});

test("follows the branch's own remote and upstream name", async t => {
	const { root, remote, colleague, local } = setup(t);
	const fork = join(root, "fork.git");
	git(root, "clone", "--quiet", "--bare", remote, fork);
	push(colleague, fork, "release/1.x");
	git(local, "remote", "add", "fork", fork);
	git(local, "fetch", "--quiet", "fork");
	git(local, "branch", "-m", "topic");
	git(local, "branch", "--quiet", "--set-upstream-to=fork/release/1.x");
	commit(colleague, "one");
	push(colleague, fork, "release/1.x");
	commit(colleague, "two");
	push(colleague);

	assert.deepEqual(await start(local), behind("topic is 1 commit behind fork/release/1.x"));
});

test("compares with an upstream that has no remote-tracking ref", async t => {
	const { root, remote, colleague } = setup(t);
	const single = join(root, "single");
	git(root, "clone", "--quiet", "--single-branch", remote, single);
	git(single, "branch", "-m", "topic");
	git(single, "push", "--quiet", "--set-upstream", "origin", "topic");
	commit(colleague, "one");
	push(colleague, "origin", "topic");

	assert.deepEqual(await start(single), behind("topic is 1 commit behind origin/topic"));
	git(single, "config", "branch.topic.remote", remote);
	assert.deepEqual(await start(single), behind("topic is 1 commit behind topic at its remote URL"));
});

test("compares with a local upstream branch without using the network", async t => {
	const { root, colleague, local } = setup(t);
	commit(colleague, "one");
	push(colleague);
	git(local, "fetch", "--quiet");
	git(local, "branch", "-m", "topic");
	git(local, "branch", "--no-track", "main", "origin/main");
	git(local, "branch", "--quiet", "--set-upstream-to=main");
	git(local, "remote", "set-url", "origin", join(root, "missing.git"));

	assert.deepEqual(await start(local), behind("topic is 1 commit behind main"));
});

test("tells apart branch names that differ only in trailing Unicode whitespace", async t => {
	const { root, remote, colleague } = setup(t);
	const name = "topic\u00a0";
	push(colleague, "origin", "topic");
	push(colleague, "origin", name);
	const spaced = join(root, "spaced");
	git(root, "clone", "--quiet", "--branch", name, remote, spaced);
	commit(colleague, "one");
	push(colleague, "origin", name);

	assert.deepEqual(await start(spaced), behind(`${name} is 1 commit behind origin/${name}`));
});

test("says nothing about a new remote until it has a branch", async t => {
	const { root, colleague } = setup(t);
	const remote = join(root, "new.git");
	const local = join(root, "new");
	const started = join(root, "started");
	git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
	git(root, "clone", "--quiet", remote, local);
	git(root, "clone", "--quiet", remote, started);
	commit(started, "mine");

	assert.deepEqual(await start(local), [], "no commits");
	assert.deepEqual(await start(started), [], "commits that are not pushed yet");
	push(colleague, remote);
	assert.deepEqual(await start(local), behind("main is 1 commit behind origin/main"));
});

test("claims no more than the history of a shallow clone can show", async t => {
	const { root, remote, colleague } = setup(t);
	commit(colleague, "one");
	push(colleague);
	const clone = (name: string) => {
		const dir = join(root, name);
		git(root, "clone", "--quiet", "--depth=1", pathToFileURL(remote).href, dir);
		return dir;
	};
	const rewound = clone("rewound");
	const linear = clone("linear");
	const diverged = clone("diverged");
	const merged = clone("merged");

	// The branch is only ahead now, but the clone does not know that "base" is the parent of "one".
	git(colleague, "push", "--quiet", "--force", "origin", "HEAD~1:refs/heads/main");
	assert.deepEqual(
		await start(rewound),
		warning(
			"this shallow clone lacks the history that would show whether branch main is behind origin/main. Run git fetch --unshallow, then run /new to check again.",
		),
	);
	git(rewound, "fetch", "--quiet", "--unshallow");
	assert.deepEqual(await start(rewound), []);

	commit(colleague, "two");
	push(colleague);
	commit(diverged, "mine");
	assert.deepEqual(await start(linear), behind("main is 1 commit behind origin/main"));
	assert.deepEqual(await start(diverged), DIVERGED);

	// Merging a branch that forked before "one" makes "base" look like a missing commit, so no number is right.
	git(colleague, "checkout", "--quiet", "-b", "side", "HEAD~2");
	commit(colleague, "side");
	git(colleague, "checkout", "--quiet", "-");
	git(colleague, "merge", "--quiet", "--no-edit", "side");
	push(colleague);
	assert.deepEqual(await start(merged), behind("main is behind origin/main"));
});

test("says nothing when the branch is current or ahead", async t => {
	const { local } = setup(t);
	assert.deepEqual(await start(local), []);
	commit(local, "mine");
	assert.deepEqual(await start(local), []);
});

test("trusts the remote over an outdated remote-tracking ref", async t => {
	const { colleague, local } = setup(t);
	commit(colleague, "withdrawn");
	push(colleague);
	git(local, "fetch", "--quiet");
	git(colleague, "push", "--quiet", "--force", "origin", "HEAD~1:refs/heads/main");

	// `git status` says "behind by 1" here, but the remote no longer has that commit.
	assert.deepEqual(await start(local), []);
});

test("says nothing where there is no upstream to compare with", async t => {
	const { root, remote, colleague, local } = setup(t);
	git(colleague, "tag", "v0");
	git(colleague, "push", "--quiet", "origin", "v0");
	commit(colleague, "one");
	push(colleague);

	const plain = join(root, "plain");
	mkdirSync(plain);
	const unborn = join(root, "unborn");
	git(root, "init", "--quiet", unborn);
	const detached = join(root, "detached");
	git(root, "clone", "--quiet", "--branch", "v0", remote, detached);
	git(local, "branch", "--unset-upstream");

	const cases = { "no repository": plain, "no commits": unborn, "detached HEAD": detached, "no upstream": local };
	for (const [name, dir] of Object.entries(cases)) assert.deepEqual(await start(dir), [], name);
});

test("does not download anything for subagents or non-interactive sessions", async t => {
	const { colleague, local } = setup(t);
	commit(colleague, "one");
	push(colleague);

	for (const options of [{ kind: "sub" }, { mode: "rpc" }, { mode: "json" }, { mode: "print" }]) {
		const session = load(local, options);
		await session.emit("session_start");
		await session.emit("session_switch", { reason: "new" });
		assert.equal(session.listeners.size, 0);
		await session.emit("before_agent_start");
		assert.deepEqual(session.shown(), [], JSON.stringify(options));
	}
	assert.throws(() => git(local, "cat-file", "-e", git(colleague, "rev-parse", "HEAD")));
});

test("checks again on /new and keeps the warning when OMP clears the transcript", async t => {
	const { colleague, local } = setup(t);
	const session = load(local);
	await session.emit("session_start");
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), []);
	commit(colleague, "one");
	push(colleague);

	await session.emit("session_switch", { reason: "new" });
	await session.emit("before_agent_start");
	// Another extension can hold up /new, so OMP may clear the transcript long after the check is done.
	session.transcript.length = 0;
	assert.deepEqual(session.shown(), behind("main is 1 commit behind origin/main"));

	git(local, "pull", "--quiet");
	await session.emit("session_switch", { reason: "new" });
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), [], "updated");

	commit(colleague, "two");
	push(colleague);
	for (const reason of ["resume", "fork"]) {
		await session.emit("session_switch", { reason });
		await session.emit("before_agent_start");
		assert.deepEqual(session.shown(), [], reason);
	}
});

test("/move and /cd replace the warning even when every branch is named main", async t => {
	const a = setup(t);
	const b = setup(t);
	const c = setup(t);
	commit(a.colleague, "one");
	push(a.colleague);
	commit(c.colleague, "one");
	commit(c.colleague, "two");
	push(c.colleague);
	const before = snapshot(c.local);

	const session = load(a.local);
	await session.emit("session_start");
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), behind("main is 1 commit behind origin/main"));

	session.move(b.local);
	assert.deepEqual(session.shown(), [], "clear A immediately, before B answers");
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), [], "B is current");
	session.move(c.local);
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), behind("main is 2 commits behind origin/main"));
	assert.deepEqual(snapshot(c.local), before);
	session.move(c.root);
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), [], "outside Git");
});

for (const locationEvents of [true, false]) {
	const host = locationEvents ? "with location events" : "without location events";
	test(`a waiting turn follows rapid moves ${host}`, { timeout: 20_000 }, async t => {
		const a = setup(t);
		const b = setup(t);
		const { connected, disconnected } = await silenceRemote(t, a.local);
		commit(b.colleague, "one");
		push(b.colleague);
		const session = load(a.local, { locationEvents, timeoutMs: 2_000 });
		await session.emit("session_start");
		await connected;
		const turn = session.emit("before_agent_start");
		session.move(a.root);
		session.move(b.local);
		await turn;
		await disconnected;
		assert.deepEqual(session.shown(), behind("main is 1 commit behind origin/main"));
	});
}

test("a cancelled move or a file-only relocation keeps the result; /new replaces the listener", async t => {
	const { local, colleague } = setup(t);
	commit(colleague, "one");
	push(colleague);
	const session = load(local);
	await session.emit("session_start");
	await session.emit("session_switch", { reason: "new" });
	assert.equal(session.listeners.size, 1);
	await session.emit("before_agent_start");
	const previous = behind("main is 1 commit behind origin/main");
	assert.deepEqual(session.shown(), previous);

	// A failed or cancelled command does not change the cwd. Even a session-file
	// notification in that directory must not clear the widget or contact Git again.
	commit(colleague, "two");
	push(colleague);
	session.move(local);
	assert.deepEqual(session.shown(), previous);
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), previous);
	await session.emit("session_shutdown");
	assert.equal(session.listeners.size, 0);
});

test("without location notifications the next turn checks the new directory", async t => {
	const { root, colleague, local } = setup(t);
	commit(colleague, "one");
	push(colleague);
	const session = load(root, { locationEvents: false });
	await session.emit("session_start");
	session.move(local);
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), behind("main is 1 commit behind origin/main"));
	session.move(root);
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), []);
});

test("a new session replaces a check that is still running", { timeout: 20_000 }, async t => {
	const { remote, colleague, local } = setup(t);
	commit(colleague, "one");
	push(colleague);
	const { connected, disconnected } = await silenceRemote(t, local);

	const session = load(local);
	await session.emit("session_start");
	await connected;
	git(local, "remote", "set-url", "origin", remote);
	await session.emit("session_switch", { reason: "new" });
	await session.emit("before_agent_start");
	await disconnected;
	assert.deepEqual(session.shown(), behind("main is 1 commit behind origin/main"));
});

test("resuming a session drops a running check only if the directory changes", { timeout: 20_000 }, async t => {
	const { root, local } = setup(t);
	const { connected, disconnected } = await silenceRemote(t, local);

	const moved = load(local);
	await moved.emit("session_start");
	await connected;
	await moved.emit("session_switch", { reason: "resume" }, { cwd: root });
	await disconnected;
	await moved.emit("before_agent_start");
	assert.deepEqual(moved.shown(), []);

	const stayed = load(local, { timeoutMs: 2_000 });
	await stayed.emit("session_start");
	await stayed.emit("session_switch", { reason: "resume" });
	await stayed.emit("before_agent_start");
	assert.deepEqual(stayed.shown(), undetermined("origin/main in time"));
});

test("sessions that start together all get the answer", async t => {
	const { colleague, local } = setup(t);
	commit(colleague, "one");
	push(colleague);

	const sessions = await Promise.all(Array.from({ length: 6 }, () => start(local)));
	for (const shown of sessions) assert.deepEqual(shown, behind("main is 1 commit behind origin/main"));
});

test("changes no ref, file or setting, whatever a plain fetch would do", async t => {
	const { colleague, local } = setup(t);
	// With these settings a plain `git fetch` also writes local branches and deletes local tags.
	git(local, "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/mirror/*");
	git(local, "config", "fetch.prune", "true");
	git(local, "config", "fetch.pruneTags", "true");
	git(local, "tag", "unpushed");
	commit(local, "mine");
	writeFileSync(join(local, "base.txt"), "staged\n");
	git(local, "add", "base.txt");
	writeFileSync(join(local, "base.txt"), "staged, then edited\n");
	writeFileSync(join(local, "notes.txt"), "untracked\n");
	commit(colleague, "theirs");
	git(colleague, "tag", "v1");
	git(colleague, "push", "--quiet", "origin", "v1");
	push(colleague, "origin", "feature");
	push(colleague);
	const before = snapshot(local);

	assert.deepEqual(await start(local), DIVERGED);
	assert.deepEqual(snapshot(local), before);
});

test("does not use bundles that are set up for the user's own fetches", async t => {
	const { root, colleague, local } = setup(t);
	commit(colleague, "one");
	push(colleague);
	const bundle = join(root, "one.bundle");
	git(colleague, "bundle", "create", "--quiet", bundle, "--branches");
	const list = join(root, "bundles");
	const settings = {
		"bundle.version": "1",
		"bundle.mode": "all",
		"bundle.heuristic": "creationToken",
		"bundle.one.uri": bundle,
		"bundle.one.creationToken": "1",
	};
	for (const [key, value] of Object.entries(settings)) git(root, "config", "--file", list, key, value);
	git(local, "config", "fetch.bundleURI", list);
	const before = snapshot(local);

	assert.deepEqual(await start(local), behind("main is 1 commit behind origin/main"));
	assert.deepEqual(snapshot(local), before);
	// The bundle itself works: a plain fetch does store it.
	git(local, "fetch", "--quiet");
	assert.match(git(local, "for-each-ref"), /refs\/bundles\//);
});

test("keeps unpushed commits where the tracking ref is the local branch itself", async t => {
	const cases = {
		"mirror refspec": ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"],
		"symbolic tracking ref": ["symbolic-ref", "refs/remotes/origin/main", "refs/heads/main"],
	};
	for (const [name, configure] of Object.entries(cases)) {
		const { colleague, local } = setup(t);
		git(local, ...configure);
		commit(local, "mine");
		commit(colleague, "theirs");
		push(colleague);
		const before = snapshot(local);

		assert.deepEqual(await start(local), DIVERGED, name);
		assert.deepEqual(snapshot(local), before, name);
	}
});

test("says that the upstream does not exist after its branch was deleted", async t => {
	const { colleague, local } = setup(t);
	push(colleague, "origin", "topic");
	git(local, "fetch", "--quiet");
	git(local, "branch", "-m", "topic");
	git(local, "branch", "--quiet", "--set-upstream-to=origin/topic");
	git(colleague, "push", "--quiet", "origin", "--delete", "topic");

	assert.deepEqual(
		await start(local),
		warning(
			"origin/topic, the upstream of branch topic, does not exist; it may have been deleted or renamed. Switch branches or set a new upstream before you start work.",
		),
	);
});

test("reports a repository that Git refuses to read, and a missing Git", async t => {
	const { root, local } = setup(t);
	// Git's own switch for testing its "dubious ownership" refusal.
	setEnv(t, "GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
	assert.deepEqual(await start(local), unchecked("Git can't read this repository; git status shows why"));
	setEnv(t, "PATH", join(root, "empty"));
	assert.deepEqual(await start(local), unchecked("couldn't run Git"));
});

test("reports a rejected login without a stale count, a prompt or the URL's token", async t => {
	const { root, colleague, local } = setup(t);
	commit(colleague, "one");
	push(colleague);
	// The old tracking ref already says "1 behind"; that number must not be reported.
	git(local, "fetch", "--quiet");

	const server = createHttpServer((_request, response) => {
		response.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' }).end();
	});
	const url = await serve(t, server, "hunter2@");
	t.after(() => server.closeAllConnections());
	const prompted = join(root, "prompted");
	git(local, "config", "core.askPass", writeScript(join(root, "askpass.sh"), `: > '${prompted}'`));

	git(local, "remote", "set-url", "origin", url);
	assert.deepEqual(await start(local), undetermined("origin/main"));
	git(local, "config", "branch.main.remote", url);
	assert.deepEqual(await start(local), undetermined("main at its remote URL"));
	assert.equal(existsSync(prompted), false);
});

test("reports a check that runs out of time before it knows the upstream", async t => {
	const { root, local } = setup(t);
	const bin = join(root, "bin");
	mkdirSync(bin);
	setEnv(t, "PATH", `${bin}${delimiter}${process.env.PATH}`);

	writeScript(join(bin, "git"), "exec sleep 30");
	assert.deepEqual(await start(local, { timeoutMs: 1_000 }), unchecked("couldn't read this checkout in time"));
	writeScript(join(bin, "git"), '[ "$1" = symbolic-ref ] && echo refs/heads/main || exec sleep 30');
	assert.deepEqual(await start(local, { timeoutMs: 1_000 }), undetermined("the upstream in time"));
});

test("only the first message waits for a remote that never answers", { timeout: 20_000 }, async t => {
	const { local } = setup(t);
	const { disconnected } = await silenceRemote(t, local);
	const session = load(local, { timeoutMs: 2_000 });

	// A handler that waits for the check would return with its warning already on screen.
	await session.emit("session_start");
	assert.deepEqual(session.shown(), [], "launch");
	await session.emit("session_switch", { reason: "new" });
	assert.deepEqual(session.shown(), [], "/new");
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), undetermined("origin/main in time"));
	await disconnected;
});

test("stops a helper that ignores the request to exit", { timeout: 20_000 }, async t => {
	const { root, local } = setup(t);
	const pidFile = join(root, "helper.pid");
	const ssh = writeScript(join(root, "ssh.sh"), `trap '' TERM\necho $$ > '${pidFile}'\nexec sleep 30`);
	git(local, "config", "core.sshCommand", ssh);
	git(local, "config", "ssh.variant", "ssh");
	git(local, "remote", "set-url", "origin", "ssh://127.0.0.1/repo.git");

	assert.deepEqual(await start(local, { timeoutMs: 2_000 }), undetermined("origin/main in time"));
	const pid = Number(readFileSync(pidFile, "utf8"));
	const isRunning = () => {
		try {
			return process.kill(pid, 0);
		} catch {
			return false;
		}
	};
	// The system may need a moment to clean up the killed process; an unstopped one runs into the test timeout.
	while (isRunning()) await sleep(20);
});

test("stops git without a warning when OMP quits during startup", { timeout: 20_000 }, async t => {
	const { local } = setup(t);
	const { connected, disconnected } = await silenceRemote(t, local);

	const session = load(local, { timeoutMs: 5_000 });
	await session.emit("session_start");
	await connected;
	await session.emit("session_shutdown");
	await disconnected;
	// OMP can still announce the session it was starting; a check would now end in a timeout warning.
	await session.emit("session_start");
	await session.emit("before_agent_start");
	assert.deepEqual(session.shown(), []);
});
