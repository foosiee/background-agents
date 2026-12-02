# Teleport Beams Sandbox Provider

`SANDBOX_PROVIDER=beams` runs each session's sandbox in a [Teleport Beam](https://beams.run), a
micro-VM that Teleport starts on demand and removes after at most 11 hours. A beam acts with the
Teleport roles you give it, so what an agent can reach is governed by Teleport's access controls and
recorded in its audit log. The provider runs `tsh`, so it needs the Node-hosted control plane
(`docker compose` or AWS); on Cloudflare every launch fails.

To try it on your own cluster in about 20 minutes, follow the [quickstart](BEAMS_QUICKSTART.md).

## How it works

- **One beam per session.** The control plane starts a beam with `tsh beams add`, runs `launcher.sh`
  in it with `tsh beams exec`, and removes it with `tsh beams rm`.
- **Base Phase.** Every beam starts from one Phase that holds the runtime, Node, Python, uv,
  OpenCode and the launcher under the beam user's home, because a Phase keeps only `/home`. Versions
  are pinned in `packages/sandbox-images/toolchain.json`.
- **Bootstrap.** The launcher gets only a bootstrap URL and a single-use token on stdin. The runtime
  redeems the token over HTTPS for the session environment, then connects over WebSocket, so beams
  must reach `WORKER_URL`.
- **Model proxy.** Each beam's environment points OpenCode at Teleport's model proxy for Anthropic
  and OpenAI, so those models need no API key. See [Models](#models).
- **Idle and archive.** A beam cannot be paused or snapshotted, so on idle or archive the runtime
  stops the agent and uploads a checkpoint, then the control plane removes the beam. The checkpoint
  holds a git bundle per repository (local commits, uncommitted and untracked files) and the
  harness's session (OpenCode's data directory, Pi's sessions). The next prompt starts a new beam
  that clones, restores the checkpoint before setup hooks and the agent start, and resumes the
  agent's conversation. If the checkpoint fails, the beam is discarded as before; if the restore
  fails, the session shows a warning and continues from the clone.
- **Backstops.** A `beamctl` service stops the runtime at the session lifetime plus a grace period,
  and the connect watchdog removes a beam whose runtime never connects.
- **Prebuilt images.** With `BEAMS_PREBUILDS_ENABLED=true` (off by default), Settings › Images
  builds a Phase per repository, `oi-img-<build>-<hash>`, forked from the base Phase (see
  [Pre-built Images](IMAGE_PREBUILD.md)). Each enabled repository holds one Phase, two while it
  rebuilds. The provider deletes only `oi-img-` Phases, never the base Phase.

The in-beam scripts are described in [`packages/beams-infra`](../packages/beams-infra/README.md).

## Requirements

- **Teleport 19 cluster with Beams.** The `beams` target of `packages/control-plane/Dockerfile`
  installs pinned, checksum-verified v19 `tsh` and `tbot`. Keep `TELEPORT_VERSION` at or below the
  cluster's version.
- **A Machine ID bot as the control plane's identity.** A person's `tsh login` works for
  development. The bot:
  - holds the preset `beam-user` role;
  - is created with `spec.direct_unscoped_role_assignment: true`, or `tsh beams add` is refused. The
    field is immutable, needs v19 `tctl`, and has no `tctl bots add` flag, so create the bot from
    YAML (below) or with the Teleport Terraform provider;
  - joins with AWS IAM or `bound_keypair`, not `token`, which direct assignment forbids;
  - sets `allow_reissue: true` on tbot's identity output, or `tsh` fails with "requires reissuable
    credentials".
- **A base Phase built by the bot.** Only a Phase's owner can start beams from it. Rebuild it when
  the runtime, the toolchain or `packages/beams-infra` changes; prebuilt images pick up the change
  on their next rebuild.
- **A public HTTPS URL** for the control plane (`WORKER_URL`). In development a tunnel works; keep
  the admission allowlist narrow while it is public.
- **A GitHub App**, optionally a commit-signing key (see [GitHub](integrations/GITHUB.md)), and
  optionally Slack (see [Slack with a Node-hosted control plane](SLACK_BOT_LOCAL.md)).

```yaml
# bot.yaml -- tctl create -f bot.yaml
kind: bot
version: v1
metadata:
  name: open-inspect
spec:
  roles: [beam-user]
  direct_unscoped_role_assignment: true
```

Build the base Phase from the repository root with an identity from a tbot joined as the bot. It
takes a few minutes and prints `BEAMS_BASE_PHASE=openinspect-base`.

```bash
TSH_FLAGS="-i ./bot-identity/identity --proxy=teleport.example.com:443" \
  packages/beams-infra/build-base-phase.sh openinspect-base
```

## Configuration

Set these on the control plane unless noted.

| Variable                         | Meaning                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------- |
| `SANDBOX_PROVIDER`               | `beams`                                                                               |
| `BEAMS_BASE_PHASE`               | The base Phase name                                                                   |
| `BEAMS_IDENTITY_FILE`            | Identity file passed as `tsh -i`. Empty uses the host's own `tsh login`               |
| `BEAMS_PROXY`                    | Proxy address passed as `tsh --proxy`, `host:443`                                     |
| `BEAMS_TSH_PATH`                 | `tsh` binary. Defaults to `tsh` on `PATH`                                             |
| `BEAMS_SANDBOX_REGION`           | Region beams start in. Defaults to Teleport's choice                                  |
| `BEAMS_SANDBOX_ROLES`            | Comma-separated roles given to every beam. Empty uses the identity's own roles        |
| `BEAMS_PREBUILDS_ENABLED`        | `true` admits prebuilt repository images                                              |
| `BEAMS_MODEL_CREDENTIALS`        | `teleport` (default) uses the model proxy; `openinspect` uses Open-Inspect's own keys |
| `BEAMS_IDENTITY_MODE`            | `shared` (default) or `delegated` (proof of concept)                                  |
| `BEAMS_DELEGATION_BOT`           | Delegated mode: the bot people grant delegation sessions to                           |
| `BEAMS_TBOT_PATH`                | Delegated mode: `tbot` binary. Defaults to `tbot` on `PATH`                           |
| `BEAMS_TBOT_STORAGE`             | Delegated mode: tbot's storage directory                                              |
| `BEAMS_TBOT_JOIN_METHOD`         | Delegated mode: tbot's join method. Defaults to `token`                               |
| `BEAMS_TBOT_TOKEN`               | Delegated mode: the join token name                                                   |
| `TELEPORT_APP_JWKS_URL`          | `https://<proxy>/.well-known/jwks.json`. Enables Teleport sign-in                     |
| `TELEPORT_APP_AUDIENCE`          | The app's `uri`, which Teleport signs as `aud`                                        |
| `ALLOWED_TELEPORT_ROLES`         | Optional. Comma-separated; sign-in requires one of these roles                        |
| `TELEPORT_GITHUB_USERNAME_TRAIT` | Optional. Teleport user trait holding the person's GitHub login                       |
| `TRUST_TELEPORT_APP_ACCESS`      | **Web app.** `true` only when the app is reachable solely through Teleport            |
| `COMMIT_SIGNING_ENABLED`         | `false` turns commit signing off for the deployment                                   |
| `COMMIT_PROVENANCE_TRAILERS`     | `required` signs only commits whose provenance trailers match the session             |

## Identity

### Signing in through Teleport

Publish the web app as a Teleport application, and people sign in with their Teleport identity.
Teleport's access rules decide who can reach it. Register the app with a Teleport app agent, set
`TRUST_TELEPORT_APP_ACCESS=true` on the web app, and set `TELEPORT_APP_JWKS_URL` and
`TELEPORT_APP_AUDIENCE` on the control plane. The web app then trusts the `Teleport-Jwt-Assertion`
header, so it must be reachable only through Teleport.

The control plane verifies the assertion (RS256 or ES256, audience, expiry). When Teleport is the
only sign-in provider, the login page signs in on its own. A refused assertion is logged as
`teleport_sign_in.assertion_refused`, naming the audience when that is the mismatch.

### Whose identity a beam runs as

**Shared (default).** Every beam starts as the control plane's identity, which Teleport records as
the owner. Open-Inspect logs who asked in `beams.beam_started` (`requested_by`).

**Delegated (proof of concept).** Each beam starts as the person who asked. In Settings › Teleport,
the person runs the `tsh delegation create-session --bot=<bot> ...` command shown and pastes the
session id. The control plane mints an identity from it with `tbot` and keeps it only if it acts for
that person. Without a grant, a launch is refused; nothing falls back to the shared identity.
Delegation sessions expire, so people grant them again. Prebuilt images are still built by the
shared identity. A delegation bot with direct role assignment must set `BEAMS_TBOT_JOIN_METHOD` to
`iam` or `bound_keypair`.

### GitHub attribution

A person who signs in only through Teleport has no GitHub identity, so their commits would be
authored as Open-Inspect. The cluster can name their GitHub account instead, on a GitHub App
deployment:

- **User trait.** Put the GitHub username in a Teleport trait such as `github_username` and set
  `TELEPORT_GITHUB_USERNAME_TRAIT=github_username`. The trait reaches Open-Inspect only after the
  person signs in to Teleport again; `tsh app login` alone is not enough.
- **`tsh git login`.** In delegated mode, the control plane also reads the GitHub login that
  `tsh git login` puts in the person's certificates. This needs Teleport's GitHub integration.

Commits are then authored as `<id>+<login>@users.noreply.github.com`, still signed by the
deployment's key, and PRs the App opens mention `@<login>`. The link is the cluster's assertion, not
GitHub's proof: it never grants admission or acts as a credential. Keep the trait under
administrator control. See
[GitHub accounts asserted by Teleport](integrations/GITHUB.md#github-accounts-asserted-by-teleport).

### Provenance trailers

With `COMMIT_PROVENANCE_TRAILERS=required`, the deployment signs a commit only when its trailers
name the session owner (`Requested-by: teleport:<username>`), the session and the beam. The runtime
adds them with Git hooks. See
[Provenance trailers](integrations/GITHUB.md#provenance-trailers-prototype).

## Models

With `BEAMS_MODEL_CREDENTIALS` unset or `teleport`, Anthropic and OpenAI models run through
Teleport's model proxy with credentials Teleport gives each beam. No API key or connected account is
needed.

- Open-Inspect keeps its own credentials for those providers (`ANTHROPIC_*`, `OPENAI_*` and
  `CLAUDE_CODE_OAUTH_*` secrets, connected Claude or ChatGPT accounts) out of the sandbox, where
  they would override the proxy.
- The proxy serves only the models the cluster lists in `tsh apps ls`. Enable only those in Settings
  › Models; any other model fails the turn.
- `opencode/*` models are not routed through Beams. They need their own keys as global secrets.

`BEAMS_MODEL_CREDENTIALS=openinspect` uses Open-Inspect's own keys and accounts instead.

### Pi on Beams

The Pi harness (`harness: "pi"`) runs [Pi](https://github.com/badlogic/pi-mono) 0.73.1 from the base
Phase, under the same keyless rule. It runs the catalog's Claude 5 and GPT-6 models; enable the ones
the cluster serves.

- **Proxy URLs:** Anthropic gets `ANTHROPIC_BASE_URL` as is (Pi appends `/v1/messages`; with `/v1`
  the proxy answers 404). OpenAI gets `OPENAI_BASE_URL` plus `/v1`.
- **Thinking:** Pi 0.73 predates Claude 5, so the runtime's Pi extension rewrites its requests to
  `thinking.type: "adaptive"` with `output_config.effort`. Pi never sends `block_binding`, so **Opus
  5.5 works through Pi**.
- **Tools:** Pi has no MCP client. The runtime's extension serves the `oi` tools and the session's
  MCP servers as Pi tools. Personal (user OAuth) connectors are not started.

## Web terminal

With Settings › Sandbox › Terminal on, the runtime serves its terminal on port 8080 and the provider
runs `tsh beams publish`, which makes that port a Teleport application at
`https://<beam>-<id>.<cluster>`. The session's sidebar links to it. Teleport's proxy authenticates
every request, and the runtime's proxy also checks the session's terminal token. A beam publishes
only port 8080, so the terminal port setting is ignored. A failed publish leaves the session without
a terminal.

Only the beam's owner can open it by default. With delegated identity that is the person. With a
shared bot, give people a role that opens the bot's published beams:

```yaml
kind: role
version: v8
metadata:
  name: open-inspect-terminal
spec:
  allow:
    app_labels_expression: >-
      labels["teleport.internal/beams/app-type"] == "ingress" &&
      labels["teleport.internal/beams/owner"] == "bot-open-inspect"
```

This opens every Open-Inspect session's terminal to holders of the role, matching Open-Inspect's
single-tenant model; Teleport records each access. The embedded panel may not load a Teleport
application, so open the terminal in a new tab.

On ECS, `terraform/modules/teleport-beams-bot` creates this role as `open-inspect-terminal`; assign
it with `tctl users update`.

## code-server

With the code-server integration on, the runtime starts code-server with a password that the
provider generates for each sandbox; the sidebar shows it next to the link. code-server shares the
published port:

- **With the terminal on:** the terminal's proxy holds port 8080 and serves code-server at
  `https://<beam>-<id>.<cluster>/code/`, with code-server on port 8081 inside the beam. That route
  skips the terminal token, because code-server checks its own password.
- **With the terminal off:** code-server listens on port 8080 and is the application's root.

The code-server port setting is ignored. Opening it needs the same Teleport role as the terminal.

## Deploying on AWS ECS

[`terraform/modules/aws-control-plane-ecs`](../terraform/modules/aws-control-plane-ecs/README.md)
runs the control plane as one Fargate task with a `tbot` sidecar that joins as the bot over AWS IAM.
Its README covers the Teleport-side setup, images and apply steps.

## Limits and rough edges

- **Teleport limits:** 20 beams and 5 new beams per minute per region, and 100 Phases per cluster.
  Image builds use a beam while they run. A refused launch counts against the sandbox circuit
  breaker.
- **Regions:** a beam may start outside `BEAMS_SANDBOX_REGION`. Beams from a Phase run in its
  region.
- **Checkpoints, not snapshots.** A checkpoint keeps the repositories and the agent's session, not
  the rest of the beam: ignored files (`node_modules`, build output), installed packages and running
  processes are lost, and setup hooks run again. Checkpoints go through the control plane, need
  object storage (`OBJECT_STORE_*`), are limited to 100 MiB, and are kept for 7 days; the
  `aws-control-plane-ecs` module expires them in S3 with `sandbox_checkpoint_retention_days`. Older
  or missing ones start a fresh beam. Only a graceful stop checkpoints: idle, archive, and the drain
  before the session timeout or the beam's expiry. A crash or an unresponsive runtime loses
  uncommitted work, and the Claude harness's conversation is not saved.
- **Not supported:** VNC and extra tunnels, the Codex harness, and per-session CPU, memory or roles.
- **The bot's beams are invisible to people.** A person's `tsh beams ls` omits them. Run
  `tsh -i <bot identity> beams ls`; on ECS, inside the task with `aws ecs execute-command`.
- **Phases are per owner.** Only the owner, or a user whose `teleport.internal/beams/phase-owner`
  trait names the owner, can start beams from a Phase. Delegated mode needs that trait on everyone.
- **Impersonation is refused.** `tsh beams add` rejects impersonated certificates, and a tbot output
  cannot impersonate users.
- **Delegated mode:** after a delegation session lapses, the control plane cannot remove that
  person's beam; Teleport's expiry and the backstop end it. Whether a direct-assignment bot needs
  `allow_reissue` on the per-person outputs is untested.
- **Opus 5.5 fails through OpenCode:** Teleport's Bedrock proxy rejects
  `thinking.adaptive.block_binding`, which OpenCode always sends. Use the Pi harness for Opus 5.5.
- **Old images and provenance trailers:** a runtime built before trailer support has every signing
  request refused. Rebuild the base Phase and prebuilt images, and recreate running sessions, before
  setting `COMMIT_PROVENANCE_TRAILERS=required`.
- **Some valid Ed25519 signing keys are rejected** with "Invalid OpenSSH private key padding".
  Change the key's comment (`ssh-keygen -c -C <new comment> -f <key>`) and save it again.
