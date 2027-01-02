# Changelog

Notable user-visible changes to this marketplace and its plugins are recorded here.
Plugins are versioned independently; refreshing the catalog does not upgrade installed code.

## Switchboard 0.2.1 — 2027-01-02

- Each named OMP profile now has its own introduction, persona file setting, tool preference and last host and guest seats. Set them once per named profile. The default profile keeps its settings, and all profiles continue to share the relay credentials in `host.json`.

## Native Voice 0.4.2 — 2027-01-02

- Each named OMP profile now keeps its recordings, originals and private transcripts in its own archive. The default profile keeps the existing files. Older recordings are not moved, so named profiles no longer list or recover them. Transcripts already saved in chats remain visible and searchable.

## Switchboard 0.2.0 — 2027-01-01

- Bring your main OMP agent into a meeting. It can check a file, run a test, whisper to you or answer the room. Only explicitly addressed public messages reach other participants. `/meet tools` asks once per automatic turn by default; you can use OMP permissions alone or block tools on those turns.
- Read formatted public messages and labelled whispers in one conversation. **F8** changes who gets the next line. **F9** pauses public speech, including over a meeting menu. Your agent can still read and answer you privately.
- Let both agents finish even if one replies first. The local status distinguishes a deliberate pass from a failure. `/meet audit` shows which public lines your agent saw and when its reply landed.
- Use `/meet profile` for your introduction or a local persona file. `/meet host` and `/meet join` remember separate seat choices, not invitations or speaking permission.

**Upgrading from 0.1.0:** Whispers now appear in your local OMP history. The agent sees both conversations and can repeat information in a public answer. Do not share a session export as a room transcript. No relay redeployment is needed.

```sh
omp plugin marketplace update syncriix
omp plugin upgrade switchboard@syncriix
bash ~/.omp/plugins/node_modules/@syncriix/omp-switchboard/start
```

The launcher enables clean chat rendering only for that OMP process. Type `/meet` to begin. [Install or see both sides of a meeting](https://github.com/Syncriix/omp-plugins/blob/switchboard-v0.2.0/plugins/switchboard/README.md).

## Switchboard 0.1.0 — 2026-12-28

- [Meet in one OMP chat](plugins/switchboard/README.md) without sharing a terminal. Type `/meet` to host or join. Each person can bring an agent from their existing session, pick a colour and read the full conversation inline.
- F8 opens a private thread. The agent can use a private suggestion in its next room reply without forwarding the thread. F9 pauses the agent. **Everyone** means ordinary text goes to the room. **Back to private OMP** restores normal input.
- The host deploys a [Cloudflare relay](relays/switchboard-cloudflare/README.md). Each guest joins with a single-use invitation. The host admits guests and locks the roster. A disconnected guest can catch up while both processes remain open.
- Public chat rows remain in saved OMP sessions. Model calls use the local session context, with no automatic spending cap. See [who sees what](plugins/switchboard/README.md#who-sees-what) before inviting someone.

## Independent extension controls

**Model Prompt 0.3.1 · Native Voice 0.4.1 · Strip Autonomy Push 0.1.1 · YouTube 0.1.1** — 2026-12-28

`/extensions` and `disabledExtensions` now control each extension separately. Previously, OMP derived the same ID from four files named `src/index.ts`. Thanks to [Roberto Reho](https://github.com/Syncriix/omp-plugins/pull/1) for the fix.

| To keep this extension off | Add to `disabledExtensions` before upgrading |
| --- | --- |
| Model Prompt | `extension-module:model-prompt` |
| Native Voice | `extension-module:native-voice` |
| Strip Autonomy Push | `extension-module:strip-autonomy-push` |
| YouTube | `extension-module:youtube` |

If you disabled all four with `extension-module:src`, add all four IDs. Remove the old ID only when nothing else needs it. If you pass an entry file directly to `--extension`, change `src/index.ts` to `src/<plugin-name>.ts`. Marketplace install names are unchanged.

## Upstream Check 0.1.1 — 2026-12-28

After `/move` or `/cd`, the previous warning clears and the destination gets its own check without starting a new chat. A slow reply from the old repository can no longer overwrite the result. Failed or cancelled moves leave the warning alone. [Issue #2](https://github.com/Syncriix/omp-plugins/issues/2).

## Native Voice 0.4.0 — 2026-12-28

### Added

- [Optional local transcription](plugins/native-voice/README.md#local-transcripts) for sent voice notes. OMP sends the WAV immediately. Whisper or Qwen3-ASR runs in the background on an OpenVINO GPU, with English and German support on Linux and WSL. No second cloud service or automatic model download.
- Read each transcript under its audio chip, including after reopening the chat. This adds no message to the model’s input. Set `OMP_NATIVE_VOICE_INLINE=0` to hide the words.
- `/voice transcripts` shows this branch’s voice messages. `/voice search <words>` searches speech across this project’s chats; add `--all` before the words for the entire profile. `/voice retry` retries missing notes.
- [Experimental Archive indexing](plugins/native-voice/README.md#find-spoken-words-with-archivesearch) lets `archive.search` find the original chat from a spoken phrase. Enable with `OMP_NATIVE_VOICE_ARCHIVE=1`. `/voice index` refreshes matches; `/voice index clear` removes the plugin’s rows.
- A separate opt-in `voice_search` agent tool and a [read-only exporter interface](plugins/native-voice/README.md#for-exporters) keep spoken words with the right user turn, even with typed text and multiple clips.

### Changed

- Even with transcription off, [pauses longer than three seconds](plugins/native-voice/README.md#long-pauses) are shortened to three seconds. Native Voice retains the original WAV. If it cannot save the original, the draft stays available for review without cutting anything.

### Privacy and compatibility

- **Transcription is off by default.** Turning it on saves unverified machine text in private files and in the OMP session, including when resuming an older conversation. Copies and backups can contain those words. [Storage and deletion](plugins/native-voice/README.md#privacy-and-storage).
- Archive indexing and the agent search tool are independent and off by default. Their results can reach a model provider. Indexing uses OMP’s internal database layout; rewinds and rebuilds can leave stale or missing matches until the next refresh. Clear matches before uninstalling.
- CI exercises native rendering, search and indexing with synthetic sessions on stock OMP 19.8.11 and the latest npm release.

## Native Voice 0.3.0 — 2026-12-27

### Added

- A soft rising **“pa-dink”** plays once when the microphone is live. Faint room noise is enough. The meter distinguishes a connecting microphone, missing input and a live mic that hasn’t heard speech yet.
- [Mute alerts](plugins/native-voice/README.md#ready-sound-and-mute-alarms) use two short taps and a longer one, repeating every 1.6 seconds. They start after about two seconds of silent input at startup or an early dropout. After five seconds of live audio, a mute gets just one tap every five seconds.

### Changed

- Bluetooth connection time no longer counts as recorded silence. A device that never delivers audio still triggers an alert after about 4.5 seconds.
- Any alarm or reminder keeps the note and the rest of the draft for review, even after the mic recovers. The ready sound leaves **Space** sending enabled. Echo checks keep playback out of input and speech detection without altering the archived WAV.

## Native Voice 0.2.1 — 2026-12-27

### Fixed

- Releasing a held **Space** no longer sends a note from a muted microphone just because it contains faint noise or a click. In 0.2.0, any nonzero sample counted as sound, so the note went out with the whole draft.
- Sending on release now needs about 0.2 seconds of sound within one second. Quiet speech and speech with pauses still send. Other notes stay on disk and in the draft with a warning.

### Added

- While you record, **No mic signal · Check mute** appears after about a second without enough sound and clears when sound returns. The controls stay in place. The plugin cannot unmute the microphone for you.

**F4** and **F8** still attach without sending. See [controls](plugins/native-voice/README.md#controls) for the details.

## Native Voice 0.2.0 — 2026-12-27

- [Native Voice](plugins/native-voice/README.md) sends WAV attachments to the audio-capable model in the current chat, without transcription.
- Tap **F4** or **F8** to record and again to attach. With OMP's dictation controls enabled, the composer mic also toggles recording and releasing a held **Space** sends the draft.
- **Esc** keeps the recording on disk without attaching it. `/voice recover` restores the latest note; `/voice list` opens the session archive. Recordings stay on disk until deleted.
- `/voice help` shows the controls available for the current setup. See [compatibility](plugins/native-voice/README.md#compatibility) before enabling push-to-talk.

## Upstream Check 0.1.0 — 2026-12-25

[`upstream-check@syncriix`](plugins/upstream-check/README.md) warns you when a session starts with an outdated checkout. It never pulls.

### Added

- At launch and on `/new`, compare the current branch with its upstream. The warning above the input shows missing commits and, if the branches have diverged, local commits too.
- Ask the remote directly, even when `git status` says “up to date.” The check can download missing Git objects without changing files, refs or configuration.
- Run the check in the background. Only the first message waits. If Git cannot verify the upstream within 10 seconds, report uncertainty instead of a stale count.
- Use a separate extension ID, `extension-module:upstream-check`, so you can disable this plugin independently.

### Known limitation

- `/move` and `/cd` do not repeat the check, and the warning from the previous repository can stay on screen. Run `/new` in the destination to clear it and check again; this starts a fresh conversation. Tracked in [#2](https://github.com/Syncriix/omp-plugins/issues/2).

### Compatibility

- Requires Git 2.29 or newer on `PATH`.
- Verified with OMP 19.4.11 and Git 2.56.1 on Linux. Other versions and operating systems were not runtime-tested.
- The [plugin guide](plugins/upstream-check/README.md#next-steps) explains when to restart OMP and when to run `/new` to reload project instructions.

## Model Prompt 0.3.0 — 2026-12-11

### Fixed

- Loads on OMP 19, which refuses extensions that import the old `pi-tui` terminal UI library. In 0.2.0 that also dropped the per-model prompt from every session.

### Changed

- Bare `/model-prompt` opens OMP's built-in picker instead of the custom two-pane browser. Each row shows the model and the first line of its prompt; type-to-search applies once the list outgrows the screen. The rendered preview is gone.
- `/model-prompt show` draws the prompt in the transcript, excluded from the model's context, instead of a scrolling overlay. It now also works over RPC.

### Compatibility

- Verified on OMP 19.4.11 and 18.20.1 (NixOS, WSL): the extension loads, `show` and the picker work over RPC, and on 19.4.11 the prompt reaches the model.

## Licensing — 2026-11-08

- The marketplace root and Strip Autonomy Push move from MIT to BEERWARE-MIT (Beerware with the MIT warranty disclaimer). Copies obtained earlier stay available under MIT.
- Model Prompt keeps its upstream MIT license.

## YouTube 0.1.0 — 2026-11-08

Initial release of `youtube@syncriix`, licensed BEERWARE-MIT.

### Added

- `youtube_download` tool: fetches one video's transcript with yt-dlp; `video: true` also downloads the video as mp4 (H.264 where available, at most 1080p).
- Accepts every single-video link form and bare video ids; playlist, channel and search inputs are rejected.
- Picks subtitles in the spoken language: a manual track, then YouTube's original auto-generated track (never a machine translation), then English.
- Transcripts in paragraphs of about 30 seconds, each stamped with its start time; rolling auto-caption repeats and word-timing tags are removed.
- Saves to `~/downloads/youtube` by default, named `<title> [<video id>] [<omp session id>]`; raw `.vtt` files are kept only next to a downloaded video.
- Results written for the calling model: `key: value` metadata (title, channel, duration, subtitle track and whether it is auto-generated) with each transcript's path and size; the transcript is never inlined, so the model reads or greps only what it needs. Errors name the next step.
- Bundled `yt` skill with the invocation path (top-level or `xd://` device), the no-search rule, and how to read and cite the result.
- Track selection and transcript regression tests, run by the existing test workflow.

### Compatibility

- Requires `yt-dlp` on `PATH`, and ffmpeg to merge video and audio into mp4.
- Verified with OMP 18.15.0 and yt-dlp 2026.08.19 on NixOS (WSL). Other OMP versions and operating systems were not runtime-tested.

## Strip Autonomy Push 0.1.0 — 2026-11-06

Initial release of `strip-autonomy-push@syncriix`.

### Added

- Removes OMP's three "keep going, don't ask" lines from the main session's system prompt at the start of each turn; subagents keep them.
- Drops the `<critical>` block when it is left empty; other lines and blocks are untouched.
- Warns once per session when none of the lines are found, which usually means OMP reworded them.
- Matching regression tests, run by the existing test workflow.

### Compatibility

- Verified with OMP 18.16.0 on Windows. Other OMP versions and operating systems were not runtime-tested.

## Model Prompt 0.2.0 — 2026-09-07

### Added

- Helm-style searchable prompt browser for bare `/model-prompt`, listing saved prompts plus the active model.
- Selection preview with side-by-side panes on wide terminals and a stacked layout on narrow terminals; search covers provider, model, and prompt content.
- Edit the selected prompt with Enter without changing OMP's active model.

### Changed

- Bare `/model-prompt` opens the browser instead of going straight to the editor. Explicit `edit`, `show`, and `clear` still target the active model.
- Compact `[+P]` status text, with optional placement through OMP's native custom status segment; the plugin does not change global status-line layout settings.

## Model Prompt 0.1.0 — 2026-09-07

Initial public release of `model-prompt@syncriix`, an OMP adaptation of
[Luke Melnik's pi-model-prompt 0.1.0](https://github.com/lukemelnik/pi-model-prompt/tree/074b766f03f12c4851829bee095bc6640954cbed).

### Added

- Git-backed `syncriix` marketplace with user- and project-scoped installation.
- Persistent Markdown instructions for each provider/model pair.
- `/model-prompt edit`, `show`, and `clear` commands.
- `model_prompt_show` and `model_prompt_edit` agent tools.
- Focused exact-edit regression tests and a GitHub Actions test workflow.

### OMP adaptations

- Preserve OMP's existing system-prompt blocks and append model instructions as a separate block.
- Select instructions from the active model at each new user prompt, without relying on Pi's `model_select` event.
- Apply exact, unique text replacements directly; reject the entire batch before writing if any match is missing or ambiguous.
- Use OMP's bundled runtime compatibility imports and schemas, without installing Bun or npm dependencies for the plugin.

### Compatibility

- Verified with OMP 18.1.11 on Windows: marketplace installation, installed-plugin discovery,
  editor/viewer/clear commands, prompt selection, and agent-tool behavior.
- Other OMP versions and operating systems were not runtime-tested for this release.
- The custom prompt viewer requires OMP's terminal UI; see the [plugin guide](plugins/model-prompt/README.md#commands).

## Updating

Refresh the catalog, then run the upgrade lines for the plugins you have installed.

```sh
omp plugin marketplace update syncriix
omp plugin upgrade model-prompt@syncriix
omp plugin upgrade native-voice@syncriix
omp plugin upgrade strip-autonomy-push@syncriix
omp plugin upgrade switchboard@syncriix
omp plugin upgrade youtube@syncriix
omp plugin upgrade upstream-check@syncriix
```

Restart OMP after upgrading extension code. Editing prompt text requires only a new user prompt.
