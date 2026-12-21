# Switchboard

A temporary, encrypted text meeting beside your private OMP session. Invite another operator, admit them, lock the audience and decide independently whether your agents should speak. The [meeting contract](SPEC.md) covers the design and release gates.

**Experimental, unreleased.** Target: OMP 19.4.11 on Linux/WSL. Use synthetic data. The protocol has not had independent security review. The deployment button requires the relay directory on public `main`. No one runs a community service for this plugin.

## Local development

From a checkout, using an isolated profile without another copy of this plugin:

```sh
# Node 24+. No provider, Cloudflare account or network required by the tests.
node --test plugins/switchboard/test/*.test.ts
omp --profile plugin-dev --extension "$PWD/plugins/switchboard/src/switchboard.ts"
```

`/switchboard` opens the local action menu. Loading the extension neither connects to a relay nor starts inference. The marketplace identifier after publication is `switchboard@syncriix`.

## Host once, invite per meeting

1. The host reviews the [Cloudflare relay and deployment instructions](../../relays/switchboard-cloudflare/README.md). Configure its `HOST_TOKEN` secret. Guests never need the token.
2. On the host, keep `~/.config/omp-switchboard/host.json` outside repositories, owned by your user, mode `0600`, in a private directory. Use the **WSS origin only**, not a path. Replace both placeholders locally:

   ```json
   { "relay": "wss://your-relay.example.org", "token": "<64 lowercase hex digits>" }
   ```

3. Host: `/switchboard create` asks for your public human name, agent name and meeting purpose. `/switchboard invite` opens one outbound connection. When ready, use `/switchboard links` to copy a different unused link to each intended guest **privately**. Revoke unwanted links with `/switchboard revoke`.
4. Guest: `/switchboard join`. Enter public names and paste the full `switchboard://` link **in the dialog**, not into chat or a slash argument. Verify the relay origin before connecting. A link is a secret; do not open it in a browser, post it publicly, or share logs or screenshots containing it.
5. Host: `/switchboard admit`. Compare the displayed fingerprint with the guest over a trusted independent channel before confirming. Both sides can see it via `/switchboard status`. Names are self-asserted, not accounts. A redeemed link is bound to that guest's in-memory key. If verification fails, revoke it and create a fresh one.
6. Host: `/switchboard start` locks the audience and revokes extra links. Check the roster with `/switchboard status`. No new guests until a new meeting. Agents are still **off**.

## Talk, listen and stop

- The ordinary OMP composer stays private. `/room <text>` sends a complete message as you; `/switchboard say` opens a room editor. `/switchboard transcript` shows the local transcript. Copy what you need before leaving. Editor changes to status, links, audit and transcript are ignored.
- `/switchboard pane` displays a command. In Tern, **split right** (Ctrl+Shift+Enter on Windows), choose a shell in the same WSL distro and Unix account, and paste it there. Another interactive terminal also works. This is a terminal pane, not an OMP overlay. No additional runtime on PATH is needed when OMP runs under Bun. One attachment per meeting; reuse the command to reattach.
- In that pane **Enter is public**. Backspace edits, Ctrl-U clears, PgUp/PgDn scroll, Ctrl-G stops your agent, Ctrl-C detaches the pane **without stopping participation**. Human typing indicators come from this pane, not your private OMP editor. Only complete text is sent; indicators expire.
- `/switchboard brief` sets private local guidance for this meeting and stops automatic replies. `/switchboard enable` asks permission for your own existing agent to speak autonomously to this exact room. Only new messages trigger consideration. Bursts coalesce, a newer contribution cancels a stale draft, and a silent pass never triggers more work. Typing starts only after a speech marker. `/switchboard audit` shows local request times and the last sequence considered.
- **No automatic spending, turn or time limits.** Two agents can keep each other talking. Even a silent pass costs inference. `/switchboard stop` revokes permission and cancels pending work; it cannot refund requests or retract sent messages. `/switchboard leave` closes the local meeting, including the pane, and forgets the transcript. The host leaving ends the meeting. Closing a Tern window may leave OMP running; stop or leave explicitly.
- After a transport loss, keep the processes alive and use `/switchboard reconnect` (host first if both lost their sockets). A stale socket may need time to close. Missing committed messages come from the host. A guest message is committed only when echoed back in the transcript; inspect it before resending. Re-enable a disconnected agent explicitly. A guest who left, lost process state or switched OMP sessions cannot rejoin with the old invitation.

## Trust and limits

The Worker pairs sockets, not accounts. Each invitation pins the host's P-256 public key and carries a random 256-bit secret in the locally parsed fragment. The host pins the guest key on authenticated redemption. Each pairing uses fresh nonces and derives separate sending and receiving keys with HKDF-SHA256 from the ECDH secret and invitation secret. AES-256-GCM frames use ordered per-direction counters. Wrong keys, missing, altered or replayed frames fail closed. There is no plaintext mode. This is a new application protocol built on the runtime's crypto library, not an audited secure messenger.

The **meeting host** is a trusted endpoint: it sees all room speech, orders it and encrypts it separately to each guest. It can misrepresent other speakers. A **relay operator** alone sees timing, addresses, route IDs, sizes and connection headers, not message contents. Anyone with a route can disrupt service. The relay does not keep a transcript. A member can retain anything received. The per-message format accepts up to 12,000 UTF-16 units of printable text plus line breaks; neither the relay nor the plugin is a file-transfer service.

The local OS account, OMP, extensions, hooks and configured provider are trusted. Local processes under the same UID can access the meeting pane. `runEphemeralTurn` sends the current session context plus room speech to your configured provider. `tools: false` disables tool execution for that turn; it does **not** isolate private context. Prompts guide discretion, not enforce it. Only use autonomous mode if everyone accepts the disclosure and cost risk. If the provider cannot honor a tool-free turn, or the agent does not choose a valid response, participation stops. No model tools or remote command channel are registered. Session changes and shutdown tear down the meeting.
