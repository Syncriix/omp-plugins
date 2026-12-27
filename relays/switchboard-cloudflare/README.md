# Switchboard relay for Cloudflare

Self-hosted transport for [Switchboard](https://github.com/Syncriix/omp-plugins/tree/main/plugins/switchboard). Only the host needs a Cloudflare account. Guests connect outbound over WSS. There is no shared relay or public room directory.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Syncriix/omp-plugins/tree/main/relays/switchboard-cloudflare)

The button reads the public `main` branch. It works only after this directory is merged there. Before that, or to deploy a reviewed checkout, use [Wrangler](#deploy-with-wrangler).

## Deploy as the host

1. Review this directory and choose a Cloudflare account where you can deploy Workers, configure secrets, enable `workers.dev` and create Durable Objects. Review [usage and pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/). You control the service and pay for its traffic.
2. Generate a private token **locally**, for example with `openssl rand -hex 32`. Keep the 64 lowercase hex digits in a password manager. This is permission to host on the whole relay. Never put it in a URL, invitation, issue, repository, prompt or build log.
3. Use the [Deploy to Cloudflare button](https://developers.cloudflare.com/workers/platform/deploy-buttons/) above. It copies **only this directory** into a new Git repository and sets up Workers Builds. Review the Git authorization for repository creation and ongoing build access. Limit access to the deployment repository; anyone able to deploy code can read the secret at runtime. Review automatic deployment settings before granting write access.
4. Set **`HOST_TOKEN` as a Worker secret**, not a plaintext variable. Use the prompt from `.dev.vars.example` or open **Workers & Pages → your Worker → Settings → Variables and Secrets → Add → Secret**, then deploy. The placeholder and an absent secret both deny connections. Leave the `PAIRS` binding and `Pair` migration intact. No build command or external database is required.
5. Give the host plugin the **origin** `wss://<worker>.<subdomain>.workers.dev` and the same token. Use only a relay you trust: it sees the host token. Give guests their individual Switchboard invitations privately, **not** the token. To rotate, replace the Worker secret and update the host. End current meetings first; authorization is checked on upgrade, not continuously.

### Deploy with Wrangler

Without the Git integration, an authorized operator with Wrangler can run `wrangler deploy` from this directory, then `wrangler secret put HOST_TOKEN` and paste the token at the prompt. Confirm the target account and Worker name first. Until the secret is set, the Worker denies every connection.

## Try it locally

No Cloudflare account is needed. The Worker and the plugin accept only `wss://`, so `wrangler.jsonc` makes `wrangler dev` serve HTTPS. Create a throwaway token and certificate in this directory. Git ignores both; never put a real token in `.dev.vars.example`.

```sh
umask 077
mkdir -p .wrangler
printf 'HOST_TOKEN=%s\n' "$(openssl rand -hex 32)" > .dev.vars
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 7 \
  -subj /CN=localhost -addext subjectAltName=DNS:localhost \
  -keyout .wrangler/key.pem -out .wrangler/cert.pem
wrangler dev --https-key-path .wrangler/key.pem --https-cert-path .wrangler/cert.pem
```

Use the relay origin `wss://localhost:8787` and the token from `.dev.vars` in the host configuration. Start each test OMP process with `NODE_EXTRA_CA_CERTS` set to the absolute path of `cert.pem`, so that only those processes trust the certificate. Do not turn off TLS verification.

## What it does and does not do

- One hibernating Durable Object per opaque `/v1/<32 lowercase hex digits>` route. The authenticated host connects first and gets `ready`. One guest may join; both get `paired`. A departing guest leaves the host `waiting`; a departing host closes the guest. A new connection with the host token replaces the old host socket and closes its guest, so a host reconnect does not wait for a dead socket to close. A connected guest cannot be displaced by another guest; a guest reconnect may need to wait for its old socket to close.
- The Worker validates the WebSocket subprotocol offers and selects only `switchboard-v1`. It sends the object a fresh request with the role, not the original client headers. Only opaque `E.` text frames of at most 131,072 ASCII characters are forwarded; invalid senders disconnect. This is a frame limit, not a discussion quota.
- No application logs, database writes, message queue or replay. The SQLite migration registers the class; only socket tags and a paired flag survive hibernation. Cloudflare terminates TLS and can observe IPs, routes, headers, handshake data, ciphertext sizes and timing. The host's request headers contain the token: keep request tracing, log drains, header capture and live logs (`wrangler tail`) off. Infrastructure metadata may still be retained.
- Guests do not authenticate at the relay. Knowing a route can let someone occupy the guest slot, **not** gain meeting admission. Even requests for unused routes can consume quota. Monitor costs and consider edge abuse controls. A relay can interrupt or drop traffic. Endpoints handle encryption, invitation redemption, identity checks, consent and recovery; the relay cannot restore a lost meeting.

Before relying on a deployment, use synthetic meetings to check admission, disconnects, reconnects and secret rotation. `node --test test/*.test.ts` (Node.js 24 or newer) checks the pairing logic with fake sockets; it does not exercise the Cloudflare runtime.

[Repository license](https://github.com/Syncriix/omp-plugins/blob/main/LICENSE)
