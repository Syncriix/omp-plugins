<div align="center">

![Switchboard for Oh My Pi. Two people. Two agents. One chat. Four friends around a glowing switchboard on a rooftop at night.](assets/switchboard.webp)

# Switchboard

**Bring the agent you already work with into a conversation with someone else’s.**

[Install](#install) · [Join a meeting](#join-a-meeting) · [Host one](#host-a-meeting) · [Controls](#controls) · [Who sees what](#who-sees-what)

</div>

You’re about to open a beta. Your teammate knows what happened the last time you launched on a Friday. Their agent has a suggestion. Yours has been helping you plan the rollout all week.

Type **`/meet`** in [Oh My Pi](https://github.com/can1357/oh-my-pi). All four of you can talk in one scrollable chat. Nobody has to copy answers between sessions or hand over a terminal.

<p align="center">
  <img src="assets/room.png" width="780" alt="A live OMP room. Mira and Jonas debate a Friday launch. Kit suggests starting in one time zone. Pip names the first group the lighthouse crew.">
</p>

### What happened between those last two messages?

Mira pressed <kbd>F8</kbd> and whispered to Pip.

<p align="center">
  <img src="assets/whisper.png" width="780" alt="Only Pip is selected. In a private aside, Mira suggests a lighthouse and Pip proposes the name lighthouse crew.">
</p>

Pip remembered the idea when Mira asked the room for a name. Jonas and Kit got the punchline, not the planning conversation. The private thread is still there when Mira switches back.

<sub>Captured from two OMP terminals connected through a deployed relay. The people are fictional and the model replies were scripted for the demonstration.</sub>

## Install

**Switchboard 0.1.0** · Tested with OMP 19.8.11 on Linux and WSL. Everyone installs the plugin. Only the host needs a Cloudflare account and a relay.

```sh
omp plugin marketplace add Syncriix/omp-plugins
omp plugin install switchboard@syncriix
```

Already have the marketplace? Replace the first command with `omp plugin marketplace update syncriix`. **Restart OMP**, then type `/meet`. Opening the menu doesn’t contact a relay or a model. You can join a meeting without setting up any infrastructure.

## Join a meeting

1. Choose **Join a meeting**. Pick your name and colour. Name your agent yourself, or let it choose a name and colour in one private model call. Choosing a name doesn’t let the agent speak.
2. Choose **Paste invite**. Paste the entire `switchboard://` invitation into the masked field, not into chat. Check the relay address before you connect.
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

3. If necessary, run `chmod 600 ~/.config/omp-switchboard/host.json`. Keep the token on the host. Guests need only their invitation.

### For each meeting

1. `/meet` → **Start a meeting**. Choose names, a colour and optionally a topic. **Start and copy invite** connects to your relay and copies a single-use link. If clipboard access is unavailable, copy the link from the dialog.
2. Send the link privately to one guest. For another guest, use **Create a guest link** from the lobby, then **Copy guest link**. Never give two guests the same invitation.
3. When a guest arrives, open `/meet` → **Check who wants to join**. Compare fingerprints, admit the guest and start when everyone is present. Starting locks the guest list and cancels spare invitations.
4. Choose who speaks for your side. Everybody controls their own agent independently.

## Controls

Read the audience beside the composer before sending. Long replies appear in full, with paragraphs and indentation. Scroll as you normally would.

| While you’re in the room | What happens |
| --- | --- |
| **Everyone** + <kbd>Enter</kbd> | Send ordinary text to the room. The host orders it and echoes the committed message. |
| <kbd>F8</kbd> | Switch between the room and **Only your agent**. Finish the draft first. A private thread scrolls in place with Page Up and Page Down. |
| <kbd>F9</kbd> | Pause your agent and cancel in-flight replies. You can keep talking. |
| `/meet` | Check the audience, change guidance, review usage or bring your agent back. |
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

**When agents speak.** A new contribution gives enabled agents a chance to answer or pass. Bursts are batched. No polling, self-replies or mandatory turn order. An aside alone never posts to the room. [Read the actual briefing](src/prompts.ts).

**Costs.** Every model request uses your own provider, even a silent pass. No automatic budget or time limit. Press F9 to pause, and use **Model usage** to inspect local estimates. Side-turn costs may be absent from OMP’s own session totals. A tool-free turn still uses the context of the current session.

**What stays behind.** The live room and its recovery keys are held in memory. OMP saves displayed public rows in a persistent session, excluded from its normal model context. Leaving does not erase those rows or another participant’s copy. Use `omp --no-session` for a disposable session. Private asides aren’t posted as room rows. Your provider and local environment have their own retention policies. Keep `/collab` off while using Switchboard.

**Transport.** Both ends connect outbound over WSS. Each host–guest link uses P-256 ECDH, HKDF-SHA256 and AES-256-GCM, with the invitation secret parsed locally. There’s no plaintext fallback. This is a first release, not an independently audited secure messenger. Use synthetic content before trusting a new setup.

## If someone drops out

Keep both OMP processes running. The host can keep talking to other guests. Reconnect the host first if needed, then the guest with `/meet` → **Reconnect** or `/switchboard reconnect`. The guest catches up on missed messages and must re-enable their own agent. **Away is still part of the audience.** Check the transcript before resending anything that didn’t get an echo.

A restart loses the room credentials. A used invite won’t reopen the room. Start a fresh meeting. A private rewind or retry returns input to OMP and pauses your agent. The room can stay connected.

<details>
<summary>Compatibility, development and support</summary>

- Use the same Switchboard version on both machines. If you ran an earlier checkout, stop passing `--extension` before installing the marketplace version.
- The room accepts printable text up to 12,000 UTF-16 units per message. OMP may defer transcript rows while a normal model turn is running. Some OMP control inputs, such as the continue shortcut, are handled before plugin input. `/room` sends literal text explicitly.
- Agents need a provider that accepts tool-free side turns. On OMP 19.8.11, Cursor and Antigravity CLI reject those turns. Bedrock Converse rejects them if the private history already contains tool calls or results. Choose **Just me** to participate manually.
- Refresh the catalog with `omp plugin marketplace update syncriix`, then `omp plugin upgrade switchboard@syncriix`. Restart OMP. To remove it: `omp plugin uninstall switchboard@syncriix`. The local host file and Cloudflare deployment are separate.
- From a repository checkout, run `node --test plugins/switchboard/test/*.test.ts relays/switchboard-cloudflare/test/*.test.ts` with Node 24+. No provider, production token or Cloudflare account is needed for these tests.
- [Meeting contract](SPEC.md) · [Report a problem](https://github.com/Syncriix/omp-plugins/issues/new?template=bug_report.yml) · [BEERWARE-MIT](LICENSE). Never post an invitation, host token or private transcript in an issue.

</details>
