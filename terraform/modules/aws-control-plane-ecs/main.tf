# Shared lookups, naming and the environment the containers get. The rest of
# the module is split by concern:
#
# - network.tf     VPC, two public subnets, security groups
# - alb.tf         Application Load Balancer, HTTPS listener, certificate, DNS
# - storage.tf     S3 buckets (media, Litestream replica), ECR, optional EFS
# - secrets.tf     Secrets Manager inventory and what the tasks read from it
# - iam.tf         Task execution role and the two task roles
# - teleport.tf    tbot and Teleport app-service configuration
# - ecs.tf         Cluster, log group, the control-plane task and service
# - web.tf         Optional web app task and service

data "aws_region" "current" {}

data "aws_caller_identity" "current" {}

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
  azs        = slice(data.aws_availability_zones.available.names, 0, length(var.public_subnet_cidrs))

  tags = merge(var.tags, {
    Name       = var.name
    ManagedBy  = "terraform"
    Deployment = var.name
  })

  image = coalesce(var.control_plane_image, "${aws_ecr_repository.control_plane.repository_url}:${var.control_plane_image_tag}")

  # Paths inside the control-plane task. /data is the host's DATA_DIR; the
  # Teleport volume is shared by the tbot sidecar (writer) and the app (reader,
  # and in delegated mode the writer of its own tbot's storage).
  data_dir               = "/data"
  teleport_dir           = "/var/lib/teleport"
  identity_dir           = "${local.teleport_dir}/identity"
  identity_file          = "${local.identity_dir}/identity"
  delegation_bot_storage = "${local.teleport_dir}/delegation-bot"

  # The uid the control-plane image runs as (`node` in node:24-slim).
  app_uid = 1000

  efs = var.data_volume == "efs"

  beams_enabled        = var.beams != null
  tbot_sidecar         = local.beams_enabled && try(var.beams.identity_source, "") == "tbot"
  identity_from_secret = local.beams_enabled && try(var.beams.identity_source, "") == "secret"
  delegated            = local.beams_enabled && try(var.beams.delegated_mode, false)

  web_enabled  = var.web != null
  app_access   = var.teleport_app_access != null
  web_on_alb   = local.web_enabled && !local.app_access
  web_hostname = local.web_on_alb ? try(var.web.hostname, null) : null

  # The web app's uri as Teleport's app service registers it, and so the `aud`
  # Teleport signs its assertions with.
  web_app_uri = "http://localhost:3000"

  web_app_url = !local.web_enabled ? null : (
    local.app_access ? "https://${try(var.teleport_app_access.public_addr, "")}" : "https://${try(var.web.hostname, "")}"
  )

  # ---------------------------------------------------------------------------
  # Control-plane environment
  # ---------------------------------------------------------------------------
  # What the infrastructure decides. The same choices as ../aws-control-plane's
  # config.tf, minus the compose-only keys: OBJECT_STORE_ENDPOINT and the
  # credential variables stay unset, so the SDK uses AWS S3 and finds the task
  # role through the ECS container credentials endpoint.
  derived_env = {
    DEPLOYMENT_NAME     = var.name
    GITHUB_BOT_USERNAME = "open-inspect[bot]"
    WORKER_URL          = "https://${local.public_hostname}"
    OBJECT_STORE_BUCKET = aws_s3_bucket.media.bucket
    OBJECT_STORE_REGION = local.region
    LITESTREAM_BUCKET   = aws_s3_bucket.backups.bucket
    AWS_REGION          = local.region
  }

  web_env = local.web_enabled ? { WEB_APP_URL = local.web_app_url } : {}

  beams_env = local.beams_enabled ? merge(
    {
      SANDBOX_PROVIDER        = "beams"
      BEAMS_BASE_PHASE        = var.beams.base_phase
      BEAMS_PROXY             = var.beams.proxy
      BEAMS_SANDBOX_REGION    = var.beams.sandbox_region != null ? var.beams.sandbox_region : ""
      BEAMS_SANDBOX_ROLES     = join(",", var.beams.sandbox_roles)
      BEAMS_PREBUILDS_ENABLED = var.beams.prebuilds_enabled ? "true" : ""
    },
    local.delegated ? {
      BEAMS_IDENTITY_MODE    = "delegated"
      BEAMS_DELEGATION_BOT   = var.beams.delegation_bot
      BEAMS_TBOT_JOIN_METHOD = "iam"
      BEAMS_TBOT_TOKEN       = var.beams.join_token
    } : {},
  ) : {}

  app_access_env = local.app_access ? {
    TELEPORT_APP_JWKS_URL  = "https://${trimsuffix(var.teleport_app_access.proxy, ":443")}/.well-known/jwks.json"
    TELEPORT_APP_AUDIENCE  = local.web_app_uri
    ALLOWED_TELEPORT_ROLES = join(",", var.teleport_app_access.allowed_roles)
  } : {}

  # Pinned last, so `config` cannot move the host off its volume, its port, its
  # drain budget or the identity paths the volumes are mounted for. The drain
  # budget matches the container's stopTimeout in ecs.tf, as in compose.
  pinned_env = merge(
    {
      HOST                = "0.0.0.0"
      PORT                = "8787"
      DATA_DIR            = local.data_dir
      SHUTDOWN_TIMEOUT_MS = "30000"
    },
    local.beams_enabled ? { BEAMS_IDENTITY_FILE = local.identity_file } : {},
    local.delegated ? { BEAMS_TBOT_STORAGE = local.delegation_bot_storage } : {},
  )

  control_plane_env_map = {
    for key, value in merge(
      local.derived_env,
      local.web_env,
      local.beams_env,
      local.app_access_env,
      var.config,
      local.pinned_env,
    ) : key => value if value != ""
  }

  control_plane_environment = [
    for key in sort(keys(local.control_plane_env_map)) : { name = key, value = local.control_plane_env_map[key] }
  ]

  log_options = {
    "awslogs-group"  = aws_cloudwatch_log_group.this.name
    "awslogs-region" = local.region
  }
}
