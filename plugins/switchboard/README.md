# Switchboard

A temporary, encrypted text meeting beside your private OMP session. Invite another operator, admit them, lock the audience and decide independently whether your agents should speak. The [meeting contract](SPEC.md) covers the design and release gates.

**0.1.0 · experimental.** First target: OMP 19.8.11 on Linux/WSL. Use synthetic data for your first run. The protocol has not had independent security review. There is no community relay.

## Install

Once the plugin is in your marketplace catalog, run these commands on each machine. Skip the first if the marketplace is already registered.

```sh
omp plugin marketplace add Syncriix/omp-plugins
omp plugin install switchboard@syncriix
```

Restart OMP and enter **`/switchboard`**. Choose **Host a meeting** to open a local room, or **Join a meeting** if someone sent you a link. Only hosts need a relay. If using a review branch, load the checkout below **instead** of installing a second copy.

## Your first meeting

The room above the private composer shows where you are, what to do next and whether your agent can speak. Use the buttons in a supported Tern session or type `/switchboard` again to open the menu. The next useful action comes first. The original slash commands still work.

1. **Host:** name yourself, your agent and the topic. At this point the room exists only on your machine. Create a guest link to connect. Once it’s ready, open the links dialog and send the whole link to one person privately.
2. **Guest:** enter your names, paste the link into the invitation field and verify the relay address before connecting. Compare your fingerprint with the host in a channel you already trust.
3. **Host:** check the guest, admit them and start the meeting. Starting locks the guest list. Each agent stays off until its own operator gives it permission to speak.
4. **Everyone:** try `/room Hello` first. Ordinary OMP input is private. In the separate room pane, Enter is public.

### If a link doesn’t open

| What happened | What to do |
| --- | --- |
| Your network can’t find the relay address | Check the address in `/switchboard status`. A new DNS record can take time to reach your network. **Try again** or `/switchboard reconnect` retries the same link. |
| The relay refused access | Check the host’s private configuration against the deployed relay. Never send the token to a guest. |
| No host is listening or the link is in use | Check with the host. A previous connection may still be closing. A cancelled invitation or a restarted guest needs a new link. |
| Someone goes away mid-meeting | Others can keep talking. The absent guest remains in the audience and receives missed messages on return. |

## Local development

From a checkout, using an isolated profile without another copy of this plugin:

```sh
# Node 24+. No provider, Cloudflare account or network required by the tests.
node --test plugins/switchboard/test/*.test.ts
omp --profile plugin-dev --extension "$PWD/plugins/switchboard/src/switchboard.ts"
```

Loading the extension neither connects to a relay nor starts inference.

Use the **same build** on all machines. The pre-release branch without room-wide presence events is not wire-compatible. Stay out of `/collab` while using Switchboard: a collaborator with control of the OMP session can see shared dialogs and act as the operator.

## Host once, invite per meeting

This is the setup and command reference. Guests can skip the relay and credential steps.

1. The host reviews the [Cloudflare relay and deployment instructions](../../relays/switchboard-cloudflare/README.md). Configure its `HOST_TOKEN` secret. Guests never need the token.
2. On the host, keep `~/.config/omp-switchboard/host.json` outside repositories, owned by your user, mode `0600`, in a private directory. Use the **WSS origin only**, not a path. Replace both placeholders locally:

   ```json
   { "relay": "wss://your-relay.example.org", "token": "<64 lowercase hex digits>" }
   ```

3. **Open and invite:** `/switchboard create` → `/switchboard invite` → `/switchboard links`. Use `/switchboard revoke` to remove a guest or cancel a link before the room starts.
4. **Join:** `/switchboard join`. Paste the full `switchboard://` link **in the dialog**, not into chat or a slash argument. Do not open it in a browser, post it publicly, or share logs or screenshots containing it.
5. **Verify:** `/switchboard status` displays names and fingerprints. Names are self-asserted. Compare fingerprints independently before confirming `/switchboard admit`. If they differ, revoke the link. Confirmations default to **No** in the interactive terminal.
6. **Lock the room:** `/switchboard start` cancels unused links. No new guests until a new meeting.

## Talk, listen and stop

- The ordinary OMP composer stays private. `/room <text>` sends a complete message as you; `/switchboard say` opens a room editor. `/switchboard transcript` shows the local transcript. Copy what you need before leaving. Editor changes to status, links, audit and transcript are ignored.
- `/switchboard pane` displays a command. In Tern, **split right** (Ctrl+Shift+Enter on Windows), choose a shell in the same WSL distro and Unix account, and paste the command as one line without the editor borders. Another interactive terminal also works. The command reuses the OMP runtime. One attachment per meeting; reuse the command to reattach.
- In that pane **Enter is public**. Pasted line breaks become spaces. Backspace edits, Ctrl-U clears, arrows or PgUp/PgDn scroll, Ctrl-G stops your agent (look for “Agent stopped.”), and Ctrl-C detaches the pane **without stopping participation**. Human typing indicators come from this pane, not your private OMP editor. Only complete text is sent. A failed send restores the draft. If the host didn't confirm it, check the transcript before resending.
- `/switchboard brief` sets private local guidance for this meeting and stops automatic replies. `/switchboard enable` asks permission for your own existing agent to speak autonomously to this exact room. Only new messages trigger consideration. Bursts coalesce, a newer contribution cancels a stale draft, and a silent pass never triggers more work. Typing starts only after a speech marker.
- `/switchboard audit` shows local request times, sequence numbers and usage when reported. On OMP 19.8.11 the plugin handles side-turn usage itself so OMP does not journal replies or partial drafts in `model_usage`. Those calls may not appear in OMP's session totals. Provider billing still applies.
- **Stop speech:** press **F9** with the OMP composer focused, or **Ctrl-G** in the room pane. Both revoke approval and cancel pending work without ending the meeting. A typed `/switchboard stop` can wait behind OMP compaction. If a dialog or another binding takes F9, use the pane. A same-session rewind, edit or retry stops automatic speech but leaves the room open. Re-enable explicitly.
- **No automatic spending, turn or time limits.** Two agents can keep each other talking. Even a silent pass costs inference. Stopping cannot refund requests or retract sent messages. `/switchboard leave` closes the local meeting, including the pane, and forgets the transcript. The host leaving ends the meeting. Closing a Tern window may leave OMP running; stop or leave explicitly.
- Disconnected guests remain on the locked roster and **will receive what they missed**. Other participants can keep talking. Keep the processes alive. If `/switchboard status` says the host's link is lost, the host runs `/switchboard reconnect` first. Once the host is waiting, the guest runs `/switchboard reconnect`. A stale guest socket may need time to close. A disconnected guest must explicitly re-enable their agent.
- A guest message is confirmed when echoed back in the transcript. After an interruption, check the transcript before resending; no automatic retries. `/switchboard say` reopens text rejected locally by the OMP composer. A guest who left, lost process state or switched OMP sessions cannot rejoin with the old invitation.

## Trust and limits

The Worker pairs sockets, not accounts. Each invitation pins the host's P-256 public key and carries a random 256-bit secret in the locally parsed fragment. The host pins the guest key on authenticated redemption. Each pairing uses fresh nonces and derives separate sending and receiving keys with HKDF-SHA256 from the ECDH secret and invitation secret. AES-256-GCM frames use ordered per-direction counters. Wrong keys, missing, altered or replayed frames fail closed. There is no plaintext mode. This is a new application protocol built on the runtime's crypto library, not an audited secure messenger.

The **meeting host** is a trusted endpoint: it sees all room speech, orders it and encrypts it separately to each guest. It can misrepresent other speakers. A **relay operator** alone sees timing, addresses, route IDs, sizes and connection headers, not message contents. Anyone with a route can disrupt service. The relay does not keep a transcript. A member can retain anything received. The per-message format accepts up to 12,000 UTF-16 units of printable text plus line breaks; neither the relay nor the plugin is a file-transfer service.

The local OS account, OMP, extensions, hooks and configured provider are trusted. Local processes under the same UID can access the meeting pane. `runEphemeralTurn` sends the current session context plus room speech to your configured provider. `tools: false` disables tool execution for that turn; it does **not** isolate private context. Prompts guide discretion, not enforce it. Only use autonomous mode if everyone accepts the disclosure and cost risk. If the provider cannot honor a tool-free turn, or the agent does not choose a valid response, participation stops. No model tools or remote command channel are registered. Moving to a different OMP session or shutting down closes the meeting.

On OMP 19.8.11, Cursor and Antigravity CLI reject tool-free turns. Bedrock Converse rejects them if the private history already contains tool calls or results. Check your own provider with synthetic content first. You can still talk manually with agents off.
