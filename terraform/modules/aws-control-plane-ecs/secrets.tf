# Secrets reach the containers through ECS's `secrets`, read by the task
# execution role when a task starts, so they never appear in the task
# definition, the Terraform state or `docker inspect`.
#
# The inventory is Terraform's; the values are not. Each secret is created with
# no value at all, which is the difference from ../aws-control-plane's SSM
# placeholders: ECS cannot drop an unset key the way that module's fetch script
# does, so a placeholder would reach the host as a working credential. A
# secret with no value instead stops the task from starting with
# ResourceInitializationError, which names it. Give each one a value:
#
#   aws secretsmanager put-secret-value --secret-id <name>/env/TOKEN_ENCRYPTION_KEY \
#     --secret-string "$(openssl rand -base64 32)"

locals {
  # What a boot needs plus the web app's service secret. Optional integrations
  # (GitHub App, Slack, model keys, sign-in providers) are added through
  # `secret_names` or `secret_arns` by the deployments that use them.
  default_secret_names = [
    "BROWSER_AUTH_SECRET",
    "IMAGE_CALLBACK_TOKEN_PEPPER",
    "PROVIDER_ACCOUNTS_ENCRYPTION_KEY",
    "REPO_SECRETS_ENCRYPTION_KEY",
    "SERVICE_AUTH_SECRET_WEB",
    "TOKEN_ENCRYPTION_KEY",
  ]

  secret_names = toset(coalesce(var.secret_names, local.default_secret_names))

  # Name -> valueFrom, the module's own secrets overridden by the operator's.
  secret_value_from = merge(
    { for key in local.secret_names : key => aws_secretsmanager_secret.env[key].arn },
    var.secret_arns,
  )

  control_plane_secrets = [
    for key in sort(keys(local.secret_value_from)) : { name = key, valueFrom = local.secret_value_from[key] }
  ]

  # Everything the execution role may read: the module's own secrets, and the
  # operator's, whose ARNs are known strings. A Secrets Manager valueFrom can
  # carry a `:json-key:stage:version` suffix; the IAM resource is the secret's
  # own ARN, its first seven colon-separated fields.
  operator_secret_sources = concat(
    values(var.secret_arns),
    local.identity_from_secret ? [var.beams.identity_secret_arn] : [],
  )
  operator_secretsmanager_arns = [
    for arn in local.operator_secret_sources : join(":", slice(split(":", arn), 0, 7))
    if can(regex("^arn:[^:]+:secretsmanager:[^:]*:[^:]*:secret:[^:]+", arn))
  ]
  ssm_parameter_arns = distinct([
    for arn in local.operator_secret_sources : arn
    if can(regex("^arn:[^:]+:ssm:", arn))
  ])
  secretsmanager_arns = distinct(concat(
    [for secret in aws_secretsmanager_secret.env : secret.arn],
    local.operator_secretsmanager_arns,
  ))
}

resource "aws_secretsmanager_secret" "env" {
  for_each = local.secret_names

  name                    = "${var.name}/env/${each.value}"
  description             = "${each.value} for the ${var.name} control plane. Value set by the operator, never by Terraform."
  recovery_window_in_days = var.secret_recovery_window_days

  tags = local.tags
}
