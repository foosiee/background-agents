# aws-control-plane-ecs

Runs the Node-hosted control plane on ECS Fargate behind an Application Load Balancer, with
Teleport's `tsh` and `tbot` in the image so `SANDBOX_PROVIDER=beams` works (see
[Teleport Beams Sandbox Provider](../../../docs/BEAMS_SANDBOX_PROVIDER.md)). The web app can run as
a second service behind the same ALB, or be published through Teleport App Access instead. For one
EC2 instance running the compose stack, use [`../aws-control-plane`](../aws-control-plane/).

Example root: [`../../environments/aws-ecs-staging`](../../environments/aws-ecs-staging/).

## What it creates

| Concern       | Resources                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------ |
| Network       | VPC, two public subnets, S3 gateway endpoint, security groups (tasks admit only the ALB); no NAT |
| Ingress       | ALB with HTTP-to-HTTPS redirect, ACM certificate (or yours), optional Route 53 records           |
| Compute       | ECS cluster, the control-plane service (one task), optionally the web service                    |
| Images        | ECR repositories for the control plane and the web app                                           |
| State         | S3 media bucket, S3 backups bucket (Litestream replica), optional EFS file system for `/data`    |
| Configuration | Plain environment in the task definitions; secrets in Secrets Manager at `<name>/env/<KEY>`      |
| Logs          | One CloudWatch log group                                                                         |
| IAM           | Task execution role, control-plane task role (S3, EFS, ECS Exec), web task role                  |

The control-plane task runs `volume-init`, `tbot` (or `teleport-identity`), `app` and `litestream`,
all from the control-plane image.

## Inputs that matter

See [`variables.tf`](variables.tf) for the rest.

| Input                                   | Purpose                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `name`                                  | Prefix for every resource, at most 28 characters                                                |
| `hostname`                              | Public FQDN of the control plane; `WORKER_URL` is `https://<hostname>`                          |
| `certificate_arn` / `route53_zone_id`   | Bring a certificate, or let the module request and validate one in a zone                       |
| `ingress_cidrs`                         | Who may reach the ALB. Beams connect from Teleport's infrastructure, so include their egress    |
| `cpu_architecture`                      | Must match the image's `--platform` (ARM64 by default)                                          |
| `control_plane_image_tag`               | The image tag to deploy                                                                         |
| `data_volume`                           | `ephemeral` (default) or `efs`; see [Operating notes](#operating-notes)                         |
| `config`, `secret_names`, `secret_arns` | Plain environment, secrets the module creates, and existing secrets                             |
| `web`                                   | Runs the web app as an ECS service                                                              |
| `beams`                                 | Turns on Beams: `proxy`, `base_phase`, `identity_source`, `join_token`, and the sandbox options |
| `teleport_app_access`                   | Publishes the web app through Teleport instead of the ALB                                       |
| `cloudfront`                            | Serves the control plane on a `*.cloudfront.net` name behind a WAF allowlist. Untested          |

With `beams.identity_source = "tbot"` (default), the sidecar joins over AWS IAM as the control-plane
task role, so no join secret exists, and renews a reissuable identity at `BEAMS_IDENTITY_FILE`.
`"secret"` reads a non-renewing identity file from `identity_secret_arn` instead. With
`teleport_app_access`, a Teleport app-service container joins over IAM as the web task role, the
module sets the Teleport sign-in variables, and the ALB has no route to the web app.

## Teleport-side setup

The bot and its join token are required for Beams; the app token only for App Access. The tokens
name the task roles, which the first apply creates. Apply once without `beams`, or write the role
ARNs by hand: `arn:aws:sts::<account>:assumed-role/<name>-control-plane-task/*` and
`.../<name>-web-task/*`. `terraform output teleport_iam_join` prints the exact values.

The example environment can create all three with the Teleport Terraform provider: set its
`teleport` variable (see [`../teleport-beams-bot`](../teleport-beams-bot/)). Or create each with v19
`tctl create -f <file>`:

```yaml
# bot.yaml
kind: bot
version: v1
metadata:
  name: open-inspect
spec:
  roles: [beam-user]
  direct_unscoped_role_assignment: true
```

```yaml
# bot-token.yaml: the bot's IAM join token (beams.join_token)
kind: token
version: v2
metadata:
  name: open-inspect-bot
spec:
  roles: [Bot]
  bot_name: open-inspect
  join_method: iam
  allow:
    - aws_account: "123456789012"
      aws_arn: "arn:aws:sts::123456789012:assumed-role/<name>-control-plane-task/*"
```

```yaml
# app-token.yaml: the App Access token (teleport_app_access.join_token)
kind: token
version: v2
metadata:
  name: open-inspect-app
spec:
  roles: [App]
  join_method: iam
  allow:
    - aws_account: "123456789012"
      aws_arn: "arn:aws:sts::123456789012:assumed-role/<name>-web-task/*"
```

**Build the base Phase as the bot.** Phases have no Terraform resource and belong to whoever builds
them. Join a `tbot` on a workstation as the same bot with `bound_keypair`
(`tctl bots instances add`) and an identity output with `allow_reissue: true`, then:

```bash
TSH_FLAGS="-i ./bot-identity/identity --proxy=teleport.example.com:443" \
  packages/beams-infra/build-base-phase.sh openinspect-base
```

## Build and push images

From the repository root. `--platform` must match `cpu_architecture`.

```bash
ENV=terraform/environments/aws-ecs-staging
REGION=$(terraform -chdir=$ENV output -raw region)
CP_REPO=$(terraform -chdir=$ENV output -raw ecr_repository_url)
TAG=$(git rev-parse --short HEAD)
aws ecr get-login-password --region "$REGION" |
  docker login --username AWS --password-stdin "${CP_REPO%%/*}"

# The control plane; the `beams` target adds tsh and tbot.
docker buildx build --platform linux/arm64 -f packages/control-plane/Dockerfile \
  --target beams -t "$CP_REPO:$TAG" --push .

# The web app, when `web` is set. Next.js inlines NEXT_PUBLIC_* at build time.
WEB_REPO=$(terraform -chdir=$ENV output -raw web_ecr_repository_url)
docker buildx build --platform linux/arm64 -f packages/web/Dockerfile \
  $(terraform -chdir=$ENV output -json web_build_args |
    jq -r 'to_entries[] | "--build-arg \(.key)=\(.value)"') \
  -t "$WEB_REPO:$TAG" --push .
```

To change the Teleport release, pass `TELEPORT_VERSION`, `TELEPORT_SHA256_ARM64` and
`TELEPORT_SHA256_AMD64` as build arguments, from the `.sha256` files beside each tarball. Keep it at
or below the cluster's version.

## Apply

1. Copy `backend.tfvars.example` and `terraform.tfvars.example` in the environment, fill them in,
   then `terraform init -backend-config=backend.tfvars` and `terraform apply`. No task starts until
   the secrets have values and an image exists.
2. Give every secret a value. Random values suit the encryption keys and service secrets;
   integration credentials (GitHub App, Slack, sign-in providers) need their real values. An empty
   secret stops the task with `ResourceInitializationError`.

   ```bash
   for name in $(terraform output -json secret_names | jq -r '.[]'); do
     aws secretsmanager put-secret-value --secret-id "$name" \
       --secret-string "$(openssl rand -base64 32)"
   done
   ```

3. Build and push the images, set `control_plane_image_tag` (and `web.image_tag`) to the tag, and
   `terraform apply` again.
4. Check: `aws logs tail "$(terraform output -raw log_group_name)" --follow`, and
   `curl -fsS "https://$(terraform output -raw hostname)/healthz"`. The `tbot` stream should show an
   IAM join, and a prompt should log `beams.beam_started`.

## Operating notes

- **One task.** The host is a single SQLite writer, so the service runs exactly one task and each
  deploy stops the old task before starting the new one. Expect a short outage on every deploy and
  every Fargate maintenance retirement. Never `aws ecs run-task` the control-plane task definition.
- **`data_volume`.** `ephemeral` restores `global.db` from Litestream on each new task: users,
  settings and the session index survive, but session files, alarms and jobs start empty (see
  [CONTROL_PLANE_CONTAINER.md](../../../docs/CONTROL_PLANE_CONTAINER.md#data-backups-and-restore)).
  `efs` keeps all of `/data`, at the cost of slower SQLite commits over NFS.
- **Redeploying an unchanged tag**, or a rotated identity secret:
  `aws ecs update-service --cluster <cluster> --service <service> --force-new-deployment`.
- **Listing the bot's beams.** A person's `tsh beams ls` does not show them. From the task:

  ```bash
  aws ecs execute-command --cluster <cluster> --task <task-id> --container app --interactive \
    --command "tsh -i /var/lib/teleport/identity/identity --proxy=teleport.example.com:443 beams ls"
  ```

- **Not covered:** deploys from GitHub Actions, EC2 sandboxes, and alarms beyond ECS's deployment
  circuit breaker.
