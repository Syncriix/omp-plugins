# Switchboard relay for Cloudflare

Self-hosted transport for [Switchboard](https://github.com/Syncriix/omp-plugins/tree/main/plugins/switchboard). Only the host needs a Cloudflare account. Guests connect outbound over WSS. There is no shared relay or public room directory.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Syncriix/omp-plugins/tree/main/relays/switchboard-cloudflare)

## Deploy as the host

1. Review this directory and choose a Cloudflare account where you can deploy Workers, configure secrets, enable `workers.dev` and create Durable Objects. Review [usage and pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/). You control the service and pay for its traffic.
2. Generate a private token **locally**, for example with `openssl rand -hex 32`. Keep the 64 lowercase hex digits in a password manager. This is permission to host on the whole relay. Never put it in a URL, invitation, issue, repository, prompt or build log.
3. Use the [Deploy to Cloudflare button](https://developers.cloudflare.com/workers/platform/deploy-buttons/) above once this directory is public on `main`. It copies **only this directory** into a new Git repository and sets up Workers Builds. Review the Git authorization for repository creation and ongoing build access. Limit access to the deployment repository; anyone able to deploy code can read the secret at runtime. Review automatic deployment settings before granting write access.
4. Set **`HOST_TOKEN` as a Worker secret**, not a plaintext variable. Use the prompt from `.dev.vars.example` or open **Workers & Pages → your Worker → Settings → Variables and Secrets → Add → Secret**, then deploy. The placeholder and an absent secret both deny connections. Leave the `PAIRS` binding and `Pair` migration intact. No build command or external database is required.
5. Give the host plugin the **origin** `wss://<worker>.<subdomain>.workers.dev` and the same token. Use only a relay you trust: it sees the host token. Give guests their individual Switchboard invitations privately, **not** the token. To rotate, replace the Worker secret and update the host. End current meetings first; authorization is checked on upgrade, not continuously.

Without the Git integration, an authorized operator with Wrangler can run `wrangler deploy` from this directory, then `wrangler secret put HOST_TOKEN` and paste the token at the prompt. Confirm the target account and Worker name first. For local development only, `.dev.vars` is ignored; never put a real token in `.dev.vars.example`.

## What it does and does not do

- One hibernating Durable Object per opaque `/v1/<32 lowercase hex digits>` route. The authenticated host connects first and gets `ready`. One guest may join; both get `paired`. A departing guest leaves the host `waiting`; a departing host closes the guest. A live peer cannot be displaced. A reconnect may need to wait for the old socket to close.
- The Worker validates the WebSocket subprotocol offers and selects only `switchboard-v1`. It sends the object a fresh request with the role, not the original client headers. Only opaque `E.` text frames of at most 131,072 ASCII characters are forwarded; invalid senders disconnect. This is a frame limit, not a discussion quota.
- No application logs, database writes, message queue or replay. The SQLite migration registers the class; only socket tags and a paired flag survive hibernation. Cloudflare terminates TLS and can observe IPs, routes, headers, handshake data, ciphertext sizes and timing. Keep request tracing, log drains and header capture off; infrastructure metadata may still be retained.
- Guests do not authenticate at the relay. Knowing a route can let someone occupy the guest slot, **not** gain meeting admission. Even requests for unused routes can consume quota. Monitor costs and consider edge abuse controls. A relay can interrupt or drop traffic. Endpoints handle encryption, invitation redemption, identity checks, consent and recovery; the relay cannot restore a lost meeting.

Before relying on a deployment, use synthetic meetings to check admission, disconnects, reconnects and secret rotation. Local fake-socket tests do not exercise the Cloudflare runtime.

[Repository license](https://github.com/Syncriix/omp-plugins/blob/main/LICENSE)
