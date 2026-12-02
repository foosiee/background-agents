# =============================================================================
# Open-Inspect - AWS control plane on ECS (Fargate)
# =============================================================================
# The Node-hosted control plane as one Fargate task behind an Application Load
# Balancer, with the web app as a second service behind the same ALB. Sibling
# of ../aws-control-plane (one EC2 instance running the compose stack); see
# README.md for when to pick which.

variable "name" {
  description = "Prefix for every resource this module creates, e.g. \"oi-ecs-staging\". At most 28 characters, because the ALB target group names append \"-web\" and AWS caps them at 32."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,26}[a-z0-9]$", var.name))
    error_message = "name must be 3-28 lowercase alphanumeric or hyphen characters and may not start or end with a hyphen."
  }
}

variable "hostname" {
  description = "Public FQDN the control plane answers on. WORKER_URL is https://<this>, and beams must reach it for their bootstrap and the runtime's WebSocket. Leave null with `cloudfront`, which serves the control plane on the distribution's own *.cloudfront.net name."
  type        = string
  default     = null
}

variable "cloudfront" {
  description = <<-EOT
    Serves the control plane through CloudFront on its *.cloudfront.net name, for a deployment without a domain: no certificate or Route 53 zone is needed, and `hostname` stays null. An AWS WAF web ACL (in us-east-1, the module's `aws.us_east_1` provider) admits only `allowed_cidrs`, e.g. an operator's /32 and the beams' egress address. The ALB then takes only CloudFront's origin-facing addresses carrying a secret header, and `ingress_cidrs` no longer applies. The web app cannot sit behind the ALB in this mode; publish it with `teleport_app_access`. See cloudfront.tf.
  EOT
  type = object({
    allowed_cidrs = list(string)
    price_class   = optional(string, "PriceClass_100")
  })
  default = null

  validation {
    condition     = var.cloudfront == null || try(length(var.cloudfront.allowed_cidrs) > 0, false)
    error_message = "cloudfront.allowed_cidrs needs at least one CIDR: the web ACL blocks everything else."
  }
}

# ---------------------------------------------------------------------------
# TLS and DNS
# ---------------------------------------------------------------------------

variable "certificate_arn" {
  description = "ACM certificate the HTTPS listener serves, covering `hostname` and, when the web app is behind the ALB, `web.hostname`. Null has the module request one and validate it over DNS in `route53_zone_id`."
  type        = string
  default     = null
}

variable "route53_zone_id" {
  description = "Route 53 hosted zone for the alias records pointing `hostname` (and `web.hostname`) at the ALB, and for the certificate's DNS validation when `certificate_arn` is null. Null creates no records: point your own DNS at the `alb_dns_name` output."
  type        = string
  default     = null

  validation {
    condition     = var.route53_zone_id != null || var.certificate_arn != null || var.cloudfront != null
    error_message = "Set certificate_arn, or route53_zone_id so the module can validate a certificate of its own (an HTTPS listener cannot use a certificate nobody validates), or cloudfront, which brings its own."
  }
}

# ---------------------------------------------------------------------------
# Network
# ---------------------------------------------------------------------------

variable "vpc_cidr" {
  description = "CIDR for the VPC this module creates."
  type        = string
  default     = "10.30.0.0/16"
}

variable "public_subnet_cidrs" {
  description = "CIDRs for the public subnets, one per AZ. An ALB needs two AZs. The tasks sit in these subnets with public addresses: there is no NAT gateway, for the cost reason ../aws-control-plane gives, and the task security groups admit nothing but the ALB."
  type        = list(string)
  default     = ["10.30.1.0/24", "10.30.2.0/24"]

  validation {
    condition     = length(var.public_subnet_cidrs) >= 2
    error_message = "public_subnet_cidrs needs at least two entries: an ALB spans at least two AZs."
  }
}

variable "ingress_cidrs" {
  description = "Who may reach the ALB on 80 and 443. Beams connect back from Teleport's infrastructure, so narrowing this below the internet breaks sandboxes unless their egress range is included."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "public_path_patterns" {
  description = <<-EOT
    Control-plane paths anyone may reach over HTTPS, whatever `ingress_cidrs` says, for callers
    with changing IPs such as GitHub Actions runners: for example `["/webhooks/automation/*"]`.
    Each such endpoint must authenticate its own requests (an automation webhook's API key does).
    When set, the ALB's HTTPS port opens to the internet and the allowlist moves into listener
    rules: these paths are forwarded from anywhere, every other path only from `ingress_cidrs`,
    and anything else gets a 403. Not supported behind CloudFront.
  EOT
  type        = list(string)
  default     = []

  validation {
    condition = length(var.public_path_patterns) <= 4 && alltrue([
      for pattern in var.public_path_patterns : startswith(pattern, "/")
    ])
    error_message = "public_path_patterns takes at most 4 patterns, each starting with \"/\"."
  }
}

variable "alb_idle_timeout_seconds" {
  description = "ALB idle timeout. Session and runtime WebSockets ride the same connection for hours; a connection idle longer than this is closed and the client reconnects."
  type        = number
  default     = 900
}

# ---------------------------------------------------------------------------
# Control-plane task
# ---------------------------------------------------------------------------

variable "cpu_architecture" {
  description = "Fargate CPU architecture, ARM64 or X86_64. The images must be built for it (`docker buildx build --platform linux/arm64`)."
  type        = string
  default     = "ARM64"

  validation {
    condition     = contains(["ARM64", "X86_64"], var.cpu_architecture)
    error_message = "cpu_architecture must be ARM64 or X86_64."
  }
}

variable "control_plane_image" {
  description = "Image the control-plane task runs, including its tag. Defaults to the module's own ECR repository at `control_plane_image_tag`. With `beams` set it must be the Dockerfile's `beams` target, which carries tsh and tbot."
  type        = string
  default     = null
}

variable "control_plane_image_tag" {
  description = "Tag in the module's ECR repository to run, when control_plane_image is not set. Prefer an immutable tag (a commit SHA): a task definition naming a moved tag runs whatever the tag pointed at when each task started."
  type        = string
  default     = "latest"
}

variable "control_plane_cpu" {
  description = "Task CPU units for the control-plane task (all its containers together)."
  type        = number
  default     = 1024
}

variable "control_plane_memory" {
  description = "Task memory (MiB) for the control-plane task (all its containers together)."
  type        = number
  default     = 2048
}

variable "ephemeral_storage_gb" {
  description = "Fargate ephemeral storage for the task, 21-200 GiB. It holds DATA_DIR when `data_volume` is \"ephemeral\", plus the image layers."
  type        = number
  default     = 30

  validation {
    condition     = var.ephemeral_storage_gb >= 21 && var.ephemeral_storage_gb <= 200
    error_message = "ephemeral_storage_gb must be between 21 and 200."
  }
}

variable "data_volume" {
  description = <<-EOT
    Where DATA_DIR (/data) lives.

    "ephemeral" (default): the task's own storage. Litestream replicates global.db to S3 continuously and the entrypoint restores it when a task starts, so users, settings and the session index survive a deploy -- but session files, the alarm index and the jobs table start empty on every new task, exactly as after a replica restore in docs/CONTROL_PLANE_CONTAINER.md.

    "efs": an encrypted EFS file system through an access point, so every file under /data survives task replacement. SQLite on NFS is slower per commit and relies on NFSv4 locking; the single-writer deployment settings are what keep it safe. Litestream still replicates global.db.
  EOT
  type        = string
  default     = "ephemeral"

  validation {
    condition     = contains(["ephemeral", "efs"], var.data_volume)
    error_message = "data_volume must be \"ephemeral\" or \"efs\"."
  }
}

variable "enable_execute_command" {
  description = "Allow `aws ecs execute-command` into the tasks, the Fargate counterpart of the EC2 module's Session Manager shell."
  type        = bool
  default     = true
}

variable "container_insights" {
  description = "Enable CloudWatch Container Insights on the cluster (billed per metric)."
  type        = bool
  default     = false
}

# ---------------------------------------------------------------------------
# Configuration and secrets
# ---------------------------------------------------------------------------

variable "config" {
  description = "Non-secret environment for the control plane, merged over what the module derives from its own resources, so an entry here wins. Empty values are dropped. A key also named in the secret inventory is refused."
  type        = map(string)
  default     = {}
}

variable "secret_names" {
  description = "Environment variables held in Secrets Manager, one secret each at `<name>/env/<KEY>`, replacing the default inventory rather than adding to it. Null uses the default. The module creates each secret with no value; ECS refuses to start a task whose secret has none, so every name here must be given a value (`aws secretsmanager put-secret-value`) before the first deploy. Only list what this deployment uses."
  type        = set(string)
  default     = null
}

variable "secret_arns" {
  description = "Environment variables taken from secrets that already exist, by name: a Secrets Manager secret ARN (optionally with `:json-key::` suffix) or an SSM parameter ARN. Merged over the module's own secrets, so an entry here replaces the module's secret of the same name in the task."
  type        = map(string)
  default     = {}
}

variable "secret_recovery_window_days" {
  description = "Recovery window for the Secrets Manager secrets this module creates. 0 deletes immediately on destroy, which suits an environment meant to be torn down and stood back up."
  type        = number
  default     = 7
}

variable "force_destroy_storage" {
  description = "Allow `terraform destroy` to empty the media and backup buckets and the image registries."
  type        = bool
  default     = false
}

variable "sandbox_checkpoint_retention_days" {
  description = "Days the media bucket keeps a Beams sandbox checkpoint. The control plane restores none older than 7."
  type        = number
  default     = 8
}

variable "log_retention_days" {
  description = "Retention on the CloudWatch log group every container writes to."
  type        = number
  default     = 30
}

# ---------------------------------------------------------------------------
# Web app (optional)
# ---------------------------------------------------------------------------

variable "web" {
  description = "Runs packages/web as its own ECS service. Null leaves the web app where it is (Vercel, Cloudflare). `hostname` is the FQDN the ALB serves it on and must differ from `hostname`; it may be null only with `teleport_app_access`, which publishes the web app through Teleport instead of the ALB. Setting this also derives the control plane's WEB_APP_URL."
  type = object({
    hostname      = optional(string)
    image_tag     = optional(string, "latest")
    cpu           = optional(number, 512)
    memory        = optional(number, 1024)
    desired_count = optional(number, 1)
  })
  default = null

  validation {
    condition     = try(var.web.hostname, null) == null || try(lower(var.web.hostname) != lower(var.hostname), false)
    error_message = "web.hostname must differ from hostname: the control plane and the web app both serve /api and cannot share a host."
  }

  # "web.hostname unless teleport_app_access" is a precondition on the ECS
  # cluster (ecs.tf): referencing another variable here creates cycles.
}

# ---------------------------------------------------------------------------
# Teleport Beams (optional)
# ---------------------------------------------------------------------------

variable "beams" {
  description = <<-EOT
    Switches the control plane to SANDBOX_PROVIDER=beams (docs/BEAMS_SANDBOX_PROVIDER.md) and gives it a Teleport identity. Null leaves the sandbox provider to `config`.

    proxy             Teleport proxy, host:443 (BEAMS_PROXY).
    base_phase        BEAMS_BASE_PHASE.
    identity_source   How the shared identity reaches tsh, at BEAMS_IDENTITY_FILE:
                        "tbot"   (default) a tbot sidecar joins with the AWS IAM join method as the task role and keeps an identity output renewed on a shared task volume. Needs `join_token`.
                        "secret" an identity file kept in Secrets Manager (`identity_secret_arn`), written to the same path when the task starts. Rotating it means a new value plus `aws ecs update-service --force-new-deployment`.
    join_token        Name of the Teleport IAM join token for the bot (see ../teleport-beams-bot and README.md).
    delegated_mode    BEAMS_IDENTITY_MODE=delegated (proof of concept): the control plane runs tbot itself, joining with the same IAM token as `delegation_bot`. Off by default. The shared identity is still needed for prebuilt images.
  EOT
  type = object({
    proxy               = string
    base_phase          = string
    identity_source     = optional(string, "tbot")
    join_token          = optional(string)
    identity_secret_arn = optional(string)
    credential_ttl      = optional(string, "1h")
    renewal_interval    = optional(string, "20m")
    sandbox_region      = optional(string)
    sandbox_roles       = optional(list(string), [])
    prebuilds_enabled   = optional(bool, false)
    delegated_mode      = optional(bool, false)
    delegation_bot      = optional(string)
  })
  default = null

  validation {
    condition     = var.beams == null || try(can(regex("^[^:/]+:[0-9]+$", var.beams.proxy)), false)
    error_message = "beams.proxy must be host:port, e.g. example.teleport.sh:443."
  }

  validation {
    condition     = var.beams == null || try(contains(["tbot", "secret"], var.beams.identity_source), false)
    error_message = "beams.identity_source must be \"tbot\" or \"secret\"."
  }

  validation {
    condition     = var.beams == null || try(var.beams.identity_source != "tbot" || var.beams.join_token != null, false)
    error_message = "beams.identity_source = \"tbot\" needs beams.join_token, the Teleport IAM join token naming this module's task role."
  }

  validation {
    condition     = var.beams == null || try(var.beams.identity_source != "secret" || var.beams.identity_secret_arn != null, false)
    error_message = "beams.identity_source = \"secret\" needs beams.identity_secret_arn."
  }

  validation {
    condition     = var.beams == null || try(!var.beams.delegated_mode || (var.beams.delegation_bot != null && var.beams.join_token != null), false)
    error_message = "beams.delegated_mode needs beams.delegation_bot and beams.join_token: the control plane's own tbot joins as that bot."
  }
}

variable "teleport_version" {
  description = "Teleport release of the app-service container image (`teleport_app_access`). Keep it at or below the cluster's version. tsh and tbot come from the control-plane image's build arguments instead."
  type        = string
  default     = "19.0.0"
}

# ---------------------------------------------------------------------------
# Teleport App Access in front of the web app (optional)
# ---------------------------------------------------------------------------

variable "teleport_app_access" {
  description = <<-EOT
    Publishes the web app through Teleport App Access instead of the ALB: a `teleport` app-service container in the web task joins the cluster with the AWS IAM join method (the web task role) and registers the web app at http://localhost:3000. The web app gets TRUST_TELEPORT_APP_ACCESS=true, so it must be reachable only through Teleport: the ALB gets no rule for it and its security group admits nothing.

    The control plane gets TELEPORT_APP_JWKS_URL (from `proxy`) and TELEPORT_APP_AUDIENCE (the app's uri); `allowed_roles` sets ALLOWED_TELEPORT_ROLES. `public_addr` is the app's address in Teleport, e.g. open-inspect.example.teleport.sh, and becomes WEB_APP_URL. Needs `web`. Null (default) leaves the web app on the ALB.
  EOT
  type = object({
    proxy         = string
    join_token    = string
    public_addr   = string
    app_name      = optional(string, "open-inspect")
    labels        = optional(map(string), {})
    allowed_roles = optional(list(string), [])
  })
  default = null

  validation {
    condition     = var.teleport_app_access == null || try(can(regex("^[^:/]+:[0-9]+$", var.teleport_app_access.proxy)), false)
    error_message = "teleport_app_access.proxy must be host:port, e.g. example.teleport.sh:443."
  }

  # "Needs `web`" is a precondition on the ECS cluster (ecs.tf): a validation
  # here would reference var.web, whose own validation references this
  # variable, and Terraform rejects the cycle.
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}
