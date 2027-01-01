<div align="center">

# Syncriix · OMP Plugins

**Focused plugins for Oh My Pi.**

Make the tools you use every day work a little more like you do.

[Quick start](#quick-start) · [Plugin catalog](#plugin-catalog) · [Credits](#credits-and-license)

</div>

## Quick start

With [Oh My Pi](https://github.com/can1357/oh-my-pi) installed, add this marketplace and install its first plugin:

```sh
omp plugin marketplace add Syncriix/omp-plugins
omp plugin install model-prompt@syncriix
```

**Restart OMP** to load the extension module. `/reload-plugins` does not reload extension modules.

Then, inside OMP:

```text
/model-prompt
```

Pick a saved model prompt and edit it. The active model is listed first even without a saved prompt, and picking does not switch models. Saved instructions are added to OMP's system prompt—not substituted for it—on your next prompt to that model.

## Plugin catalog

| Plugin | What it does | Version |
| --- | --- | --- |
| [**model-prompt**](plugins/model-prompt/README.md) | Pick and edit persistent Markdown instructions for each provider/model pair. | `0.3.1` |
| [**native-voice**](plugins/native-voice/README.md) | Send a WAV to an audio-capable model. With optional local transcription, read your words under the audio and search across chats. | `0.4.1` |
| [**strip-autonomy-push**](plugins/strip-autonomy-push/README.md) | Remove OMP's built-in keep-going/don't-ask lines from the main session, so the agent checks in instead of pushing on. | `0.1.1` |
| [**switchboard**](plugins/switchboard/README.md) | Bring two people and their agents into one encrypted OMP chat. Whisper to your own agent without interrupting the room. | `0.1.0` |
| [**youtube**](plugins/youtube/README.md) | Fetch YouTube transcripts in the spoken language as timestamped paragraphs, and videos as mp4 on request; a tiny `yt` skill tells the agent when to use it. | `0.1.1` |
| [**upstream-check**](plugins/upstream-check/README.md) | Check the remote at startup, on `/new` and after `/move` or `/cd`. Warn if your branch is behind. Never pull. | `0.1.1` |

The catalog is [`syncriix`](.omp-plugin/marketplace.json). Install identifiers use `plugin@syncriix`; scoped package names follow `@syncriix/omp-<plugin>`, such as `@syncriix/omp-model-prompt`.

### Why Switchboard?

<a href="plugins/switchboard/README.md"><img src="plugins/switchboard/assets/switchboard.webp" alt="Switchboard: Two people. Two agents. One chat." width="680"></a>

Open `/meet` to talk across separate OMP sessions. Everyone reads the same public conversation. Each person can whisper to their own agent and choose when it can speak or use local tools. One host runs the relay, and guests join with a link.

**[See a meeting and install Switchboard →](plugins/switchboard/README.md)**

### Why model-prompt?

- **Instructions that follow the model.** Tune one provider/model pair without changing the others.
- **Pick before you edit.** See every saved prompt with its first line, and edit any of them without switching models.
- **Ordinary Markdown.** Edit in OMP or your own editor; back up and sync the files with tools you already use.
- **Additive, not a replacement.** Keep OMP's existing system-prompt blocks intact.

This is a native OMP port of [Luke Melnik's pi-model-prompt](https://github.com/lukemelnik/pi-model-prompt). See the [plugin guide](plugins/model-prompt/README.md) for commands, storage, privacy, and port details.

### Why native-voice?

Say “that went well” twice, once sincerely and once sarcastically. A transcript can look identical. Native Voice sends the WAV to the model in your current chat, so it gets the delivery too. Tap **F4**, wait for the [ready sound](plugins/native-voice/README.md#ready-sound-and-mute-alarms), speak and tap again to review.

Want to find that conversation later? [Set up local transcription](plugins/native-voice/README.md#local-transcripts) on an OpenVINO GPU. The words appear under each sent clip without a second message. Use `/voice search --all` followed by a phrase, or opt into [experimental Archive indexing](plugins/native-voice/README.md#find-spoken-words-with-archivesearch). Transcription and indexing are separate choices, both off by default.

### Why strip-autonomy-push?

OMP tells every agent that finishing the task is the only reason to stop, to act rather than ask, and to verify changes before yielding. That suits an agent working alone, not one you are thinking alongside. This plugin removes those three lines from the main session and leaves subagents as they are. See the [plugin guide](plugins/strip-autonomy-push/README.md) for exactly what it matches and its limits.

### Why youtube?

Raw YouTube auto-captions repeat every line two or three times inside word-timing tags, which wastes context and buries the text. This plugin fetches the subtitles in the language the video is spoken in and writes a transcript in timestamped paragraphs, so the agent can summarize, quote, and cite moments. It fetches only the transcript unless you want the video file. See the [plugin guide](plugins/youtube/README.md) for parameters and limits.

### Why upstream-check?

A teammate changes `AGENTS.md`. You open OMP before fetching, and the agent starts with yesterday's rules. `git status` can still say “up to date” because it only knows about your last fetch. Upstream Check asks the remote directly. Move the conversation to another checkout and the warning follows the new directory. [See the warning and how to update safely](plugins/upstream-check/README.md#example).

## Manage your installation

Installations are user-scoped by default. To install only for the current project instead:

```sh
omp plugin install --scope project model-prompt@syncriix
```

To check the latest catalog and explicitly upgrade:

```sh
omp plugin marketplace update syncriix
omp plugin upgrade model-prompt@syncriix
```

Restart OMP after an upgrade. Refreshing the catalog alone does not upgrade installed code. This repository adds no automatic updater; OMP's own marketplace update policy remains yours to configure.

To remove the plugin:

```sh
omp plugin uninstall model-prompt@syncriix
```

If installed in both scopes, specify `--scope user` or `--scope project` when uninstalling. Restart OMP afterward. Prompt files live separately from the installed plugin; remove or archive them yourself if no longer needed.

### Switch extensions independently

Open `/extensions` to toggle one installed extension without affecting the others. In `config.yml`, each ID is `extension-module:` followed by the plugin name from the [catalog](#plugin-catalog). For example, to turn off just the YouTube extension, add this entry to `disabledExtensions`:

```yaml
disabledExtensions:
  - extension-module:youtube
```

**Upgrading from `extension-module:src`?** That shared ID no longer disables the four renamed extensions. Before upgrading, add the individual IDs you want to keep disabled. Keep `extension-module:src` for any older or unrelated extensions that still use it. [Migration details](CHANGELOG.md#independent-extension-controls).

## Contributing

[Issues](https://github.com/Syncriix/omp-plugins/issues) and [pull requests](https://github.com/Syncriix/omp-plugins/pulls) are welcome. Start with the [contribution guide](CONTRIBUTING.md) for local setup, tests, and verification.

Use the [bug report](https://github.com/Syncriix/omp-plugins/issues/new?template=bug_report.yml) or [feature request](https://github.com/Syncriix/omp-plugins/issues/new?template=feature_request.yml) form. Never include credentials or private prompt content.

Run `bun run verify` to [check the whole marketplace](CONTRIBUTING.md#work-locally). See [PR checks and cleanup](CONTRIBUTING.md#pull-requests-and-ci) and [how to release a plugin](CONTRIBUTING.md#release-a-plugin). For coding agents, start with [AGENTS.md](AGENTS.md).

See the [changelog](CHANGELOG.md) for releases and [authors](AUTHORS.md) for credits.

## Credits and license

- **Original plugin:** [pi-model-prompt](https://github.com/lukemelnik/pi-model-prompt) by **Luke Melnik**, MIT licensed. Original copyright is preserved in the [plugin license](plugins/model-prompt/LICENSE).
- **OMP port:** [Sync / Syncriix](https://github.com/Syncriix), MIT like the original, in the same [plugin license](plugins/model-prompt/LICENSE).
- **Native Voice:** [Sync / Syncriix](https://github.com/Syncriix), [BEERWARE-MIT](plugins/native-voice/LICENSE).
- **Marketplace, strip-autonomy-push, switchboard, youtube and upstream-check:** [Sync / Syncriix](https://github.com/Syncriix), [BEERWARE-MIT](LICENSE).

This is an independent community marketplace, not an official OMP distribution.
