import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { catalogPath, planReleases, readMarketplace } from "./release.mjs";

// GitHub creates the tag and release together at the tested commit. Never retarget a tag on a retry.
export async function publish(releases, sha, request) {
	for (const { tag, title, notes } of releases) {
		const ref = await request(`git/ref/tags/${tag}`);
		if (ref) {
			assert(ref.object.type === "commit" && ref.object.sha === sha, `${tag} already points elsewhere`);
			const existing = await request(`releases/tags/${tag}`);
			if (existing) {
				assert(!existing.draft && !existing.prerelease, `${tag} is not a published stable release`);
				console.log(`Already published: ${tag}`);
				continue;
			}
		}
		const release = await request("releases", {
			tag_name: tag, target_commitish: sha, name: title, body: notes,
		});
		console.log(`Published ${release.html_url}`);
	}
}

async function github(path, body) {
	const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
		method: body ? "POST" : "GET",
		headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!body && response.status === 404) return null;
	if (!response.ok) throw new Error(`GitHub ${path}: HTTP ${response.status} ${(await response.json()).message}`);
	return response.json();
}

if (import.meta.main) {
	const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
	const mode = process.argv[2];
	assert(["--check", "--publish"].includes(mode), "Choose --check or --publish");
	const { RELEASE_BASE, GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA, GH_TOKEN } = process.env;
	if (mode === "--publish") {
		assert(GITHUB_EVENT_NAME === "push" && GITHUB_REF === "refs/heads/main" && RELEASE_BASE && GH_TOKEN,
			"Publishing requires a push to main with a base commit and GitHub token");
		assert.equal(git("rev-parse", "HEAD"), GITHUB_SHA, "Wrong release checkout");
		assert.equal(git("status", "--porcelain"), "", "Release checkout must be clean");
	}
	if (RELEASE_BASE) assert.match(RELEASE_BASE, /^[0-9a-f]{40}$/);
	const base = RELEASE_BASE || (git("branch", "-r", "--list", "origin/main") ? git("merge-base", "origin/main", "HEAD") : "HEAD");
	const previous = JSON.parse(git("show", `${base}:${catalogPath}`));
	const releases = planReleases(previous, readMarketplace(process.cwd()));
	console.log("Release plan:", releases.map(r => r.tag).join(", ") || "no version changes");
	if (mode === "--publish") {
		await publish(releases, GITHUB_SHA, github);
	}
}
