# Quickstart: Open-Inspect on your Beams cluster

Run the control plane and web app on your laptop, sign in with your Teleport identity, and run agent
sessions in beams on your own Teleport cluster. About 15 minutes, half of it building the base
Phase. For how the provider works and production setup, see
[BEAMS_SANDBOX_PROVIDER.md](BEAMS_SANDBOX_PROVIDER.md).

## What you need

- A Teleport cluster with Beams (19.x), and a user with the `beam-user` role plus permission to
  create join tokens (for example `editor`).
- `tsh`, `tctl` and `teleport` 18.11 or newer, logged in: `tsh login --proxy=<cluster>`.
- Node.js 24+ and npm, a running Docker engine, `cloudflared`, `sqlite3` and Python 3.
- macOS or Linux. Run everything from the repository root.

Beams started this way run as your own Teleport user, so `tsh beams ls` shows them.

## Steps

1. **Install dependencies and write the local configuration** from your `tsh` login. `init`
   generates every secret into `.beams-local/` (gitignored) and prints the URL you will sign in at.

   ```bash
   npm ci
   scripts/beams-local.sh init
   ```

   | Option           | Default            | Use when                                       |
   | ---------------- | ------------------ | ---------------------------------------------- |
   | `--cp-port N`    | `8787`             | The port is taken                              |
   | `--web-port N`   | `3000`             | The port is taken                              |
   | `--store-port N` | `9000`             | The port is taken                              |
   | `--app-name X`   | `openinspect`      | An app of that name already exists in Teleport |
   | `--phase X`      | `openinspect-base` | Someone else's base Phase has that name        |

2. **Start the object store** (attachments and session checkpoints):

   ```bash
   scripts/beams-local.sh object-store
   ```

3. **Build the base Phase** every beam starts from. It takes a few minutes and runs as you.

   ```bash
   scripts/beams-local.sh phase
   ```

4. **Start these four in separate terminals, in this order.** Each keeps running until you press
   Ctrl-C. You can start them while the Phase builds; sessions need the Phase.

   ```bash
   scripts/beams-local.sh tunnel          # public URL beams connect back to
   scripts/beams-local.sh control-plane   # ready when it logs node_host.listening
   scripts/beams-local.sh web
   scripts/beams-local.sh app-agent       # publishes the web app in Teleport
   ```

   `scripts/beams-local.sh status` shows what is up. If the tunnel restarts with a new URL, restart
   the control plane and web app.

5. **Sign in** at the URL `init` printed, `https://<app name>.<cluster>`, with your Teleport
   identity. Teleport's app launcher may ask you to confirm. Then make yourself the workspace Owner
   and enable exactly the models your cluster serves (no API keys are needed; beams use Teleport's
   model proxy):

   ```bash
   scripts/beams-local.sh owner
   scripts/beams-local.sh models
   ```

6. **Start a session.** Create a session without a repository and send a prompt such as "run
   `uname -a` and tell me the output". The first beam takes about 30 seconds; `tsh beams ls` shows
   it. Archiving the session removes the beam.

## Without a browser

Every step works over HTTP with your app certificate. Run `tsh app login <app name>`; the cert and
key are in `tsh app config <app name> --format=json`. Then, against `https://<app name>.<cluster>`:

| Step             | Request                                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign in          | `POST /api/auth/sign-in/social` `{"provider":"teleport","idToken":{"token":"app-access"}}` (keep the cookie)                                 |
| Create a session | `POST /api/sessions` `{"model":"anthropic/claude-sonnet-5"}`                                                                                 |
| Send a prompt    | `POST /api/sessions/<id>/prompt` `{"content":"..."}`                                                                                         |
| Read the reply   | `GET /api/sessions/<id>`: the turn is done when `timeline.events[].event.type` has `execution_complete`; the answer is in the `token` events |
| Archive          | `POST /api/sessions/<id>/archive` `{}`                                                                                                       |

## Optional

- **Repositories:** install a GitHub App on a test repository, set `GITHUB_APP_ID`,
  `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY` in `.beams-local/control-plane.env` (see
  [GitHub](integrations/GITHUB.md)), and restart the control plane.
- **Web terminal:** turn on **Settings › Sandbox › Terminal**; new sessions show a Terminal link
  that opens a shell in the beam through Teleport.
- **Code editor:** turn on **Settings › Integrations › code-server**; new sessions show a
  code-server link and its password in the sidebar.
- **Commit signing and provenance:** see [GitHub](integrations/GITHUB.md#commit-signing).

## When something goes wrong

| Symptom                                      | Fix                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `no valid tsh login`                         | `tsh login --proxy=<cluster>`; the login may have expired.                                                                           |
| `WORKER_URL is empty`                        | Start the tunnel before the control plane and web app.                                                                               |
| Sign-in page says the assertion is not valid | The control plane logs `teleport_sign_in.assertion_refused` with the reason.                                                         |
| A session fails "model is not enabled"       | Run `scripts/beams-local.sh models`.                                                                                                 |
| `tsh beams add` refused                      | Your Teleport user needs the `beam-user` role.                                                                                       |
| Nothing happens after a prompt               | In the control plane log, look for `beams.beam_started`, then `sandbox.ready`, then `prompt.complete`; check the tunnel is still up. |

## Cleaning up

1. **Archive your sessions first**, in the web app. Stopping the control plane leaves their beams
   running until Teleport removes them (about 11 hours).
2. Stop the four terminals with Ctrl-C.
3. Remove the object store, the app's join token and `.beams-local/`. It prints the command to
   delete the base Phase too.

   ```bash
   scripts/beams-local.sh clean
   ```
