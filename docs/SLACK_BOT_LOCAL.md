# Running the Slack Bot Against a Node-Hosted Control Plane

The Slack bot is a Cloudflare Worker. On Cloudflare it reaches the control plane through a service
binding. A Node-hosted control plane (`docker compose`, AWS, or `node dist/node/main.js`) has no
binding, so the two reach each other over HTTP(S) instead, with the same signed requests:

- The bot calls the control plane at `CONTROL_PLANE_URL` when it has no `CONTROL_PLANE` binding.
- The control plane calls the bot at `SLACK_BOT_URL` (and the Linear bot at `LINEAR_BOT_URL`).

Each URL is a bare origin: `https://…`, or `http://` on a loopback host. Requests are signed with
the per-service secret over method, path, query and body, so the origin can change without breaking
them.

## On one machine

This runs the bot with `wrangler dev` next to a local control plane, with a public tunnel so Slack
can deliver events to it.

1. **Slack app.** In your workspace, create an app from scratch, add the bot scopes listed in
   [Getting Started](GETTING_STARTED.md#slack-bot-optional), install it, and copy the bot token
   (`xoxb-…`) and the signing secret.
2. **Secrets.** Create `packages/slack-bot/.dev.vars` (gitignored):

   ```bash
   SLACK_BOT_TOKEN=xoxb-…
   SLACK_SIGNING_SECRET=…
   ANTHROPIC_API_KEY=…          # or OPENAI_API_KEY / BEDROCK_API_KEY, for the classifier
   SERVICE_AUTH_SECRET=…        # the control plane's SERVICE_AUTH_SECRET_SLACK_BOT
   ```

3. **Control plane.** Set `SERVICE_AUTH_SECRET_SLACK_BOT`, `SLACK_BOT_URL=http://127.0.0.1:8788` and
   an admission allowlist that includes the Slack users' profile emails (`ALLOWED_EMAILS` or
   `ALLOWED_EMAIL_DOMAINS`). The bot links each Slack user to an account by that email.
4. **Bot.** From `packages/slack-bot`:

   ```bash
   npx wrangler dev --config wrangler.local.jsonc --port 8788 --ip 127.0.0.1
   ```

   `wrangler.local.jsonc` points the bot at `http://127.0.0.1:8787` and simulates its KV store and
   completion queue locally.

5. **Tunnel.** `cloudflared tunnel --url http://localhost:8788` prints an `https://` URL.
6. **Slack URLs.** In the app's settings, set **Event Subscriptions** to `<tunnel>/events`, with the
   bot events from [`slack-app-manifest.yaml`](../packages/slack-bot/slack-app-manifest.yaml), and
   **Interactivity** to `<tunnel>/interactions`. Slack checks each URL when you save it, so the bot
   must be running.

Then mention the app in a channel it's in, or message it directly.

Sandboxes still need to reach the control plane. With a provider such as Beams, give the control
plane its own public URL (a second tunnel works) as `WORKER_URL`; see
[Requirements](BEAMS_SANDBOX_PROVIDER.md#requirements).
