<div align="center">

# Native Voice

**Send the audio now. Find the conversation later by the words you spoke.**

![A waveform with three controls: hold Space and release to send, tap F4 to record for review, or press Esc to keep the recording for later.](assets/native-voice.svg)

[Install](#install) · [Controls](#controls) · [Recover a note](#recover-a-note) · [Set up transcription](#local-transcripts) · [Search](#search-other-chats) · [Archive](#find-spoken-words-with-archivesearch) · [Privacy](#privacy-and-storage)

</div>

Native Voice adds a WAV attachment to your [Oh My Pi](https://github.com/can1357/oh-my-pi) conversation. The model gets the sound itself, including timing, emphasis and laughter. No transcription step before sending, no separate voice agent, no switch away from your current tools or context.

**New in 0.4.0:** [local transcription](#local-transcripts) puts the words under each sent clip, so you can scroll back and read what you said. Use `/voice search --all blue notebook` to find those words across chats. You can also [include spoken words in `archive.search`](#find-spoken-words-with-archivesearch). Both transcription and Archive indexing are off by default.

**With or without transcription**, [long pauses](#long-pauses) are shortened to three seconds. Native Voice keeps the full recording on your disk.

> **Before you record:** releasing a held **Space** can send the **whole draft**, including existing text and attachments. **Esc** keeps a local copy. It does **not** delete the recording.

## Install

You need an interactive OMP session, a working microphone and a model **and provider** that accept audio input. Recording needs no speech model, Node.js or FFmpeg.

```sh
omp plugin marketplace add Syncriix/omp-plugins
omp plugin install native-voice@syncriix
```

Already added the marketplace? Run `omp plugin marketplace update syncriix` instead of the first command. Then **restart OMP**. Reloading the catalog does not load extension code.

**Try it without sending anything:** run `/voice help` in the main chat. Tap <kbd>F4</kbd>, wait for the [ready sound](#ready-sound-and-mute-alarms), speak and tap <kbd>F4</kbd> again. You’ll see the audio attachment in your draft. Nothing goes to the model until you send.

## Controls

| What you want | What to do | Result |
| --- | --- | --- |
| Review first | Tap <kbd>F4</kbd> or <kbd>F8</kbd>, speak, then tap again | Attaches a note to the draft. <kbd>Enter</kbd> sends it. |
| Record hands-free | Click the **mic beside Send**, then click again | Same as F4. |
| Send a quick thought | Hold <kbd>Space</kbd>, wait for the ready sound, speak, then release | Sends the recording **and the current draft**. A normal tap still types a space. |
| Keep it for later | Press <kbd>Esc</kbd> while recording | Saves the audio without attaching or sending it. |

F4 and F8 need no further setup. Space and the mic use OMP’s **dictation controls**. If `/voice help` says they’re off, run `omp config set stt.enabled true` in a shell and restart OMP. In the main composer, those gestures then record audio instead of dictating. With a text-only model, OMP keeps its normal dictation.

- **“No mic signal · Check mute”** means Native Voice isn't receiving live sound. The plugin can’t unmute a microphone. [An alarm keeps the draft for review](#ready-sound-and-mute-alarms).
- **Space sends only if it heard something:** about 0.2 seconds of sound within one second. Otherwise the note stays on disk and in the draft with a warning. This checks loudness, not words, so loud background noise can pass.
- **Five minutes per note**, long pauses included. At the limit, recording stops and the note stays in the draft. So does a note shorter than 0.3 seconds or cut off by a microphone failure.
- **If a tool approval interrupts you**, finish it and press F4 to attach the waiting note.

### Long pauses

When a recording ends, every pause longer than three seconds is cut to three. Native Voice removes the middle and keeps 1.5 seconds on each side. Every other sample stays as recorded. There’s no setting for it.

Only near-silence, or steady noise clearly quieter than your speech, counts as a pause. Extremely faint speech can still pass for silence, so **the full recording is kept** in `originals/`, under the same file name, whenever something was cut. If it can’t be saved there, nothing is cut, and releasing Space leaves the note in the draft with a warning. The model can’t hear how long a shortened pause really was. If that matters, tell it or send the original.

### Ready sound and mute alarms

**Wait for the soft rising “pa-dink” before you speak.** It plays once per recording: a little record key clicking down, then the latch catching. Native Voice checks the audio, not the headset’s mute switch. Faint room noise is enough. While a Bluetooth headset wakes up, the screen shows “Connecting microphone…”. Time spent waiting for audio buffers doesn’t count as recorded silence.

| When the microphone is silent | What you hear |
| --- | --- |
| From the start | **Two short taps and a longer one** after about two seconds of audio without live input. If the device never opens or stalls while connecting, the alarm starts by about 4.5 seconds. |
| After less than five seconds of live audio | The same alarm after two seconds of missing input. |
| After five seconds or more of live audio | **One short tap** after five seconds of missing input, then one about every five seconds. |

The three taps repeat every 1.6 seconds, with a breather between groups. All alerts stop when live input returns or you stop recording. Each new mute starts a fresh countdown. Normal pauses with room noise count as live audio. Native Voice never unmutes you.

**Any alarm or reminder turns off automatic sending for that recording**, even after sound returns. On Space release, check the draft and press Enter to send. The ready sound does **not** turn off automatic sending. Native Voice checks for echoes of its own sounds so they don’t count as speech.

These sounds play through your default audio output. If it’s muted, watch for “No mic signal · Check mute”. A headset noise gate that sends pure silence can also trigger an alert. “No speech yet · Check mic” means the input is live but very quiet. It doesn’t trigger an alarm.

## Recover a note

Hit Esc by accident? Run `/voice recover` in the same chat. The latest recording returns to the draft and isn’t sent automatically.

| In OMP | Action |
| --- | --- |
| `/voice help` | Show the controls, whether the selected model accepts audio, and the transcription status. |
| `/voice` | Start or finish a hands-free note. `/voice cancel` works like Esc. |
| `/voice list` | Choose a recording from this session, newest first. |
| `/voice recover` | Attach the newest recording, whether sent before or not. `/voice recover 2` attaches the second in the list. |

These commands offer the shortened note. **To send the full recording**, find the same file name under `originals/` in the [archive](#privacy-and-storage) and paste its path into the main composer. No file there means nothing was cut. An original sent this way isn’t transcribed.

## Local transcripts

**Optional and off by default.** Native Voice transcribes sent notes in the background. The model gets the audio immediately, not a second message. Explicit search results can enter model context if you enable [Archive indexing](#find-spoken-words-with-archivesearch) or [the agent’s search tool](#let-the-agent-search).

> **This changes what your session files contain.** Each transcript is also saved inside the OMP session, so every copy, sync or backup of that file holds unverified machine words. That includes older sessions you resume, and you can’t turn it off separately. Read [Where the words are stored](#where-the-words-are-stored) first.

### Choose a model

You need Linux or WSL and a GPU that OpenVINO can use: Intel graphics, integrated or discrete. Native Voice never downloads a model, so you fetch one yourself:

| Model | Choose it for | `openvino-genai` | Hears at once | Weights |
| --- | --- | --- | --- | --- |
| `OpenVINO/Qwen3-ASR-1.7B-int8-ov` | Accuracy first | 2026.5.1.0 | Up to 80 seconds | About 2.4 GB |
| `OpenVINO/whisper-large-v3-turbo-int8-ov` | Speed first | 2026.3.0.0 | Up to 29 seconds | About 0.83 GB |

That’s a starting point, not a promise. Which one hears you better depends on your voice, microphone and language. Version 2026.5.1.0 runs both.

**The folder decides the engine.** If `model_type` in its `config.json` is exactly `qwen3_asr`, Native Voice uses Qwen3-ASR. It loads every other folder as Whisper, so that must be a multilingual Whisper model in OpenVINO format.

**The model runs only on the GPU.** Without one, transcription pauses instead of falling back to the CPU. Loading, audio preparation and tokenization use the CPU as usual. The first clip pays the model’s startup cost. Notes already waiting share that load, then the worker exits as soon as the queue is empty. Plan for more GPU memory than the weights take.

### Set up

The commands use Qwen3-ASR. For Whisper, replace the version and the model name with those from the table.

**Linux.** Install your GPU’s driver with its OpenCL runtime. Your user needs access to `/dev/dri/renderD*`, often through the `render` group.

```sh
python3.12 -m venv /path/to/asr-venv
/path/to/asr-venv/bin/python -m pip install openvino-genai==2026.5.1.0 huggingface_hub
/path/to/asr-venv/bin/hf download OpenVINO/Qwen3-ASR-1.7B-int8-ov --local-dir /path/to/models/Qwen3-ASR-1.7B-int8-ov

# in your shell profile
export OMP_NATIVE_VOICE_MODEL=/path/to/models/Qwen3-ASR-1.7B-int8-ov
export OMP_NATIVE_VOICE_PYTHON=/path/to/asr-venv/bin/python
```

**WSL.** A Windows Python reaches the GPU, while the worker stays in Linux and needs `python3` there. Run this in PowerShell, with a current Windows GPU driver:

```powershell
py -3.12 -m venv C:\path\to\asr-venv
C:\path\to\asr-venv\Scripts\python.exe -m pip install openvino-genai==2026.5.1.0 huggingface_hub
C:\path\to\asr-venv\Scripts\hf.exe download OpenVINO/Qwen3-ASR-1.7B-int8-ov --local-dir C:\path\to\models\Qwen3-ASR-1.7B-int8-ov
```

Then add this to your shell profile in WSL:

```sh
export OMP_NATIVE_VOICE_MODEL=/mnt/c/path/to/models/Qwen3-ASR-1.7B-int8-ov
export OMP_NATIVE_VOICE_GPU_PYTHON=/mnt/c/path/to/asr-venv/Scripts/python.exe
```

**Check the GPU** from the shell that starts OMP. Under WSL, use the path of the Windows `python.exe`:

```sh
/path/to/asr-venv/bin/python -I -c "import sys; sys.modules['openvino_telemetry'] = None; import openvino; print(openvino.Core().available_devices)"
```

The list must contain `GPU` or `GPU.0`. Like the worker, this command keeps OpenVINO’s telemetry off.

**Restart OMP**, run `/voice help`, send a short note in a throwaway chat and read it with `/voice transcripts`. Settle on a model there, because a saved transcript [isn’t replaced later](#redo-or-turn-off).

| Environment variable | Value | If unset |
| --- | --- | --- |
| `OMP_NATIVE_VOICE_MODEL` | Model folder. **Turns transcription on.** | Off |
| `OMP_NATIVE_VOICE_PYTHON` | Linux Python for the worker, and for recognition unless the next variable is set | `python3` on `PATH` |
| `OMP_NATIVE_VOICE_GPU_PYTHON` | WSL only: Windows `python.exe` for recognition | Recognition runs in the worker’s Python |
| `OMP_NATIVE_VOICE_LANGUAGE` | `auto`, `en` or `de` | `auto` |
| `OMP_NATIVE_VOICE_VOCAB` | UTF-8 text file of at most 8 KiB, with terms separated by commas or line breaks | No vocabulary |
| `OMP_NATIVE_VOICE_INLINE` | `0` hides transcripts in your messages | On |
| `OMP_NATIVE_VOICE_ARCHIVE` | `1` enables [Archive indexing](#find-spoken-words-with-archivesearch) across the active profile | Off |
| `OMP_NATIVE_VOICE_SEARCH` | `1` enables the [agent’s search tool](#let-the-agent-search) | Off |

Paths must be absolute and exist, and under WSL they’re written as WSL sees them. Restart OMP after every change. The vocabulary is a hint: it can help with names but also pulls the text toward them, so keep it short.

### Languages

**Only English and German are supported.** `en` and `de` fix the language for every note. `auto` lets the model guess it, which can go wrong, above all for short clips. If the model hears any other language, Native Voice transcribes that part again in the language of the part before it, or as German at the start of a note.

**Swiss German has no setting of its own, and neither model is proven for it.** Don’t count on your exact words. If your notes are all German or Swiss German, set `de`.

### Read the words in your message

When a transcript is ready, its words appear under the audio chip in the message you sent. No heading, no extra chat turn. With multiple clips, each gets its own words. A clip without a transcript stays as it was.

Reopening the chat shows the saved words again, even if transcription is now off. They’re a display-only addition: the model and the draft used for Edit & resend still get the original message. **Copy message** can include the displayed words. Anyone who sees your screen, shared terminal stream or scrollback can read them.

Set `OMP_NATIVE_VOICE_INLINE=0` and restart OMP to hide inline text without changing transcription or search. This uses OMP’s internal prompt renderer. If that interface changes or a clip can’t be matched safely, use `/voice transcripts` instead.

### Read and search

| In OMP | Action |
| --- | --- |
| `/voice transcripts` | List this branch’s sent voice messages, newest first. Pick one to read your typed text and each clip’s transcript. |
| `/voice transcripts <text>` | List only messages whose typed text or transcripts contain this exact text, ignoring case. |
| `/voice search <words>` | Find spoken words in [this project’s chats](#search-other-chats). |
| `/voice search --all <words>` | Find them in every project of the active OMP profile. |
| `/voice retry` | Try missing and failed clips again, and resume after a pause. Never replaces a transcript. |

`/voice transcripts` covers only the active branch of this session. Reading and searching work with transcription off, too. The transcript viewer identifies machine text and missing clips. Even without a heading in the chat, the words are **unverified**. Trust the recording, and check a transcript before quoting it.

### Search other chats

`/voice search` finds a spoken phrase in earlier chats. It runs on stock OMP: no custom build, extra database or export.

```text
/voice search blue notebook
/voice search --all blue notebook
```

Pick a match to read the whole message, typed and spoken, and the next reply. The view is read-only. Native Voice adds nothing to the draft, the chat, the session or the model’s context.

> **Sharing the session with `/collab`?** The matches and the message you open aren’t mirrored to guests. The search words you type can still be visible to them, and so can everything `/voice transcripts` opens. If that matters, run `/collab stop` first.

- **What matches:** your words in the same order within one note’s transcript, up to 256 characters, ignoring case and extra spaces. A space also matches punctuation followed by a space, so `blue notebook` finds “blue, notebook”. Punctuation you type must be in the transcript, so leave out quotation marks. Typed text and notes without a transcript aren’t searched.
- **Where it looks:** the active branch of each chat saved for the exact folder you’re working in, including this one. A subfolder or another checkout is another project. `--all` goes before the words and covers every project in the active OMP profile, but no other profile. Subagent chats are left out.
- **Order:** the most recently active chat first, then its newest match. You get at most 30, so use a longer phrase if yours is missing. A forked chat can repeat a message.
- **Skipped chats:** a chat file that is damaged or keeps changing is left out and counted as “could not be read”. Your words may be in it.
- **No model needed:** this command reads saved chats on demand, without a speech model, GPU or extra index.

### Find spoken words with `archive.search`

**Experimental, off by default.** To include machine transcripts in OMP’s normal search, start the main interactive chat with:

```sh
OMP_NATIVE_VOICE_ARCHIVE=1 omp
```

Run `/voice index` for an immediate refresh, or let the background pass finish. Check `/voice help` for status. From another chat, ordinary Archive queries can now return the **original session**:

```js
await archive.search("blue notebook", { project: "*" })
```

Omit `project` to search just the current project. Search follows OMP’s own matching rules. Use `/voice search --all blue notebook` to read the surrounding conversation: stock `archive.transcript` still ignores the attached metadata. A session OMP considers empty can be absent from results.

This setting **copies unverified speech across all projects in the current profile into OMP’s `transcripts.db`**. Any Archive client using that profile can retrieve it, including agents without `voice_search`. Results can be sent to a provider and saved in the asking chat. The plugin does not rewrite past messages, titles or recaps.

Native Voice checks saved branches at startup, on navigation and when transcripts arrive. It uses OMP’s internal SQLite layout, not a stable extension API. It refuses unfamiliar schemas and unsafe stores. **Updates are asynchronous:** a rewind, a deletion, another open process or an index rebuild can leave stale or missing hits. Run `/voice index` after changes outside the chat. If you cannot tolerate a discarded phrase being temporarily discoverable, leave this off and use `/voice search`.

**To remove the matches:** close other OMP processes on the profile, run `/voice index clear` and check its result, then unset `OMP_NATIVE_VOICE_ARCHIVE` and restart. Clearing pauses indexing in this process and removes only Native Voice’s search rows. This is not secure erasure: database pages, backups and prior results may retain text. Source transcripts stay intact. Turning off the flag or uninstalling alone does not remove matches.

### Let the agent search

**Off by default**, and `/voice search` doesn’t need it. To give the agent the `voice_search` tool, set `OMP_NATIVE_VOICE_SEARCH` to exactly `1` before OMP starts:

```sh
OMP_NATIVE_VOICE_SEARCH=1 omp      # for one run
export OMP_NATIVE_VOICE_SEARCH=1   # or always, in your shell profile
```

> **This shares your words with the chat’s model.** Whatever the tool returns goes to the selected provider, under its data policies, and is saved in that chat’s session. With `allProjects`, that can include words from unrelated projects. With `context`, it includes what you typed and what the model replied.

Then ask in the main chat, for example: “Search my voice notes in all projects for *blue notebook* and show the context.” The agent can call the tool with `{ "query": "blue notebook", "allProjects": true, "context": true }`.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `query` | Required | The spoken phrase. It matches like `/voice search`. |
| `allProjects` | `false` | `true` searches every project in the active OMP profile. |
| `context` | `false` | `true` adds the whole message, typed and spoken, and the next reply. Long ones are cut. |
| `limit` | `10` | Number of hits, from 1 to 30. |
| `sessionId`, `entryId` | None | Narrow the search to a session or message from an earlier hit. `query` must still match, in the same scope. |

Each hit has a short excerpt, the original session and entry IDs, and the time of the message. The result is marked as unverified machine text and counts chats that couldn’t be read. OMP registers the tool for subagents, too, but it refuses every caller except the main agent.

It counts as read-only, so **OMP doesn’t ask before each search**. To be asked, add this to OMP’s `config.yml`:

```yaml
tools:
  approval:
    voice_search: prompt
```

### Where the words are stored

The two sources for a transcript are:

1. **A private file**, `transcripts/<sha256>.json` in the [archive](#privacy-and-storage), one for each distinct audio.
2. **Entries in the OMP session**, of type `custom` with the `customType` `native-voice-transcript`, one for each time you sent the note, on each branch.

**The session’s copy takes precedence** over the private file. It stays readable without the WAV, without the private file and on another machine, and copies and forks of the session take it along. Deleting the private file or the WAV doesn’t erase it, and Native Voice has no command that does.

OMP doesn’t send these entries to the model as messages. They aren’t secret: anyone who can read a session can read its words, and so can an agent with access to your files, even with its [search tool](#let-the-agent-search) off. With the tool on, the words it returns are also saved in the chat that asked for them.

### Queue and retries

Native Voice checks the active branch when you open a session, move to another branch, send a voice note or run `/voice retry`. It transcribes one clip at a time, newest first, and the same audio only once.

A failed clip is retried after 30 seconds and again after 2 minutes, then waits for `/voice retry`. A clip whose WAV is missing or changed, or that has no recognizable words, waits for it right away. A setup problem or a missing GPU pauses the whole queue until `/voice retry`. Quitting OMP stops the worker. Unfinished clips are queued again when you resume.

### Redo or turn off

**A transcript in the session stays as it is on that branch**, whatever you change, delete or retry. To redo a note that isn’t saved in the active branch yet, quit OMP, delete its private file but keep the WAV, then open the branch again. To turn transcription off, unset `OMP_NATIVE_VOICE_MODEL` and restart OMP. Existing transcripts stay.

### For exporters

`src/transcripts.ts` is a read-only API for tools that turn a session into text. It also works with transcription off. Give `voiceTurns` the whole active branch and join the result by `entry.id`:

```ts
import { voiceTurns } from "/path/to/native-voice/src/transcripts.ts";

const branch = ctx.sessionManager.getBranch(); // the active branch only, in order
const voices = new Map(voiceTurns(branch).map(turn => [turn.entryId, turn]));
// renderEntry is your ordinary rendering. It must skip custom entries, or transcripts appear twice.
const turns = branch.map(entry => voices.get(entry.id) ?? renderEntry(entry)).filter(turn => turn !== undefined);
```

- **A `VoiceTurn`** stands for one sent message with voice notes. `text` is ready to use: typed text and clips in their original order, with every clip labeled and machine words quoted with `> `. `parts` holds the same as data, with `transcript` undefined if unavailable. Other attachments are left out.
- **Always pass the branch.** A transcript’s entry comes later than its message, so `voiceTurn(entry)` alone misses everything saved in the session.
- **The private file is the fallback** for notes without a session entry, so an export can contain words that aren’t in the session file. It comes from the archive of the profile in `OMP_PROFILE`, or the default one. Outside OMP, set that variable to export a named profile’s chats.
- **Have a person screen the export** before it’s shared, published or indexed.

If you read session files directly, rebuild the active branch first. An entry’s `data` is a `TranscriptEntry`: `entryId` names the user message, `index` the audio block in its content, and `transcript` is the exported `Transcript` type. Its `engine` is `openvino-qwen3-asr` or `openvino-whisper`, so accept both. Its `language` is the requested one, not a detected one. Transcripts of more than 500,000 characters stay in the private file only.

## Privacy and storage

**Recording is local. Sending shares the actual audio with your selected provider.** Transcription uses your own GPU and never adds a second message. Both [Archive indexing](#find-spoken-words-with-archivesearch) and the [agent’s search tool](#let-the-agent-search) can expose spoken words to a model through search results. Session exports and backups can include [saved transcripts](#where-the-words-are-stored).

Each recording is saved as a **24 kHz, mono, 16-bit PCM WAV**, about **2.9 MB per minute**. The archive on Linux and WSL is `~/.local/share/omp-native-voice`, or the same folder in an absolute `XDG_DATA_HOME`:

```text
recordings/<session-id>/<clip>.wav   each note
originals/<session-id>/<clip>.wav    full recording, only if a pause was cut
transcripts/<sha256>.json            transcript, only if one was made
```

**Each named OMP profile has its own archive**, in `profiles/<name>/` inside that folder, with the same three folders. The default profile uses the paths above. `/voice list`, `/voice recover`, transcription and private transcripts use only the archive of the active profile. Native Voice never looks in another one and never moves files between them.

> **Did you record in a named profile before it had its own archive?** Those files stay in the default profile’s folders, so `/voice list` and `/voice recover` no longer show them in the named profile. The sent audio and the transcripts saved in its chats stay there and stay searchable.

These files and folders are created for your user only (`0600` and `0700`) on POSIX filesystems. **They are not encrypted**, and anything that backs up or syncs them copies what you said. The transcription worker gets only basic variables from OMP’s environment, such as `PATH` and `HOME`, never your API keys. A crash while recording can lose the unfinished clip.

### Delete a note

Uninstalling does not delete recordings or transcripts. If you enabled [Archive indexing](#find-spoken-words-with-archivesearch), run `/voice index clear` **before** removing the plugin. To delete a note:

1. Quit OMP in every window, so that no worker writes a transcript afterwards.
2. Find the WAV under `recordings/` in the [archive of that OMP profile](#privacy-and-storage). Its name ends in 16 hex digits, which `/voice transcripts` shows, too.
3. Delete that file **and** the one with the same name under `originals/`, if there is one.
4. Under `transcripts/` in the same archive, delete the JSON file whose name starts with the same 16 digits, if there is one.

If you delete only the transcript, it can come back while the WAV exists. **None of this erases what sessions, backups or providers already hold.** The sent audio and saved transcripts stay in the OMP session, its forks and copies. Words that the agent’s search tool returned stay in the chat that asked for them. To remove them, delete those whole sessions. Don’t cut single lines out of a session file, because later entries link to earlier ones.

## Compatibility

Tested with **OMP 19.8.11 and 19.8.15**. Recording works in the interactive main chat, not in headless runs or a subagent view. Microphone controls were tested on Linux under WSL2 with Tern’s native composer, and GPU transcription through a Windows Python under WSL with the versions in the [model table](#choose-a-model).

Space and the mic rely on OMP’s internal composer and dictation APIs, adapted in memory. If those change, Native Voice warns you and falls back to F4, F8 and `/voice`. **Check `/voice help` after an OMP upgrade** before relying on release-to-send.

`/voice search` and `voice_search` use functions exported by OMP. The optional `archive.search` integration also relies on the stock index layout. If it stops working after an upgrade, recording and the other searches work independently.

## Troubleshooting

| Symptom | Try this |
| --- | --- |
| `/voice` is missing | Check that `omp plugin list` shows `native-voice@syncriix`, then restart OMP. |
| Only silence or “No mic signal” | Check hardware mute, the default microphone and OS permissions. Under WSL, check Windows input first, then the WSL audio bridge. |
| Space types spaces or produces text | Check `/voice help`, the selected model and `stt.enabled`. Some terminals don’t deliver hold gestures reliably. Use F4 instead. |
| A path appears instead of an attachment | Cut the WAV path and paste it into the focused main composer. |
| The provider rejects the audio | Check that this provider route supports audio input and the clip’s size. Switch models in the same chat, then use `/voice recover`. |
| Transcription paused: the worker could not run | Check the model folder, its `openvino-genai` version and the vocabulary file. Under WSL, check that the Windows `python.exe` starts from your shell. Then run `/voice retry`. |
| Transcription paused: no GPU | Run the [GPU check](#set-up). Update the driver or, on Linux, check access to `/dev/dri/renderD*`. Then run `/voice retry`. |
| A transcript is wrong | Trust the recording. For later notes, set the language, add names to the vocabulary or try the other model. |
| `/voice search` finds nothing | Try fewer words, because the machine text can differ from what you said. Add `--all` for other projects. A note without a transcript can’t be found: in its own chat, check `/voice transcripts`. |
| `/voice index` can’t refresh | Read `/voice help`. Let stock `archive.search` initialize the index and retry. Check that the OMP profile is private and owned by your account. Don’t delete the database to force an update. |
| The agent has no `voice_search` | Check that `OMP_NATIVE_VOICE_SEARCH` is exactly `1` in the shell that starts OMP. Restart OMP and ask in the main chat. |

## Update or remove

If you enabled [Archive indexing](#find-spoken-words-with-archivesearch), clear the voice matches **before** disabling or removing the plugin. To upgrade a marketplace installation:

```sh
omp plugin marketplace update syncriix     # refreshes the catalog only
omp plugin upgrade native-voice@syncriix   # installs the catalog’s version
```

**Then restart OMP.** Until you do, the old code and settings stay active. See the [release history](https://github.com/Syncriix/omp-plugins/blob/main/CHANGELOG.md) for changes between versions.
If you previously disabled Native Voice with `extension-module:src`, add `extension-module:native-voice` to `disabledExtensions` before upgrading to keep it off.

| To turn off | Do this, then restart OMP |
| --- | --- |
| Inline words | Set `OMP_NATIVE_VOICE_INLINE=0`. |
| New transcripts | Unset `OMP_NATIVE_VOICE_MODEL`. Saved transcripts remain readable. |
| Archive indexing | Run `/voice index clear`, then unset `OMP_NATIVE_VOICE_ARCHIVE`. |
| Only the agent’s search tool | Unset `OMP_NATIVE_VOICE_SEARCH`, also in your shell profile. `/voice search` stays. |
| The whole plugin | Run `omp plugin disable native-voice@syncriix`. `omp plugin enable native-voice@syncriix` brings it back. |
| The plugin for good | Run `omp plugin uninstall native-voice@syncriix`. |

Recordings, transcripts and words already returned to a chat remain in every case.

## Development

From a checkout of `Syncriix/omp-plugins`, run the offline tests with Node.js 24 or newer and `python3`, or preview the plugin in a separate OMP profile. The tests use synthetic samples and a fake recognizer, not your microphone, GPU or a speech model.

```sh
node --test plugins/native-voice/test/*.test.ts
omp --profile voice-dev --extension "$PWD/plugins/native-voice/src/native-voice.ts"
```

To try the agent’s tool as well, put `OMP_NATIVE_VOICE_SEARCH=1` before `omp`. Restart OMP after each code change. The `voice-dev` profile has its own chats and recordings, so even `--all` finds only notes sent there. To search your usual chats, disable the installed plugin and leave out `--profile voice-dev`. Never load both copies together.

CI tests search, inline rendering and the Archive index against OMP 19.8.11 and `latest` on pull requests, pushes to `main`, manual runs and every Monday. [Run the same checks locally](../../CONTRIBUTING.md#work-locally). They use synthetic sessions and don’t pin or update your installation.

[Report a problem](https://github.com/Syncriix/omp-plugins/issues) with your OMP version, OS, terminal, model/provider and the gesture you used. Leave out recordings, session dumps and private prompts.

[BEERWARE-MIT](LICENSE) · [Syncriix](https://github.com/Syncriix)
