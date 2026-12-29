# Contributing

Bug reports, focused fixes, documentation improvements, and useful OMP plugins are welcome.
For a new plugin or a change to existing behavior, open an issue first so we can agree on scope.

## Report a problem

Use the [bug report form](https://github.com/Syncriix/omp-plugins/issues/new?template=bug_report.yml).
Include the plugin version, `omp --version`, operating system, reproduction steps, and expected versus actual behavior.
A small reproduction is more useful than an entire session export.

**Never publish credentials, private prompts, or unredacted session dumps.** OMP dumps may
contain the full system prompt, conversation, and secrets. Replace sensitive values with
obvious examples before sharing logs.

For an idea, use the [feature request form](https://github.com/Syncriix/omp-plugins/issues/new?template=feature_request.yml)
and describe the problem before proposing an implementation.

## Work locally

To run the full checks, use Git, Node.js 24.2+, Python 3 (`python3`) and Bun (CI uses 1.5.0).
Installed plugins run inside OMP; these tools are for development.

```sh
git clone https://github.com/Syncriix/omp-plugins.git
cd omp-plugins
bun run verify
```

This runs the plugin and relay tests, then checks strict TypeScript, marketplace loading,
individual toggles and Native Voice against OMP 19.8.11 and `latest`. Each SDK and the
compiler are installed in a temporary directory, not in your checkout or OMP profile.
The SDK checks need registry access. To run just one part:

```sh
node scripts/verify.mjs unit      # offline; no Bun needed
bun run verify 19.8.11            # or latest
```

To load your working copy for a manual check, use the absolute path to its entrypoint:

```sh
omp --extension /absolute/path/to/omp-plugins/plugins/model-prompt/src/model-prompt.ts
```

Use a separate test profile, such as `omp --profile plugin-dev --extension <absolute-path>`,
so prompt edits do not affect your normal configuration. Do not load the working copy and
an installed copy of the same plugin together; duplicate command/tool registrations can
obscure the result. Restart the test session after changing extension code.

### Verify the affected behavior

For Model Prompt changes, check the relevant parts of this workflow:

1. Select a model and use `/model-prompt edit` to save a harmless instruction.
2. Use `/model-prompt show` to verify the saved text and storage path.
3. Select a different model and confirm its instructions are independent.
4. Verify instructions apply on the next user prompt without replacing OMP's base prompt.
5. Confirm `/model-prompt clear` removes only the selected pair's prompt after confirmation.
6. For editing-tool changes, verify successful replacements and that a rejected batch leaves the file unchanged.
7. Open `/model-prompt`, pick another model's prompt and edit it, then confirm OMP's active model is unchanged.

An authenticated model is required if you test actual provider requests; those requests may
use your subscription quota or incur API charges. Do not commit test profiles or prompt files.
The automated suite covers exact text edits, not the entire interactive OMP integration.

## Keep changes reviewable

- Keep a pull request focused on one behavior or problem.
- Explain what changed, why, and how you verified it. State what you did not test.
- Add regression tests for meaningful failure cases, not assertions about source-code layout.
- Use OMP's supported host APIs. Avoid new runtime dependencies unless the behavior needs them.
- Keep personal configuration, credentials, sessions, and generated caches out of the repository.
- Update the affected plugin guide and add user-visible changes to `CHANGELOG.md`.

## Pull requests and CI

Open a PR against `main` to start [CI](.github/workflows/test.yml). Pushing a feature
branch alone does not start a second run. Keep the PR up to date with `main` and wait
for the plugin and relay tests and both OMP compatibility checks to pass. Branch
protection requires those checks even for admins, but no reviewer approval.

**Publish changed plugins** is skipped on PRs. After merging, check the workflow run
for the push to `main`. For a [release](#release-a-plugin), verify each expected tag
points to the merge commit and its GitHub release contains the reviewed notes.
For a change without version bumps, expect `Release plan: no version changes`.

GitHub automatically deletes merged branches in this repository. Local worktrees
are separate: remove only your own after confirming the merge and checking for
uncommitted work and ignored files worth keeping.

## Plugins, versions, and licenses

Each installable plugin belongs in `plugins/<name>/`, with its own `package.json`, extension
entrypoint, README, and license. Register it in `.omp-plugin/marketplace.json` using a relative source path.
Name the entrypoint `src/<name>.ts` and list it in `omp.extensions`. OMP uses the file stem
as the extension ID, but uses the parent folder for `index.ts`. Putting every entrypoint at
`src/index.ts` makes `/extensions` toggle all of them together.
CI loads the whole catalog with stock OMP and verifies that disabling each extension
removes just that extension. Run `bun run verify` before submitting a change.

For a new plugin, include a matching row in the [catalog](README.md#plugin-catalog), an
upgrade command under [Updating](CHANGELOG.md#updating) and a dated changelog section
for its first version. Adding a plugin publishes its first release when the PR merges.

When porting existing work, preserve the original license and copyright notices, link the
upstream repository, record the source version or commit, and explain our changes. Add the
upstream author to `AUTHORS.md`. Do not assume the marketplace's root license overrides a plugin's license.
Contributions must be compatible with the license of the files they modify.

## Release a plugin

On your feature branch, commit the implementation first. From the repository root:

```sh
bun run release native-voice patch --dry-run
bun run release native-voice patch
# Review the four-file diff and edit the new section in CHANGELOG.md.
bun run verify
```

Choose `patch`, `minor` or `major`. The command updates just that plugin's package,
marketplace version and README catalog row. It drafts the changelog from commit subjects
that touched the plugin's source, skills or assets since the last version change.
Supply `--notes "Describe the user-visible change"` instead, or edit the draft before
opening the PR. Replace any `TODO` before merging.
The command doesn't commit, tag, push or install anything.

Include the version changes and notes in the PR. CI compares the catalog with the PR base.
Each changed version needs its own `## Native Voice 0.4.2 — YYYY-MM-DD` style heading.
The Markdown below it, up to the next `##` heading, becomes the GitHub release body.
Use absolute links for release notes that should work on both pages.

After all checks pass on the push to `main`, GitHub tags the tested commit
(`native-voice-v0.4.2` in this example) and publishes just the new versions.
Unchanged plugins aren't backfilled. To retry a failed publish, rerun the failed job
on the original push. It skips completed releases and refuses to move an existing tag.
Users still need to [upgrade installed plugins](CHANGELOG.md#updating).
