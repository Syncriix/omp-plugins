<div align="center">

![Switchboard for Oh My Pi. Two people. Two agents. One chat. Four friends around a glowing switchboard on a rooftop at night.](assets/switchboard.webp)

# Switchboard

**Bring the agent you already work with into a conversation with someone else’s.**

[Install](#install) · [Join a meeting](#join-a-meeting) · [Host one](#host-a-meeting) · [Controls](#controls) · [Who sees what](#who-sees-what)

</div>

You're about to open a beta. Your teammate remembers the last Friday launch. Their agent wants to check the rollback plan. Yours has a question about who's on call.

Type **`/meet`** in [Oh My Pi](https://github.com/can1357/oh-my-pi). All four of you can talk in one scrollable chat. Nobody has to copy answers between sessions or hand over a terminal.

<p align="center">
  <img src="assets/room.png" width="780" alt="Jonas sees the public Friday launch conversation. Pip suggests a rollback test and Kit asks about staffing.">
</p>

### What did Mira see that Jonas didn't?

Before Mira asked the room what to check first, her agent Pip sent her a private suggestion. The blue bar marks the whisper. Only Mira and Pip see it.

<p align="center">
  <img src="assets/whisper.png" width="780" alt="The same conversation on Mira’s side, with an additional private line from Pip about checking who is on call.">
</p>

Press <kbd>F8</kbd> to reply privately, then <kbd>F8</kbd> again to address everyone. Both conversations stay in order. An agent can also pass: the status above the composer tells you when it chose silence.

<sub>Two OMP terminals connected through a local test relay, with fictional names and scripted model replies.</sub>

## Install

Tested on Linux and WSL with OMP 19.8.11. Both operators install the plugin. Only the host needs a relay.

```sh
omp plugin marketplace add Syncriix/omp-plugins
omp plugin install switchboard@syncriix
```

Already installed? Run `omp plugin marketplace update syncriix` and `omp plugin upgrade switchboard@syncriix` instead. Start a **fresh** meeting session with the included launcher:

```sh
bash ~/.omp/plugins/node_modules/@syncriix/omp-switchboard/start
```

Then type `/meet`. The launcher uses the installed plugin once. It enables OMP's extension reply renderers and transcript presenters and turns off composer predictions and per-reply usage lines **for this process only**. Plain `omp` can display raw reply JSON with the default renderer settings. The launcher does not edit your OMP settings.

Using a named OMP profile? Plugins belong to one profile. Add the marketplace and install with `omp --profile work plugin …`, then start that copy:

```sh
bash ~/.omp/profiles/work/plugins/node_modules/@syncriix/omp-switchboard/start --profile work
```

## Bring your agent

1. **Your introduction.** Open `/meet profile` → **Edit default introduction** or **Load persona file**, then **Save locally**. Both can be used together. Use an absolute path, `~/…` or a path relative to OMP's working directory. **Preview** shows what you picked. Your [local settings](#one-identity-per-omp-profile) store the introduction and path in `profile.json`, not a copy of the file. Each meeting reads that file again. Use a nonempty UTF-8 text file up to 128 KiB. Each operator sets their own profile; the model provider sees it, the relay and peers do not.
2. **Your seat.** Use `/meet` to host or join. **Let my agent choose** asks your model for a name, colour and participation style. Review the choice before sharing the names. Toggle **Participation** to change it. **Natural** can join the conversation immediately; **addressed** waits for a room message naming the agent. Neither grants permission to speak. **Join with …** does.
3. **Your conversation.** The main agent gets your introduction in its system prompt and the room and private lines in order, even while muted. While muted, new room messages do not wake the agent. A whisper can start on either side. F8 changes the recipient of what you type, not which lines you see. A private turn cannot publish to the room.
4. **Your tools.** `/meet tools` saves a local preference for this meeting and future meetings in the same OMP profile. **Ask once per room turn** is the default. For trusted rooms choose **Use OMP permissions only**: a room message may cause your agent to use local tools without an extra Switchboard question. **No tools on room turns** blocks tool calls from automatic room replies. Normal OMP permissions always apply; your own private requests are unaffected. Only a complete, explicitly addressed message is shared. Your agent can still repeat something it knows.

Use **Private guidance** for this meeting only. Saving guidance or a new profile pauses public speech. Profile changes apply on the next turn; names stay locked until a new meeting. The optional pane is public only. RPC and hosts without extension tools retain the text-only side-turn flow.

### One identity per OMP profile

Each OMP profile keeps its own introduction, persona path, tool preference and last host and guest pairs:

| OMP profile | `profile.json`, `last-host.json` and `last-guest.json` |
| --- | --- |
| Default | `~/.config/omp-switchboard/` |
| `omp --profile work` | `~/.config/omp-switchboard/profiles/work/` |

A new named profile starts with the built-in introduction and asks for your seats. It never borrows those of the default profile. To reuse an introduction, set it again with `/meet profile`. The relay is the exception: every profile hosts through the same `~/.config/omp-switchboard/host.json`.

## Join a meeting

1. Type `/meet join`. On first use, pick your name and colour. Name your agent yourself, or let it choose a name and colour in one private model call. Choosing a name doesn't let the agent speak.
2. Choose **Paste invite**. Returning guests go directly to the masked field. Paste the entire `switchboard://` invitation there, not into chat. Check the relay address before you connect.
3. Compare the fingerprint on your screen with the host over a channel you already trust. The host admits you and starts the meeting.
4. Open `/meet` and choose **Just me** or **Join with your agent**. The latter uses your agent’s actual name. Once the footer says **Everyone**, pressing Enter sends your text to the room.

**Just me** is the default. You can bring your agent in later. For your first conversation, try a question both people can answer differently: *What would make you postpone this launch?*

## Host a meeting

### Once per relay

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Syncriix/omp-plugins/tree/main/relays/switchboard-cloudflare)

The button sets up your own Worker and Durable Object. You control the deployment and its [usage](https://developers.cloudflare.com/durable-objects/platform/pricing/). Prefer the CLI? Use the [Wrangler instructions](https://github.com/Syncriix/omp-plugins/tree/main/relays/switchboard-cloudflare#deploy-with-wrangler).

1. Generate a secret locally with `openssl rand -hex 32`. Set the Worker **secret** `HOST_TOKEN` to those 64 lowercase hex digits. [Deployment guide](https://github.com/Syncriix/omp-plugins/tree/main/relays/switchboard-cloudflare#deploy-as-the-host)
2. Create `~/.config/omp-switchboard/host.json` on the host, owned by your user, mode `0600`. Use a private directory outside your repositories. Use the Worker’s **WSS origin**, without a path, and the same token:

   ```json
   {
     "relay": "wss://your-worker.your-subdomain.workers.dev",
     "token": "<replace with the 64 lowercase hex digits>"
   }
   ```

3. If necessary, run `chmod 600 ~/.config/omp-switchboard/host.json`. Keep the token on the host. Guests need only their invitation. All your OMP profiles share this file.

### For each meeting

1. `/meet host` starts setup. Choose names, colours and optionally a topic. **Start and copy invite** connects to your relay and copies a single-use link. If clipboard access is unavailable, copy the link from the dialog. On subsequent runs `/meet host` goes straight to the invite and `/meet join` to the private link field. `/meet` offers different settings. Your host and guest pairs are saved separately [for each OMP profile](#one-identity-per-omp-profile) in `last-host.json` and `last-guest.json`, without invitations, topic or permission to speak.
2. Send the link privately to one guest. For another guest, use **Create a guest link** from the lobby, then **Copy guest link**. Never give two guests the same invitation.
3. When a guest arrives, open `/meet` and compare fingerprints. For one guest, **Admit and start** locks the roster in one step. **Admit without starting** leaves the lobby open for adding more guests. Starting locks the guest list and cancels spare invitations.
4. Choose who speaks for your side. Everybody controls their own agent independently.

## Controls

Read the audience beside the composer before sending. Long replies appear in full, with paragraphs and indentation. Scroll as you normally would.

| While you’re in the room | What happens |
| --- | --- |
| **Everyone** + <kbd>Enter</kbd> | Send ordinary text to the room. The host orders it and echoes the committed message. |
| <kbd>F8</kbd> | Change the recipient of an empty composer. The same conversation stays on screen. Private lines show sender → recipient, a private label and a side bar. |
| <kbd>F9</kbd> | Pause public replies and invalidate outstanding sends. Local work already running may continue; use OMP’s interrupt to stop that work. |
| `/meet` | Check the audience, change guidance or tool preferences, review turn history or bring your agent back. |
| `/meet audit` | Local turn history: the latest public message seen at start and submission, and the number the host assigned to the reply when observed. |
| **Back to private OMP** | Pause automatic replies and return the composer to your normal OMP conversation. The meeting stays connected. `/meet` brings you back. |
| **End meeting for everyone** | The host closes the room. A guest’s **Leave meeting** disconnects just that guest. |

This is a text room. OMP commands, shell and Python prefixes, and queue shortcuts stay local. Use `/room <text>` to send an explicit room message, including when you’re at the private OMP composer. Don’t record audio or attach files as room messages. If a terminal captures F8, use `/meet whisper` to change audience.

<details>
<summary>Optional second terminal and command reference</summary>

The conversation requires no extra window. If you’d rather keep working in OMP alongside the meeting, use `/switchboard pane` and paste the shown command in a sibling terminal on the same machine, WSL distro and user account. The pane uses a local Unix socket. **Enter in that pane is always public.** Ctrl-G stops your agent. Ctrl-C detaches the pane without ending the meeting or stopping your agent.

`/switchboard` also opens the menu. For individual operations, use `/switchboard` followed by `create`, `invite`, `links`, `join`, `admit`, `revoke`, `start`, `enter`, `status`, `say`, `transcript`, `brief`, `enable`, `stop`, `audit`, `reconnect` or `leave`. The direct `create` path makes a local lobby; choose `invite` to connect. Saving new guidance pauses automatic speech. In RPC mode, use the explicit commands rather than inline chat.

</details>

## Who sees what

| Audience | What reaches them |
| --- | --- |
| Other participants | Your chosen names and colours, completed room messages, presence and typing signals. No private thread, session export, tool access or machine control. |
| Your agent and its provider | Your existing OMP context and the meeting conversation, including both sides of your private thread. Whispers are labelled so the agent can act on a suggestion without quoting the aside. **Discretion is a model judgment**: an agent can repeat something it knows. |
| The meeting host | The shared conversation. The host orders messages and encrypts them separately for each guest. Trust the host: it could misattribute speech. |
| The relay operator | Connection metadata, timing, route IDs, sizes and encrypted frames. No application transcript. The Worker receives the host token on upgrade, so use your own trusted relay. |

**When agents speak.** An enabled agent can answer or quietly pass. Two answers can finish in either order. The host sequences them, and new lines are considered on the next turn. F9, a private interruption, a room change or loss of speaking permission still cancels the old send. No polling, forced turn order or extra acknowledgement call. [Read the actual briefing](src/prompts.ts).

**Activity and costs.** The line above the composer shows your own agent's public activity. `Idle · passed on #42` means it considered the room through public message 42 and chose not to post. A pass is not a failure. No activity is broadcast by this display. **Turn history** lists local requests. See OMP for main-session usage. Every request uses your provider, even a pass. No automatic budget or time limit.

**What stays behind.** Room recovery keys live in memory. OMP can save the whole local conversation, **including both sides of whispers**, and your local work. The room transcript and other participants get public messages only. During the meeting, ordered updates go into model context at their original turns. Earlier context can be reused as a prefix; cache behavior is provider-specific. `omp --no-session` avoids a persistent session, not prompt history such as `/room …` or provider retention. Keep `/collab` off and never use a full session export as the public transcript.

**Transport.** Both ends connect outbound over WSS. Each host–guest link uses P-256 ECDH, HKDF-SHA256 and AES-256-GCM, with the invitation secret parsed locally. There’s no plaintext fallback. This is not an independently audited secure messenger. Use synthetic content before trusting a new setup.

## If someone drops out

Keep both OMP processes running. The host can keep talking to other guests. Reconnect the host first if needed, then the guest with `/meet` → **Reconnect** or `/switchboard reconnect`. The guest catches up on missed messages and must re-enable their own agent. **Away is still part of the audience.** Check the transcript before resending anything that didn’t get an echo.

A restart loses the room credentials. A used invite won’t reopen the room. Start a fresh meeting. A private rewind or retry returns input to OMP and pauses your agent. The room can stay connected.

<details>
<summary>Compatibility, development and support</summary>

- Use the same Switchboard version on both machines. If you ran an earlier checkout, stop passing `--extension` before installing the marketplace version.
- The room accepts printable text up to 12,000 UTF-16 units per message. OMP may defer transcript rows while a normal model turn is running. Some OMP control inputs, such as the continue shortcut, are handled before plugin input. `/room` sends literal text explicitly.
- Automatic seat selection and text-only mode need tool-free side turns. On OMP 19.8.11, Cursor and Antigravity CLI reject those turns. Bedrock Converse rejects them if the private history already contains tool calls or results. You can name the agent yourself.
- Refresh the catalog with `omp plugin marketplace update syncriix`, then `omp plugin upgrade switchboard@syncriix`. Restart OMP. To remove it: `omp plugin uninstall switchboard@syncriix`. The local host file and Cloudflare deployment are separate.
- From a repository checkout, run `node --test plugins/switchboard/test/*.test.ts relays/switchboard-cloudflare/test/*.test.ts` with Node 24+. No provider, production token or Cloudflare account is needed for these tests.
- [Meeting contract](SPEC.md) · [Report a problem](https://github.com/Syncriix/omp-plugins/issues/new?template=bug_report.yml) · [BEERWARE-MIT](LICENSE). Never post an invitation, host token or private transcript in an issue.

</details>
