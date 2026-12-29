import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

export const catalogPath = ".omp-plugin/marketplace.json";

function versionParts(version) {
	assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, `Invalid stable version: ${version}`);
	const parts = version.split(".").map(Number);
	assert(parts.every(Number.isSafeInteger), `Version out of range: ${version}`);
	return parts;
}

function displayName(name) {
	if (name === "youtube") return "YouTube";
	return name.split("-").map(word => word[0].toUpperCase() + word.slice(1)).join(" ");
}

function catalogRow(readme, name, version) {
	const rows = readme.split("\n").filter(row => row.startsWith(`| [**${name}**](plugins/${name}/README.md) |`));
	assert(rows.length === 1 && rows[0].endsWith(`| \`${version}\` |`), `Check the README catalog row for ${name} ${version}`);
	return rows[0];
}

export function readMarketplace(root) {
	const catalog = readFileSync(join(root, catalogPath), "utf8");
	const { plugins } = JSON.parse(catalog);
	const readme = readFileSync(join(root, "README.md"), "utf8");
	const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
	const upgrades = changelog.split(/^## Updating$/m)[1]?.split("\n") ?? [];
	const packages = new Map();
	for (const { name, source, version } of plugins) {
		assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
		assert(!packages.has(name), `Duplicate plugin: ${name}`);
		assert.equal(source, `./plugins/${name}`);
		versionParts(version);
		const manifest = readFileSync(join(root, source, "package.json"), "utf8");
		assert.equal(JSON.parse(manifest).version, version, `${name}: package and catalog versions differ`);
		catalogRow(readme, name, version);
		assert(upgrades.includes(`omp plugin upgrade ${name}@syncriix`), `Missing upgrade command for ${name}`);
		packages.set(name, manifest);
	}
	return { catalog, plugins, readme, changelog, packages };
}

// Only the new version headings need the release format. Historical entries can group several plugins.
export function planReleases(previous, { plugins, changelog }) {
	const old = new Map(previous.plugins.map(plugin => [plugin.name, plugin.version]));
	const sections = changelog.split(/^## /m).slice(1);
	const releases = [];
	for (const { name, version } of plugins) {
		const before = old.get(name);
		if (before === version) continue;
		const next = versionParts(version);
		if (before !== undefined) {
			const prior = versionParts(before);
			const first = next.findIndex((part, i) => part !== prior[i]);
			assert(next[first] > prior[first], `${name}: refusing downgrade from ${before} to ${version}`);
		}
		const title = `${displayName(name)} ${version}`;
		const matches = sections.filter(section => section.startsWith(`${title} — `));
		assert.equal(matches.length, 1, `Expected one changelog section: ## ${title} — YYYY-MM-DD`);
		const [heading, ...lines] = matches[0].split("\n");
		assert.match(heading, / — \d{4}-\d{2}-\d{2}$/);
		const notes = lines.join("\n").trim();
		assert(notes && !/\bTODO\b/.test(notes), `Finish the release notes for ${title}`);
		releases.push({ tag: `${name}-v${version}`, title, notes });
	}
	return releases;
}

function draftNotes(root, name) {
	const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	const last = git("log", "-1", "--first-parent", "--format=%H", "-G", '^  "version":', "--", `plugins/${name}/package.json`);
	if (!last) return "- TODO: Describe the new plugin.";
	// A README edit or a test-only change shouldn't become a user-facing release note.
	const changes = git("log", "--no-merges", "--format=- %s", `${last}..HEAD`, "--",
		`plugins/${name}/src`, `plugins/${name}/skills`, `plugins/${name}/assets`);
	return changes || "- TODO: Describe the user-visible change.";
}

export function prepareRelease(root, name, bump, notes, dryRun = false) {
	const index = ["major", "minor", "patch"].indexOf(bump);
	assert(index !== -1, "Choose major, minor or patch");
	const { plugins, catalog, readme, changelog, packages } = readMarketplace(root);
	const plugin = plugins.find(entry => entry.name === name);
	assert(plugin, `Unknown plugin: ${name}`);
	const { version, source } = plugin;
	const parts = versionParts(version);
	parts[index]++;
	parts.fill(0, index + 1);
	const next = parts.join(".");
	versionParts(next);
	const title = `${displayName(name)} ${next}`;
	assert(!changelog.includes(`## ${title} — `), `${title} already has release notes`);
	assert(/^## /m.test(changelog), "Missing changelog insertion point");
	const body = notes === undefined ? draftNotes(root, name) : `- ${notes.trim()}`;
	assert(body !== "- " && !/^## /m.test(body), "Provide notes for one release");
	const section = `## ${title} — ${new Date().toISOString().slice(0, 10)}\n\n${body}\n\n`;

	// Preserve compact arrays, nested upstream versions and unrelated plugins with the same version.
	const manifest = packages.get(name).replace(/^  "version": "[^"]+"/m, `  "version": "${next}"`);
	const start = catalog.indexOf(`"name": "${name}"`);
	assert(start >= 0, `Cannot locate ${name} in the catalog`);
	const updated = catalog.slice(0, start) + catalog.slice(start).replace(`"version": "${version}"`, `"version": "${next}"`);
	assert.equal(JSON.parse(manifest).version, next, `Unexpected package format for ${name}`);
	plugin.version = next;
	assert.deepEqual(JSON.parse(updated).plugins, plugins, `Unexpected catalog format for ${name}`);
	const row = catalogRow(readme, name, version);
	const changes = new Map([
		[`${source}/package.json`, manifest],
		[catalogPath, updated],
		["README.md", readme.replace(row, () => row.replace(`| \`${version}\` |`, `| \`${next}\` |`))],
		["CHANGELOG.md", changelog.replace(/^## /m, () => `${section}## `)],
	]);
	if (!dryRun) {
		for (const [path, text] of changes) writeFileSync(join(root, path), text);
	}
	return { tag: `${name}-v${next}`, section };
}

if (import.meta.main) {
	const { positionals, values } = parseArgs({ allowPositionals: true, options: {
		notes: { type: "string" }, "dry-run": { type: "boolean" },
	} });
	assert.equal(positionals.length, 2, 'Usage: bun run release <plugin> <patch|minor|major> [--notes "..."] [--dry-run]');
	const result = prepareRelease(process.cwd(), ...positionals, values.notes, values["dry-run"]);
	console.log(`${values["dry-run"] ? "Preview" : "Prepared"} ${result.tag}\n\n${result.section}`);
	if (!values["dry-run"]) console.log("Review CHANGELOG.md, run bun run verify, then open a PR. Nothing was published.");
}
