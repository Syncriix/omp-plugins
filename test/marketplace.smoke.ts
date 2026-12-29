/** Load the whole marketplace with stock OMP and check its disabledExtensions filter. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import catalog from "../.omp-plugin/marketplace.json" with { type: "json" };

const sdk = process.env.OMP_SDK_SRC ?? "";
assert(isAbsolute(sdk), "Set OMP_SDK_SRC to the absolute path of pi-coding-agent/src.");
// CI supplies a separate SDK installation for each OMP version under test.
const { discoverExtensionPaths, loadExtensions } = await import(join(sdk, "extensibility/extensions/loader.ts"));
const root = fileURLToPath(new URL("../", import.meta.url));
const { plugins } = catalog;
const folders = readdirSync(join(root, "plugins"), { withFileTypes: true })
	.filter(entry => entry.isDirectory()).map(entry => entry.name);
assert.deepEqual(plugins.map(plugin => plugin.name).sort(), folders.sort(), "each plugin needs one catalog entry");
const directories = plugins.map(plugin => resolve(root, plugin.source));
const entries = plugins.map(({ name, version }, i) => {
	const pkg = JSON.parse(readFileSync(join(directories[i], "package.json"), "utf8"));
	assert.equal(directories[i], join(root, "plugins", name));
	assert.equal(pkg.name, `@syncriix/omp-${name}`);
	assert.equal(pkg.version, version, `${name}: package and catalog versions differ`);
	assert.equal(pkg.omp.extensions.length, 1, `${name}: expected one extension`);
	const entry = resolve(directories[i], pkg.omp.extensions[0]);
	assert(statSync(entry).isFile(), entry);
	return entry;
});

// Supplying a file directly bypasses the filter. Supply package roots, without picking up user plugins.
const discover = (...disabled: string[]) => discoverExtensionPaths(directories, root, disabled, { ambient: false });
const paths = await discover();
assert.deepEqual(paths, entries);
const { extensions, errors } = await loadExtensions(paths, root);
assert.deepEqual(errors, [], "OMP failed to initialize the marketplace");
assert.deepEqual(extensions.map(extension => extension.path).sort(), [...entries].sort());
assert.deepEqual(await discover("extension-module:src"), entries, "the old shared ID still matches a plugin");
for (const [index, { name }] of plugins.entries()) {
	assert.deepEqual(
		await discover(`extension-module:${name}`),
		entries.filter((_, i) => i !== index),
		`disabling ${name} must remove exactly its own extension`,
	);
}
console.log(`All ${plugins.length} marketplace extensions load together and can be disabled independently.`);
process.exit(0); // Stock OMP can leave background handles open.
