import { execFileSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const checks = ["unit", "19.8.11", "latest"];
const requested = process.argv.slice(2);
if (requested.some(arg => !checks.includes(arg))) throw new Error(`Expected: ${checks.join(" | ")}`);

for (const check of requested.length ? requested : checks) {
	if (check === "unit") {
		execFileSync(process.execPath, ["scripts/publish.mjs", "--check"], { cwd: root, stdio: "inherit" });
		const files = globSync(["plugins/*/test/*.test.ts", "relays/*/test/*.test.ts", "test/*.test.mjs"], { cwd: root });
		execFileSync(process.execPath, ["--test", ...files], { cwd: root, stdio: "inherit" });
	} else {
		const scratch = mkdtempSync(join(tmpdir(), "omp-verify-"));
		try {
			verifySdk(scratch, check);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	}
}

function verifySdk(scratch, version) {
	// Keep both SDK versions and the compiler out of installed plugins and the working copy.
	writeFileSync(join(scratch, "package.json"), '{"private":true}\n');
	execFileSync("bun", [
		"add", "--exact", "--ignore-scripts", `@oh-my-pi/pi-coding-agent@${version}`,
		"typescript@7.0.2", "@types/node@26.6.2", "@types/bun@1.5.0",
	], { cwd: scratch, stdio: "inherit" });
	const modules = join(scratch, "node_modules");
	const sdk = join(modules, "@oh-my-pi/pi-coding-agent");
	const installed = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8")).version;
	console.log(`Checking stock OMP ${installed} (${version})`);

	// Resolve the plugins' host imports from this SDK, never from a neighbouring OMP checkout.
	const files = globSync("plugins/*/src/**/*.ts", { cwd: root }).map(file => join(root, file));
	writeFileSync(join(scratch, "tsconfig.json"), JSON.stringify({
		compilerOptions: {
			strict: true, noEmit: true, skipLibCheck: true, target: "ESNext", module: "ESNext",
			moduleResolution: "Bundler", allowImportingTsExtensions: true, types: ["node", "bun"],
			paths: {
				"@oh-my-pi/*": ["./node_modules/@oh-my-pi/*"],
				"@oh-my-pi/pi-coding-agent/*": ["./node_modules/@oh-my-pi/pi-coding-agent/dist/types/*"],
			},
		},
		files,
	}));
	execFileSync(process.execPath, [join(modules, "typescript/bin/tsc"), "-p", scratch], { stdio: "inherit" });
	console.log(`Strict TypeScript passed for ${files.length} plugin source files.`);

	const home = join(scratch, "home");
	mkdirSync(home);
	const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, OMP_SDK_SRC: join(sdk, "src") };
	for (const args of [
		["--no-install", "test/marketplace.smoke.ts"],
		["--no-install", "plugins/native-voice/test/stock-omp.smoke.ts"],
		["test", "./plugins/native-voice/test/archive-index.bun.ts"],
		["--no-install", "plugins/native-voice/test/archive-omp.smoke.ts"],
		["--no-install", "plugins/native-voice/test/inline-omp.smoke.ts"],
		["--no-install", "plugins/switchboard/test/inline-omp.smoke.ts"],
	]) {
		execFileSync("bun", args, { cwd: root, env, stdio: "inherit", timeout: 120_000 });
	}
}
