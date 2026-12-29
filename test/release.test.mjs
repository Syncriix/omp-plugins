import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { catalogPath, planReleases, prepareRelease, readMarketplace } from "../scripts/release.mjs";
import { publish } from "../scripts/publish.mjs";

const names = ["native-voice", "youtube"];
const previous = { plugins: names.map(name => ({ name, source: `./plugins/${name}`, version: "1.9.9" })) };

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "release-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, ".omp-plugin"));
	writeFileSync(join(root, catalogPath), JSON.stringify(previous, null, 2));
	const rows = [];
	for (const name of names) {
		mkdirSync(join(root, "plugins", name), { recursive: true });
		writeFileSync(join(root, "plugins", name, "package.json"), JSON.stringify({
			name, version: "1.9.9", upstream: { version: "1.9.9" },
		}, null, 2));
		rows.push(`| [**${name}**](plugins/${name}/README.md) | Summary | \`1.9.9\` |`);
	}
	writeFileSync(join(root, "README.md"), rows.join("\n"));
	const upgrades = names.map(name => `omp plugin upgrade ${name}@syncriix`).join("\n");
	writeFileSync(join(root, "CHANGELOG.md"), `# History\n\n## Older change\n\nold notes\n\n## Updating\n\n${upgrades}\n`);
	return root;
}

for (const [bump, next] of [["major", "2.0.0"], ["minor", "1.10.0"], ["patch", "1.9.10"]]) {
	test(`${bump} synchronizes one release without rewriting the other plugin or upstream version`, t => {
		const root = fixture(t);
		const before = readMarketplace(root);
		prepareRelease(root, "native-voice", bump, "Keep $& and `code` literal.", true);
		assert.deepEqual(readMarketplace(root), before, "preview must not write");
		prepareRelease(root, "native-voice", bump, "Keep $& and `code` literal.");
		const current = readMarketplace(root);
		assert.deepEqual(JSON.parse(current.packages.get("native-voice")), {
			name: "native-voice", version: next, upstream: { version: "1.9.9" },
		});
		assert.equal(current.packages.get("youtube"), before.packages.get("youtube"));
		assert.deepEqual(planReleases(previous, current), [{
			tag: `native-voice-v${next}`, title: `Native Voice ${next}`, notes: "- Keep $& and `code` literal.",
		}]);
	});
}

test("rejects invalid input and inconsistent metadata before making edits", t => {
	const root = fixture(t);
	const before = readMarketplace(root);
	assert.throws(() => prepareRelease(root, "missing", "minor", "text"), /Unknown plugin/);
	assert.throws(() => prepareRelease(root, "youtube", "beta", "text"), /major, minor or patch/);
	assert.throws(() => prepareRelease(root, "youtube", "minor", "  "), /Provide notes/);
	assert.deepEqual(readMarketplace(root), before);
	writeFileSync(join(root, "README.md"), before.readme.replace("1.9.9", "1.0.1"));
	assert.throws(() => prepareRelease(root, "youtube", "minor", "text"), /README/);
	assert.equal(readFileSync(join(root, catalogPath), "utf8"), before.catalog);
	writeFileSync(join(root, "README.md"), before.readme);
	writeFileSync(join(root, "CHANGELOG.md"), before.changelog.replace("upgrade youtube", "upgrade missing"));
	assert.throws(() => readMarketplace(root), /Missing upgrade command/);
});

test("only changed and newly added plugins publish, with separate Markdown notes", t => {
	const root = fixture(t);
	assert.deepEqual(planReleases(previous, readMarketplace(root)), []);
	prepareRelease(root, "youtube", "patch", "Better captions.\n\n### Details\n\nMore text.");
	prepareRelease(root, "native-voice", "major", "New microphone.");
	const current = readMarketplace(root);
	const releases = planReleases(previous, current);
	assert.deepEqual(releases.map(r => r.tag), ["native-voice-v2.0.0", "youtube-v1.9.10"]);
	assert.equal(releases[0].notes, "- New microphone.");
	assert.equal(releases[1].notes, "- Better captions.\n\n### Details\n\nMore text.");
	assert.deepEqual(planReleases({ plugins: [] }, current), releases);
	assert.deepEqual(planReleases(current, current), []);
});

test("blocks rollback and incomplete or ambiguous notes", t => {
	const root = fixture(t);
	prepareRelease(root, "youtube", "minor", "TODO: write notes");
	const current = readMarketplace(root);
	assert.throws(() => planReleases(current, { ...previous, changelog: "" }), /downgrade/);
	assert.throws(() => planReleases(previous, current), /Finish the release notes/);
	for (const changelog of ["", current.changelog + current.changelog]) {
		assert.throws(() => planReleases(previous, { ...current, changelog }), /Expected one changelog/);
	}
});

test("a failed publication can resume at the same SHA but never repoint a tag", async t => {
	const root = fixture(t);
	for (const name of names) prepareRelease(root, name, "patch", "New version.");
	const releases = planReleases(previous, readMarketplace(root));
	const sha = "a".repeat(40);
	const tags = new Map();
	const published = new Map();
	const requests = [];
	async function request(path, data) {
		if (path.startsWith("git/ref/tags/")) return tags.get(path.split("/").at(-1));
		if (path.startsWith("releases/tags/")) return published.get(path.split("/").at(-1));
		assert.equal(path, "releases");
		requests.push(data);
		tags.set(data.tag_name, { object: { type: "commit", sha: data.target_commitish } });
		if (requests.length === 2) throw new Error("interrupted");
		const release = { html_url: `https://example.org/${data.tag_name}` };
		published.set(data.tag_name, release);
		return release;
	}
	await assert.rejects(publish(releases, sha, request), /interrupted/);
	await publish(releases, sha, request);
	await publish(releases, sha, request);
	await assert.rejects(publish(releases, "b".repeat(40), request), /already points elsewhere/);
	assert.deepEqual(requests.map(r => r.tag_name), [releases[0].tag, releases[1].tag, releases[1].tag]);
	assert.deepEqual(requests[0], { tag_name: releases[0].tag, target_commitish: sha, name: releases[0].title, body: releases[0].notes });
});

test("the publishing CLI refuses a pull request, even if given a token", () => {
	const result = spawnSync(process.execPath, ["scripts/publish.mjs", "--publish"], {
		cwd: join(import.meta.dirname, ".."), encoding: "utf8",
		env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/heads/main", GH_TOKEN: "fixture" },
	});
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Publishing requires a push to main/);
});
