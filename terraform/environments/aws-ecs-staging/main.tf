# =============================================================================
# Open-Inspect - AWS staging on ECS (Fargate)
# =============================================================================
# The control plane as one Fargate task behind an ALB, optionally with the web
# app beside it and Teleport Beams as the sandbox provider. An example of
# ../../modules/aws-control-plane-ecs; its README.md is the bring-up runbook.
#
#   terraform init -backend-config=backend.tfvars
#   terraform apply
#
# No task starts until every secret this creates holds a value; `terraform
# output secret_names` lists them.

locals {
  environment = "ecs-staging"

  teleport_managed = var.teleport != null

  # Join tokens come from the managed Teleport resources when `teleport` is set.
  beams = var.beams == null ? null : merge(var.beams, local.teleport_managed ? {
    # An IAM join token's name is not a credential: joining needs the task role.
    join_token = nonsensitive(module.teleport[0].bot_token_name)
  } : {})
  teleport_app_access = var.teleport_app_access == null ? null : merge(var.teleport_app_access, local.teleport_managed ? {
    join_token = nonsensitive(module.teleport[0].app_token_name)
  } : {})
}

resource "aws_route53_zone" "this" {
  count = var.dns_zone_name == null ? 0 : 1

  name    = var.dns_zone_name
  comment = "Open-Inspect ${local.environment}"
}

module "teleport" {
  source = "../../modules/teleport-beams-bot"
  count  = local.teleport_managed ? 1 : 0

  bot_name       = var.teleport.bot_name
  bot_token_name = var.teleport.bot_token_name
  app_token_name = var.teleport.app_token_name
  aws_account    = module.control_plane.teleport_iam_join.aws_account
  bot_aws_arn    = module.control_plane.teleport_iam_join.bot
  app_aws_arn    = module.control_plane.teleport_iam_join.app_service
}

module "control_plane" {
  source = "../../modules/aws-control-plane-ecs"

  name     = "oi-ecs-staging"
  hostname = var.hostname

  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  cloudfront    = var.cloudfront
  ingress_cidrs = var.ingress_cidrs

  public_path_patterns = var.public_path_patterns

  certificate_arn = var.certificate_arn
  route53_zone_id = var.dns_zone_name == null ? var.route53_zone_id : aws_route53_zone.this[0].zone_id

  control_plane_image_tag = var.control_plane_image_tag
  data_volume             = var.data_volume

  # Staging logs are for the last few days, and staging is meant to be torn
  # down and stood back up. An EFS file system is still protected by the
  # module's `prevent_destroy`.
  log_retention_days          = 7
  force_destroy_storage       = true
  secret_recovery_window_days = 0

  secret_names = var.secret_names
  secret_arns  = var.secret_arns

  web                 = var.web
  beams               = local.beams
  teleport_app_access = local.teleport_app_access

  config = merge({
    APP_NAME               = "Open-Inspect Staging"
    LOG_LEVEL              = "debug"
    UNSAFE_ALLOW_ALL_USERS = "false"
  }, var.config)

  tags = { Environment = local.environment }
}
