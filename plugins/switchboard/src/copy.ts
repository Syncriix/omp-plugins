import { spawn } from "node:child_process";
import { release } from "node:os";
import { parseInvite } from "./channel.ts";

// For an explicit "Copy invite" press only. An invitation is a bearer secret. It
// goes to a clipboard program on this machine through stdin, never through a
// shell, an argument, the environment or a log.
const LIMIT = 2000;
/** All that a clipboard program needs. The rest of the OMP environment can hold credentials. */
const PASSED = ["PATH", "HOME", "DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "WSL_DISTRO_NAME", "WSL_INTEROP"];

type System = { platform: string; release: string; env: NodeJS.ProcessEnv; spawn: typeof spawn };

/** Clipboard programs to try, in order. Over SSH the clipboard belongs to another machine. */
function programs({ platform, release, env }: System): string[][] {
	if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return [];
	if (platform === "darwin") return [["/usr/bin/pbcopy"]];
	if (platform !== "linux") return [];
	const found: string[][] = [];
	if (/microsoft/i.test(release)) found.push(["/mnt/c/Windows/System32/clip.exe"]);
	if (env.WAYLAND_DISPLAY) found.push(["wl-copy", "--type", "text/plain"]);
	// A display with a host name, such as localhost:10, is a forwarded one.
	if (/^(unix)?:\d/.test(env.DISPLAY ?? "")) found.push(["xclip", "-selection", "clipboard"]);
	return found;
}

async function feed(system: System, [file, ...args]: string[], link: string, stop: AbortSignal) {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const env = Object.fromEntries(PASSED.filter(name => system.env[name]).map(name => [name, system.env[name]]));
	const child = system.spawn(file, args, { cwd: "/", env, shell: false, stdio: ["pipe", "ignore", "ignore"] });
	const fail = () => {
		resolve(false);
		child.kill("SIGKILL");
	};
	child.on("error", () => resolve(false));
	// Not "close": wl-copy and xclip leave a background process that holds the selection.
	child.on("exit", code => resolve(code === 0));
	stop.addEventListener("abort", fail);
	child.stdin!.on("error", fail);
	child.stdin!.end(link);
	return promise;
}

/** True only if a local clipboard program accepted the link. Otherwise the caller shows the link. */
export async function copyInvite(
	link: string,
	system: System = { platform: process.platform, release: release(), env: process.env, spawn },
): Promise<boolean> {
	// Copies nothing but one complete invitation, which is always plain ASCII.
	try { parseInvite(link); } catch { return false; }
	const limit = new AbortController();
	const timer = setTimeout(() => limit.abort(), LIMIT);
	try {
		for (const program of programs(system)) {
			if (await feed(system, program, link, limit.signal).catch(() => false)) return true;
			if (limit.signal.aborted) break;
		}
		return false;
	} finally {
		clearTimeout(timer);
	}
}
