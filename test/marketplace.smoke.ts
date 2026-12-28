/** Exercise OMP's own manifest resolution and disabledExtensions filter, not a copy of its naming rules. */
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import catalog from "../.omp-plugin/marketplace.json" with { type: "json" };

const sdk = process.env.OMP_SDK_SRC ?? "";
assert(isAbsolute(sdk), "Set OMP_SDK_SRC to the absolute path of pi-coding-agent/src.");
// CI supplies a separate SDK installation for each OMP version under test.
const { discoverExtensionPaths } = await import(join(sdk, "extensibility/extensions/loader.ts"));
const root = fileURLToPath(new URL("../", import.meta.url));
const { plugins } = catalog;
const directories = plugins.map(plugin => resolve(root, plugin.source));
const entries = plugins.map(({ name, version }, i) => {
	const pkg = JSON.parse(readFileSync(join(directories[i], "package.json"), "utf8"));
	assert.equal(pkg.version, version, `${name}: package and catalog versions differ`);
	assert.equal(pkg.omp.extensions.length, 1, `${name}: expected one extension`);
	const entry = resolve(directories[i], pkg.omp.extensions[0]);
	assert(statSync(entry).isFile(), entry);
	return entry;
});

// Supplying a file directly bypasses the filter. Supply package roots, without picking up user plugins.
const discover = (...disabled: string[]) => discoverExtensionPaths(directories, root, disabled, { ambient: false });
assert.deepEqual(await discover(), entries);
assert.deepEqual(await discover("extension-module:src"), entries, "the old shared ID still matches a plugin");
for (const [index, { name }] of plugins.entries()) {
	assert.deepEqual(
		await discover(`extension-module:${name}`),
		entries.filter((_, i) => i !== index),
		`disabling ${name} must remove exactly its own extension`,
	);
}
console.log(`All ${plugins.length} marketplace extensions can be disabled independently.`);
