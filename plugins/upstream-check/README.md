<div align="center">

# upstream-check

**Git says “up to date.” Your teammate just merged nine commits.**

At launch, on `/new` and after `/move` or `/cd`, [Oh My Pi](https://github.com/can1357/oh-my-pi) checks the remote and shows you what's missing. You decide when to update.

[Install](#install) · [Example](#example) · [Changing directories](#changing-directories) · [Next steps](#next-steps) · [What it reports](#what-it-reports) · [What it changes](#what-it-changes) · [Limits](#limits)

</div>

`git status` compares your branch with the last remote state Git recorded locally. **Upstream Check asks the remote now.** That's useful when a teammate changes the instructions OMP is about to follow. [See the difference](#example).

## Install

You need Git 2.29 or newer on your `PATH`.

If this is your first plugin from this marketplace:

```sh
omp plugin marketplace add Syncriix/omp-plugins
omp plugin install upstream-check@syncriix
```

If you already added the marketplace, refresh its catalog instead:

```sh
omp plugin marketplace update syncriix
omp plugin install upstream-check@syncriix
```

**Quit and restart OMP.** The plugin works across projects by default. To limit it to one project, run `omp plugin install --scope project upstream-check@syncriix` there instead.

Restarting and `/new` do different jobs:

| What changed | What to do |
| --- | --- |
| The plugin: you installed, upgraded or removed it | Restart OMP. `/new` and `/reload-plugins` do not load extension code. |
| The checkout: you pulled or switched branches | Run `/new`. OMP reads the project instructions again and the check repeats. |

To turn the plugin off without removing it, disable `extension-module:upstream-check` in `/extensions`. To remove it, run `omp plugin uninstall upstream-check@syncriix`.

## Example

A colleague has just merged a pull request that changes a rule in your team's `AGENTS.md`:

```diff
-Edit the API types in `src/generated/`.
+Never edit `src/generated/`. Change `api/schema.yaml` and run `make generate`.
```

You have not fetched since. In your terminal, `git status` says:

```text
On branch main
Your branch is up to date with 'origin/main'.

nothing to commit, working tree clean
```

You start OMP in the same checkout, and this appears above the input:

```text
upstream-check: branch main is 9 commits behind origin/main. Update it with git pull, then run /new to reload the project instructions before you start work.
```

**Both are right.** Your local `main` matches your local copy of `origin/main`. The server is nine commits ahead of both. The old instructions still tell the agent to edit a file the next build will overwrite.

## Changing directories

Use `/move ../another-repo` or `/cd ../another-repo` to take the conversation with you. **You don't need `/new` to check the destination.** The old warning clears as soon as the directory changes, even if Git is still waiting for the old remote.

| Where you go next | What appears above the input |
| --- | --- |
| A checkout that's up to date | Nothing. |
| A different `main`, two commits behind | `upstream-check: branch main is 2 commits behind origin/main…` |
| A directory outside Git | Nothing. |
| You cancel the move or the directory doesn't change | The previous result stays. |

The check follows OMP's working directory, not the text of a slash command. On hosts without location notifications, the plugin detects the change at the next agent turn instead.

## Next steps

1. **Check that the checkout is safe to update.** In your own terminal, in the same checkout:

   ```sh
   git status
   ```

   If another person or session is using this checkout, coordinate with them first. A pull changes the files under everyone. If you have uncommitted work, decide how to save it before updating.

2. **Update without merging.**

   ```sh
   git pull --ff-only
   ```

   For a branch that is only behind, this moves it forward to the upstream without a merge commit. If local changes are in the way, Git stops with an error. If you also have your own commits, see [below](#if-the-branch-has-diverged).

3. **Run `/new` in OMP.** Pulling updates the files on disk, not the instructions already loaded into the conversation. `/new` starts a fresh conversation, reads those files again and repeats the check. Finish any work you want to keep in the current conversation first.

### If the branch has diverged

If you also have commits that the upstream lacks, the warning gives both numbers:

```text
upstream-check: branch main is 9 commits behind origin/main and 2 commits ahead (diverged). Run git fetch and reconcile them, then run /new to reload the project instructions before you start work.
```

`git pull --ff-only` cannot solve this. Look at both sides first:

```sh
git fetch
git log --oneline --left-right "HEAD...@{upstream}"
```

`<` marks your commits and `>` marks the upstream's. Follow your team's merge or rebase process, then run `/new`. If Git says there's no tracking branch, check `git branch -vv` and your remote configuration before updating.

## What it reports

**The warning is for you, not the agent.** It stays above the input until the session or directory changes. The first message in the destination waits for the check to finish, not for you to acknowledge the result. A warning won't cancel a prompt you've already sent.

| Situation | Result |
| --- | --- |
| Current, or only ahead | Nothing. |
| Behind the upstream | The number of commits behind. |
| Behind and ahead | Both numbers, marked as diverged. |
| Upstream branch does not exist | A warning that it may have been deleted or renamed. |
| Remote unreachable, login needed, or no answer in time | A warning that the state is unknown. An old count is never shown instead. |
| Shallow clone without the history to compare | A warning that says so and names the command that downloads the history. |
| Git missing, or it refuses to read the repository | A warning that the check could not run. |
| No repository, detached HEAD, no upstream configured, or no branch on the remote yet | Nothing: there is nothing to compare. |

The upstream is the branch Git tracks for your current branch. For example, if `topic` tracks `fork/release`, the plugin compares those two branches. It does **not** check whether `topic` contains the latest changes from `main`.

## What it changes

**Your work stays as it is.** The plugin never pulls. It can download missing Git objects to compare histories, but it doesn't update your files, staging area, configuration, branches, tags or remote-tracking refs. It skips `fetch.bundleURI` because Git records bundle downloads in refs and configuration.

**`origin/main` stays where it was.** In the [example](#example), `git status` will still say “up to date” after the warning. Run `git fetch` to refresh Git's local view without updating your working files. `git merge origin/main` alone would use the old copy.

**The plugin uses Git, not a separate service.** Git contacts your configured remote using your existing Git settings and credentials. The plugin does not send your conversation or project instructions. If the upstream is a local branch, it compares the branches locally.

**Git's error text is not shown,** because it can contain the remote URL and a token. A remote configured by URL instead of by name appears as "its remote URL".

## Limits

### Timing

- **Not a background monitor.** Launch, `/new` and directory changes start a check. Clearing, resuming or forking in the same directory does not. After pulling or switching branches in place, run `/new` to check again and reload project instructions.
- **10 seconds per check, downloads included.** You can keep typing while Git runs. On timeout, Git and its helpers get up to half a second more to exit. If the connection is slow or the update large, run `git fetch` in your terminal and then `/new`.

### Other limits

- **No login prompts.** Git and SSH prompts are turned off during the check. Use a credential helper or SSH agent for private remotes.
- **Interactive main sessions only.** Subagents and non-interactive runs are skipped.
- **Shallow clones** hide older commits that your branch and the upstream may share. If the check can tell that you are behind but not by how much, it leaves out the number. If it cannot tell at all, it suggests `git fetch --unshallow`.
- **Branch names must be valid UTF-8.** Others are not checked.
- **Windows:** when the check is stopped early, only Git itself is ended, not its helpers.
- **Compatibility:** OMP 19.8.11 exposes the session manager's `onLocationChanged` notification at runtime. It's not part of the read-only extension type, so the plugin also compares directories before a turn.

## Development

From the root of this repository, with Node.js 24 or newer:

```sh
node --test plugins/upstream-check/test/*.test.ts
```

The tests use real Git repositories in a temporary directory and simulate OMP's session events, including moves while a remote is unresponsive. For a manual check, follow [Changing directories](#changing-directories) in a single OMP chat, using both command names.

## License

[BEERWARE-MIT](LICENSE): Beerware with the MIT warranty disclaimer.
