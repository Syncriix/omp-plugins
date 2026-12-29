# OMP marketplace

- **Start work** from a fresh `origin/main` in a separate worktree for each PR. Check `git status` and `git worktree list` first; leave other sessions’ checkouts and stashes alone.
- **Change a plugin** in `plugins/<name>/`. Read its guide and test the affected behavior. The Switchboard relay lives separately in [relays/switchboard-cloudflare](relays/switchboard-cloudflare/README.md). For a new plugin, port or entrypoint rename, follow [plugin conventions](CONTRIBUTING.md#plugins-versions-and-licenses). Use `src/<name>.ts`: OMP gives every `src/index.ts` the same extension ID.
- **Prepare a release** only when intended. Commit the implementation first, then preview `bun run release <name> patch --dry-run` from the repo root. Follow [release preparation](CONTRIBUTING.md#release-a-plugin) for the actual bump and review the generated notes. A new or increased catalog version triggers publication after merge.
- **Verify** the final diff with `bun run verify` before opening the PR. See [local checks](CONTRIBUTING.md#work-locally) for prerequisites and focused runs. Report any checks you couldn’t run.
- **Merge** through a PR to protected `main`. Follow [PR checks and cleanup](CONTRIBUTING.md#pull-requests-and-ci). For releases, confirm the tag and GitHub release at the merged commit before reporting publication.
