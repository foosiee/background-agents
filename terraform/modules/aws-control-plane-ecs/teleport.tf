# Teleport configuration for the two Teleport processes this module can run.
# Both read their config from an environment variable holding base64 YAML
# (tbot: TBOT_CONFIG, teleport: TELEPORT_CONFIG), so nothing has to be baked
# into an image or mounted from a file, which Fargate cannot do.

locals {
  # The shared Beams identity (beams.identity_source = "tbot").
  #
  # - AWS IAM join: tbot proves it holds the task role by a signed
  #   sts:GetCallerIdentity, so there is no join secret anywhere. IAM is a
  #   delegated join method, which a bot with
  #   spec.direct_unscoped_role_assignment requires (the `token` method is
  #   refused for such bots).
  # - Memory storage: with a delegated join method every start simply joins
  #   again, so there is nothing worth keeping across task restarts.
  # - allow_reissue: a bot with direct role assignment gets reissuable
  #   credentials only when the output asks for them; without it tsh is
  #   refused with "requires reissuable credentials".
  # - Continuous (not oneshot): tbot renews the output every renewal_interval,
  #   well inside credential_ttl, so the identity tsh reads never expires
  #   while the sidecar runs.
  tbot_config = local.tbot_sidecar ? {
    version          = "v2"
    proxy_server     = var.beams.proxy
    credential_ttl   = var.beams.credential_ttl
    renewal_interval = var.beams.renewal_interval
    onboarding = {
      join_method = "iam"
      token       = var.beams.join_token
    }
    storage = { type = "memory" }
    outputs = [{
      type          = "identity"
      allow_reissue = true
      destination = {
        type = "directory"
        path = local.identity_dir
      }
    }]
  } : null

  # Teleport App Access for the web app: an app service only, no SSH, auth or
  # proxy. It dials out to the proxy over a reverse tunnel, so the web task
  # needs no inbound rule at all.
  teleport_app_config = local.app_access ? {
    version = "v3"
    teleport = {
      proxy_server = var.teleport_app_access.proxy
      data_dir     = "/var/lib/teleport"
      join_params = {
        method     = "iam"
        token_name = var.teleport_app_access.join_token
      }
      log = {
        output   = "stderr"
        severity = "INFO"
        format   = { output = "json" }
      }
    }
    auth_service  = { enabled = false }
    proxy_service = { enabled = false }
    ssh_service   = { enabled = false }
    app_service = {
      enabled = true
      apps = [{
        name        = var.teleport_app_access.app_name
        uri         = local.web_app_uri
        public_addr = var.teleport_app_access.public_addr
        labels      = var.teleport_app_access.labels
      }]
    }
  } : null

  # What an operator's Teleport IAM join tokens must allow (README.md). The
  # STS identity of a task is the assumed-role ARN with the task id as the
  # session name, so the token matches the role with a wildcard session.
  control_plane_join_arn = "arn:aws:sts::${local.account_id}:assumed-role/${aws_iam_role.control_plane_task.name}/*"
  web_join_arn           = local.web_enabled ? "arn:aws:sts::${local.account_id}:assumed-role/${aws_iam_role.web_task[0].name}/*" : null
}
