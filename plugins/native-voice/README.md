<div align="center">

# Native Voice

**Send your voice to the model you’re already talking to.**

![A waveform with three controls: hold Space and release to send, tap F4 to record for review, or press Esc to keep the recording for later.](assets/native-voice.svg)

[Install](#install) · [Controls](#controls) · [Sounds](#ready-sound-and-mute-alarms) · [Recover a note](#recover-a-note) · [Privacy](#privacy-and-storage) · [Troubleshooting](#troubleshooting)

</div>

Native Voice adds a WAV attachment to your [Oh My Pi](https://github.com/can1357/oh-my-pi) conversation. The model gets the sound itself, including pauses, emphasis and laughter. No transcription step, no separate voice agent, no switch away from your current tools or context.

> **Two things to know before recording:** releasing a held **Space** can send the **whole draft**, including existing text and attachments. **Esc** keeps a local copy. It does **not** delete the recording.

## Install

You need an interactive OMP session, a working microphone and a model **and provider** that accept audio input. No separate speech model, Node.js installation or FFmpeg setup is needed for recording.

```sh
omp plugin marketplace add Syncriix/omp-plugins
omp plugin install native-voice@syncriix
```

Already added the marketplace? Use `omp plugin marketplace update syncriix` instead of the first command. **Restart OMP** after installation. Reloading the catalog does not load extension code.

### Try it without sending anything

1. In the main chat, run `/voice help` to check the selected model and controls.
2. Tap <kbd>F4</kbd>. Wait for the soft rising **“pa-dink”**, then say a few words.
3. Tap <kbd>F4</kbd> again. Look for an **audio attachment** in the draft, not a transcript.
4. Add text, record another clip, or remove the attachment. Nothing goes to the model until you send.

For example, type *“Which word did I emphasize differently?”* and attach two readings of the same sentence. Send both clips in one turn with <kbd>Enter</kbd>.

## Controls

| What you want | What to do | Result |
| --- | --- | --- |
| Review first | Tap <kbd>F4</kbd> or <kbd>F8</kbd>, speak, then tap again | Attaches a note to the draft. <kbd>Enter</kbd> sends it. |
| Record hands-free | Click the **mic beside Send**, then click again | Same as F4. This is the on-screen mic, not a headset button. |
| Send a quick thought | Hold <kbd>Space</kbd>, wait for the ready sound, speak, then release | Sends the recording **and the current draft**. A normal tap still types a space. |
| Keep it for later | Press <kbd>Esc</kbd> while recording | Stops and saves any captured audio without attaching or sending it. |

### Enable Space and the mic button

F4 and F8 work independently of dictation. Space and the mic use OMP’s **existing dictation controls**. If `/voice help` says they’re off, run this in a shell and restart OMP:

```sh
omp config set stt.enabled true
```

On a supported setup, Native Voice uses those gestures for audio instead of dictation in the main composer. With a text-only model, OMP keeps its normal dictation behavior. If you prefer to review every note, stick to F4 or F8.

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

### Sending and limits

**Space needs to hear something before it sends:** about 0.2 seconds of sound within any one second of the note. Quiet speech and pauses are fine. If there’s only silence, faint noise or a click, the recording stays on disk and in the draft with a warning, and nothing is sent. This checks loudness, not words, so louder background noise can still pass.

**Five minutes per note.** At the limit, recording stops and the note stays in the draft. Start a second clip to continue. A note shorter than 0.3 seconds or cut off by a microphone failure also stays in the draft. If a tool approval interrupts you, finish the approval and press F4 to attach the waiting note.

## Recover a note

Accidentally hit Esc after a long explanation? Run `/voice recover` in the same chat. The latest local recording returns to the draft. It isn’t sent automatically.

| In OMP | Action |
| --- | --- |
| `/voice help` | Show the controls and check whether the selected model advertises audio input. |
| `/voice` | Start or finish a hands-free note. |
| `/voice cancel` | Stop and keep the recording without attaching it. Esc is quicker while recording. |
| `/voice list` | Choose a recording from this session by UTC timestamp and duration, newest first. |
| `/voice recover` | Attach the newest recording, whether previously sent or not. |
| `/voice recover 2` | Attach the second-newest note. Numbers follow the current list order. |

## Privacy and storage

**Recording is local. Sending shares the actual audio with your selected provider.** The plugin doesn’t use a separate transcription service. Normal OMP session storage and your provider’s data policies still apply.

Native Voice saves each nonempty recording as a **24 kHz, mono, 16-bit PCM WAV** when recording stops. That’s about **2.9 MB per minute**. On Linux and WSL the default archive is:

```text
~/.local/share/omp-native-voice/recordings/<session-id>/
```

An absolute `XDG_DATA_HOME` replaces `~/.local/share`. Recordings are grouped by session, not by project directory. The plugin requests owner-only directories (`0700`) and files (`0600`) on POSIX filesystems. **These are ordinary, unencrypted WAVs.**

There’s no automatic cleanup. To delete a note, remove its WAV from the archive. Removing an attachment, clearing a chat or uninstalling the plugin does not delete the archive. Deleting the archive does not erase copies already stored in OMP sessions, backups or provider requests. A crash before the recording stops can lose an unfinished clip.

## Compatibility

Tested with **OMP 19.8.11** on Linux under WSL2, including Tern’s native composer. Other versions, terminals and operating systems can behave differently. Recording is for the interactive main chat, not headless runs or a subagent view.

The Space and mic integration uses OMP’s internal composer and dictation APIs. It adapts those controls in memory, without editing OMP on disk. If those interfaces aren’t available, Native Voice warns you and falls back to attaching files with F4, F8 or `/voice`. **Check `/voice help` after an OMP upgrade** before relying on release-to-send.

## Troubleshooting

| Symptom | Try this |
| --- | --- |
| `/voice` is missing | Run `omp plugin list`, verify `native-voice@syncriix` is installed, then restart OMP. Avoid loading both a development copy and a marketplace copy. |
| No ready sound, only silence or “No mic signal” | Check hardware mute, the default microphone and OS permissions. Under WSL, check Windows input first, then the WSL audio bridge. If the screen shows a live recording but you hear nothing, check the default audio output. |
| Space types spaces or produces text | Check `/voice help`, the selected model and `stt.enabled`. Some terminals don’t deliver hold gestures reliably. Use F4 instead. |
| A path appears instead of an attachment | Cut the WAV path and paste it into the focused main composer. Check for an audio attachment before sending. |
| The provider rejects the audio | Check that this provider route supports audio input and the clip’s size. Switch to a compatible model in the same chat, then use `/voice recover`. |

## Update or remove

```sh
omp plugin marketplace update syncriix
omp plugin upgrade native-voice@syncriix
```

To remove it, run `omp plugin uninstall native-voice@syncriix`. Restart OMP after upgrading or removing it. The archive remains yours.

## Development

From a checkout of `Syncriix/omp-plugins`, use Node.js 24 or newer for the offline tests. They use synthetic samples and mocked controls, not your microphone.

```sh
node --test plugins/native-voice/test/*.test.ts
```

For a local preview without installing the marketplace version, start a separate OMP profile from the repository root:

```sh
omp --profile voice-dev --extension "$PWD/plugins/native-voice/src/index.ts"
```

[Report a problem](https://github.com/Syncriix/omp-plugins/issues) with your OMP version, OS, terminal, model/provider and the gesture you used. Leave out recordings, session dumps and private prompts.

[BEERWARE-MIT](LICENSE) · [Syncriix](https://github.com/Syncriix)
