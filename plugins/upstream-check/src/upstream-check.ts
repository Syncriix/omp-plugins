/**
 * Upstream Check
 *
 * At interactive launch, on `/new` and when the session changes directory,
 * compares the current branch with its upstream. Warn before work starts on
 * old files or old project instructions.
 *
 * The upstream is whatever git has configured for the branch; no remote or
 * branch name is assumed. The comparison uses the commit that the remote reports
 * during the check, never the local copy in a remote-tracking ref such as
 * `origin/main`, which can be old. Missing commits are downloaded without
 * updating any ref: files, index, branches, tags and remote-tracking refs stay as
 * they are, and nothing is pulled. `git status` therefore still describes the
 * user's last fetch, and the warning names a command that fetches. It stays
 * above the input until the session or its working directory changes.
 *
 * Subagents and non-interactive runs are skipped. So are directories and
 * branches with nothing to compare: no repository, detached HEAD, no upstream,
 * or a remote without any branch yet. Anything else that prevents the comparison
 * is reported, but never in git's own words: those can contain the remote URL,
 * and with it a token.
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/** Limit for the whole check: the first message in this checkout waits for it. */
const TIMEOUT_MS = 10_000;

/** Time that git and its helpers get to exit by themselves once they are told to stop. */
const KILL_AFTER_MS = 500;

/** The warning is a widget because OMP clears the transcript, and any notice in it, at the end of `/new`. */
const WIDGET = "upstream-check";

/** Makes git, credential managers and ssh fail where they would ask for a login. */
const NO_PROMPTS = {
	GIT_TERMINAL_PROMPT: "0",
	// Set but empty: git then ignores core.askPass and SSH_ASKPASS too.
	GIT_ASKPASS: "",
	GCM_INTERACTIVE: "never",
	SSH_ASKPASS: "false",
	SSH_ASKPASS_REQUIRE: "force",
};

const POSIX = process.platform !== "win32";

/** How git reports an ordinary directory, as opposed to a repository it cannot use. */
const NOT_A_REPOSITORY = /^fatal: not a git repository \(or any/m;

const RELOAD = "run /new to reload the project instructions";
const UNCHECKED = `This checkout may be behind its upstream. After updating it, ${RELOAD}.`;

interface GitResult {
	/** Undefined when git could not be started or was stopped. */
	code?: number;
	stdout: string;
	/** Empty unless asked for. For decisions only: never show it. */
	stderr: string;
}

/** Runs git. When `signal` aborts, resolves once git and its helpers are gone. */
function runGit(cwd: string, args: string[], signal: AbortSignal, readErrors = false): Promise<GitResult> {
	if (signal.aborted) return Promise.resolve({ stdout: "", stderr: "" });
	const { promise, resolve } = Promise.withResolvers<GitResult>();
	const child = spawn("git", args, {
		cwd,
		// The C locale keeps error messages in English.
		env: { ...process.env, ...NO_PROMPTS, ...(readErrors ? { LC_ALL: "C" } : {}) },
		stdio: ["ignore", "pipe", readErrors ? "pipe" : "ignore"],
		// An own process group lets `stop` reach the ssh or https helper as well.
		detached: POSIX,
		windowsHide: true,
	});
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	const finish = (code?: number) => {
		signal.removeEventListener("abort", stop);
		resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
	};
	/** Signals git and its helpers; false when none are left. Signal 0 only asks. */
	const send = (name: NodeJS.Signals | 0): boolean => {
		try {
			return POSIX && child.pid ? process.kill(-child.pid, name) : child.kill(name);
		} catch {
			return false;
		}
	};
	const stop = async () => {
		// SIGTERM first: git removes its lock and temporary files on the way out.
		send("SIGTERM");
		// A helper can outlive git, so wait for the group and not for the child.
		const deadline = performance.now() + KILL_AFTER_MS;
		while (send(0) && performance.now() < deadline) await sleep(20);
		send("SIGKILL");
		finish();
	};
	signal.addEventListener("abort", stop, { once: true });
	child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
	child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
	child.on("error", () => finish());
	child.on("close", code => {
		if (!signal.aborted) finish(code ?? undefined);
	});
	return promise;
}

function formatCommits(count: number): string {
	return `${count} commit${count === 1 ? "" : "s"}`;
}

/** Names the upstream for the user. A remote can be configured as a URL or path, which is not shown. */
function formatUpstream(remote: string, source: string): string {
	const name = source.replace(/^refs\/heads\//, "");
	if (remote === ".") return name;
	return /^[./~]|[:@\\]/.test(remote) ? `${name} at its remote URL` : `${remote}/${name}`;
}

/** Compares the current branch with its upstream; resolves to what the user should know, if anything. */
async function inspect(cwd: string, signal: AbortSignal): Promise<string | undefined> {
	const git = (...args: string[]) => runGit(cwd, args, signal);

	const head = await runGit(cwd, ["symbolic-ref", "--quiet", "HEAD"], signal, true);
	// Exit code 1 means a detached HEAD.
	if (head.code === 1 || NOT_A_REPOSITORY.test(head.stderr)) return undefined;
	if (signal.aborted) return `couldn't read this checkout in time. ${UNCHECKED}`;
	if (head.code === undefined) return `couldn't run Git. ${UNCHECKED}`;
	if (head.code !== 0) return `Git can't read this repository; git status shows why. ${UNCHECKED}`;

	// Only git's newline is removed: a branch name can end in other Unicode whitespace.
	const ref = head.stdout.replace(/\n$/, "");
	if (!ref.startsWith("refs/heads/")) return undefined;
	const branch = ref.slice("refs/heads/".length);
	const undetermined = (upstream: string) =>
		`couldn't get the current state of ${upstream}${signal.aborted ? " in time" : ""}. Branch ${branch} may be behind it. After updating it, ${RELOAD}.`;

	// Read from the configuration, because git names no upstream if that has no remote-tracking ref.
	const config = async (key: string) => {
		const { code, stdout } = await git("config", "--null", "--get-all", key);
		return code === 0 || code === 1 ? stdout.split("\0").slice(0, -1) : undefined;
	};
	const remotes = await config(`branch.${branch}.remote`);
	const merges = await config(`branch.${branch}.merge`);
	if (!remotes || !merges) return undetermined("the upstream");
	const remote = remotes.at(-1);
	const merge = merges[0];
	if (!remote || !merge) return undefined;
	const source = merge.startsWith("refs/") ? merge : `refs/heads/${merge}`;
	const upstream = formatUpstream(remote, source);

	// "." means that the upstream is another local branch. Both commands print "<commit>\t<ref>".
	// All branches are listed to tell a missing upstream from a remote that has no branches yet.
	const isLocal = remote === ".";
	const listed = await (isLocal
		? git("for-each-ref", "--format=%(objectname)%09%(refname)", source, "refs/heads")
		: git("ls-remote", "--", remote, source, "refs/heads/*"));
	if (listed.code !== 0) return undetermined(upstream);
	if (!listed.stdout) return undefined;
	const tip = listed.stdout.split("\n").find(line => line.endsWith(`\t${source}`))?.split("\t")[0];
	if (!tip) {
		return `${upstream}, the upstream of branch ${branch}, does not exist; it may have been deleted or renamed. Switch branches or set a new upstream before you start work.`;
	}

	const local = await git("rev-parse", "--verify", "--quiet", ref);
	// A branch without commits, cloned while the remote was still empty, is behind by all of them.
	const range = local.code === 1 ? tip : `${ref}...${tip}`;
	const count = async (...options: string[]) => {
		const { code, stdout } = await git("rev-list", "--count", "--left-right", ...options, range, "--");
		return code === 0 ? stdout.trim() : undefined;
	};
	// The commits are often here already. A partial clone is not asked, because it would
	// download a missing commit together with its whole history.
	const partial = await git("config", "--get-regexp", "^remote\\..*\\.promisor$");
	let counts = isLocal || partial.code === 1 ? await count() : undefined;
	if (!counts && !isLocal) {
		const fetched = await git(
			// Bundles set up for the user's own fetches would write refs and a setting.
			"-c",
			"fetch.bundleURI=",
			"fetch",
			"--quiet",
			"--no-tags",
			"--no-recurse-submodules",
			"--no-auto-maintenance",
			"--no-write-fetch-head",
			// Without the configured refspecs and without a destination, no ref is updated.
			"--refmap=",
			"--",
			remote,
			source,
		);
		if (fetched.code === 0) counts = await count();
	}
	if (!counts) return undetermined(upstream);

	const [ahead, behind] = counts.split("\t").map(Number);
	if (behind === 0) return undefined;
	// A shallow clone hides what its oldest commits are based on, so a commit that both sides have can
	// look like it is only on one. The numbers hold if every counted commit descends from a known shared
	// one; git fails here if it knows of none.
	const shallow = await git("rev-parse", "--is-shallow-repository");
	const exact = shallow.stdout.trim() === "false" || (await count("--ancestry-path")) === counts;
	if (!exact && ahead > 0) {
		return signal.aborted
			? undetermined(upstream)
			: `this shallow clone lacks the history that would show whether branch ${branch} is behind ${upstream}. Run git fetch --unshallow, then run /new to check again.`;
	}
	const state = `branch ${branch} is ${exact ? `${formatCommits(behind)} ` : ""}behind ${upstream}`;
	return ahead === 0
		? `${state}. Update it with git pull, then ${RELOAD} before you start work.`
		: `${state} and ${formatCommits(ahead)} ahead (diverged). Run git fetch and reconcile them, then ${RELOAD} before you start work.`;
}

// OMP passes the live SessionManager, but its read-only extension type does not
// promise location notifications. Hosts without them still get the pre-turn check.
type LocationSource = ExtensionContext["sessionManager"] & {
	onLocationChanged?(listener: () => void): () => void;
};

export default function upstreamCheck(pi: ExtensionAPI, timeoutMs = TIMEOUT_MS) {
	pi.setLabel("Upstream check");

	let closed = false;
	let checkedCwd: string | undefined;
	let unsubscribe: (() => void) | undefined;
	let current = new AbortController();
	let running = Promise.resolve();

	const check = async (ctx: ExtensionContext, cwd: string, cancelled: AbortSignal) => {
		const message = await inspect(cwd, AbortSignal.any([cancelled, AbortSignal.timeout(timeoutMs)])).catch(
			() => `the check failed. ${UNCHECKED}`,
		);
		if (message === undefined || cancelled.aborted) return;
		// A host without notifications can still have moved during the Git call.
		if (ctx.sessionManager && ctx.sessionManager.getCwd() !== cwd) return;
		ctx.ui.setWidget(WIDGET, [ctx.ui.theme.fg("warning", `upstream-check: ${message}`)]);
	};

	const refresh = (ctx: ExtensionContext, cwd: string, force = false) => {
		if (closed || (!force && cwd === checkedCwd)) return;
		current.abort();
		current = new AbortController();
		checkedCwd = cwd;
		ctx.ui.setWidget(WIDGET, undefined);
		// Start the new check immediately, but still drain any cancelled Git helpers on shutdown.
		running = Promise.all([running, check(ctx, cwd, current.signal)]).then(() => {});
	};

	const watch = (ctx: ExtensionContext, force: boolean) => {
		if (closed || ctx.mode !== "tui" || ctx.agent?.kind === "sub") return;
		unsubscribe?.();
		const manager: LocationSource = ctx.sessionManager;
		// `/move` and `/cd` keep the session. ctx.cwd is a snapshot, not the new location.
		unsubscribe = manager?.onLocationChanged?.(() => refresh(ctx, manager.getCwd()));
		refresh(ctx, ctx.cwd, force);
	};

	// Don't block the event queue: a /new or move can supersede a slow remote.
	pi.on("session_start", (_event, ctx) => watch(ctx, true));
	pi.on("session_switch", (event, ctx) => watch(ctx, event.reason === "new"));

	pi.on("before_agent_start", async (_event, ctx) => {
		if (closed || ctx.mode !== "tui" || ctx.agent?.kind === "sub") return;
		// Re-read the live directory as well as the promise: a move can happen
		// while this turn waits, even on hosts without location notifications.
		while (!closed) {
			refresh(ctx, ctx.sessionManager?.getCwd() ?? ctx.cwd);
			const pending = running;
			await pending;
			if (pending === running && checkedCwd === (ctx.sessionManager?.getCwd() ?? ctx.cwd)) break;
		}
	});

	pi.on("session_shutdown", async () => {
		closed = true;
		unsubscribe?.();
		current.abort();
		await running;
	});
}
