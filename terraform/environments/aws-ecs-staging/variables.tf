variable "region" {
  description = "AWS region this environment lives in."
  type        = string
  default     = "us-west-2"
}

variable "hostname" {
  description = "Public FQDN the control plane answers on. Leave null with `cloudfront`."
  type        = string
  default     = null
}

variable "ingress_cidrs" {
  description = "Who may reach the ALB on 80 and 443. Include the beams' egress address, or sandboxes cannot connect back."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "public_path_patterns" {
  description = "Control-plane paths reachable from anywhere despite ingress_cidrs, such as automation webhooks called from GitHub Actions."
  type        = list(string)
  default     = []
}

variable "cloudfront" {
  description = "Serve the control plane through CloudFront on its *.cloudfront.net name, with a WAF allowlist; for a deployment without a domain. See the module's cloudfront.tf."
  type = object({
    allowed_cidrs = list(string)
    price_class   = optional(string, "PriceClass_100")
  })
  default = null
}

variable "certificate_arn" {
  description = "ACM certificate covering the hostnames. Null has the module request one, validated in route53_zone_id."
  type        = string
  default     = null
}

variable "route53_zone_id" {
  description = "Route 53 zone for the ALB alias records and the certificate's validation. Null creates no records."
  type        = string
  default     = null
}

variable "control_plane_image_tag" {
  description = "Tag in the control-plane ECR repository the task runs. With `beams` set, it must be an image built from the Dockerfile's `beams` target."
  type        = string
  default     = "latest"
}

variable "data_volume" {
  description = "\"ephemeral\" (global.db restored from its Litestream replica on each new task; session files start empty) or \"efs\" (all of DATA_DIR persists). See the module's README.md."
  type        = string
  default     = "ephemeral"
}

variable "config" {
  description = "Non-secret environment for the control plane, merged over this environment's defaults."
  type        = map(string)
  default     = {}
}

variable "secret_names" {
  description = "Secrets Manager secrets the module creates, replacing its default inventory. Null uses the default."
  type        = set(string)
  default     = null
}

variable "secret_arns" {
  description = "Existing Secrets Manager or SSM ARNs, by environment variable name."
  type        = map(string)
  default     = {}
}

variable "web" {
  description = "Runs the web app as its own ECS service. See the module's `web` variable."
  type = object({
    hostname      = optional(string)
    image_tag     = optional(string, "latest")
    cpu           = optional(number, 512)
    memory        = optional(number, 1024)
    desired_count = optional(number, 1)
  })
  default = null
}

variable "beams" {
  description = "Teleport Beams as the sandbox provider. See the module's `beams` variable."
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
}

variable "teleport_app_access" {
  description = "Publishes the web app through Teleport App Access instead of the ALB. See the module's `teleport_app_access` variable."
  type = object({
    proxy         = string
    join_token    = optional(string)
    public_addr   = string
    app_name      = optional(string, "open-inspect")
    labels        = optional(map(string), {})
    allowed_roles = optional(list(string), [])
  })
  default = null
}

variable "dns_zone_name" {
  description = "Creates a Route 53 hosted zone with this name (e.g. a subdomain delegated from another DNS provider) and uses it for the certificate and records, in place of route53_zone_id. Delegate it with the `dns_zone_name_servers` output."
  type        = string
  default     = null
}

variable "teleport" {
  description = <<-EOT
    Manages the Teleport side with the Teleport Terraform provider (../../modules/teleport-beams-bot): the shared-identity bot and the IAM join tokens for the control-plane and web task roles, fed to `beams.join_token` and `teleport_app_access.join_token`. The provider authenticates with an operator's `tsh login` profile (`profile_name`, usually the proxy's host). Null leaves the Teleport side to tctl.
  EOT
  type = object({
    addr           = string
    profile_name   = optional(string)
    bot_name       = optional(string, "open-inspect-ecs")
    bot_token_name = optional(string, "oi-ecs-staging-bot")
    app_token_name = optional(string, "oi-ecs-staging-app")
  })
  default = null
}
