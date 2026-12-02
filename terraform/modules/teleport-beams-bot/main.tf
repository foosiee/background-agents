# =============================================================================
# Teleport side of the ECS deployment
# =============================================================================
# What ../aws-control-plane-ecs needs on the Teleport cluster, as Teleport
# Terraform provider (v19+) resources:
#
#   - the bot that is the control plane's shared Beams identity, holding the
#     preset `beam-user` role with `direct_unscoped_role_assignment`: Beams
#     refuses bots that hold their roles through impersonation. The field is
#     immutable, so changing it replaces the bot;
#   - the bot's AWS IAM join token, trusting only the control-plane task role;
#   - optionally, the App Access service's IAM join token, trusting only the
#     web task role.
#
# Not here: the base Phase. Phases have no provider resource, and they belong
# to whoever builds them, so the base Phase is built as this bot with
# packages/beams-infra/build-base-phase.sh (../aws-control-plane-ecs/README.md).
#
# The caller configures the provider, e.g. from an operator's `tsh login`:
#
#   provider "teleport" {
#     addr         = "example.teleport.sh:443"
#     profile_name = "example.teleport.sh"
#   }

terraform {
  required_version = ">= 1.17.0"

  required_providers {
    teleport = {
      source  = "terraform.releases.teleport.dev/gravitational/teleport"
      version = ">= 19.0"
    }
  }
}

variable "bot_name" {
  description = "Name of the bot this module creates: the control plane's shared Beams identity."
  type        = string
}

variable "bot_roles" {
  description = "Roles the bot holds, assigned directly. The preset beam-user is enough for Beams."
  type        = list(string)
  default     = ["beam-user"]
}

resource "teleport_bot" "this" {
  metadata = {
    name = var.bot_name
  }

  spec = {
    roles                           = var.bot_roles
    direct_unscoped_role_assignment = true
  }
}

variable "aws_account" {
  description = "AWS account the tasks run in: the `teleport_iam_join.aws_account` output of aws-control-plane-ecs."
  type        = string
}

variable "bot_aws_arn" {
  description = "STS ARN pattern of the control-plane task role: the `teleport_iam_join.bot` output. tbot (the sidecar, and the control plane's own tbot in delegated mode) joins with it."
  type        = string
}

variable "bot_token_name" {
  description = "Name of the bot's IAM join token; the module's `beams.join_token`."
  type        = string
  default     = "open-inspect-bot"
}

variable "app_aws_arn" {
  description = "STS ARN pattern of the web task role: the `teleport_iam_join.app_service` output. Null creates no App Access token."
  type        = string
  default     = null
}

variable "app_token_name" {
  description = "Name of the app service's IAM join token; the module's `teleport_app_access.join_token`."
  type        = string
  default     = "open-inspect-app"
}

# IAM is a delegated join method, which a bot with direct role assignment
# requires: such a bot cannot join with the `token` method.
resource "teleport_provision_token" "bot" {
  version = "v2"

  metadata = {
    name        = var.bot_token_name
    description = "Open-Inspect control plane on ECS: tbot joins as ${var.bot_name} with the task role"
  }

  spec = {
    roles       = ["Bot"]
    bot_name    = teleport_bot.this.metadata.name
    join_method = "iam"
    allow = [{
      aws_account = var.aws_account
      aws_arn     = var.bot_aws_arn
    }]
  }
}

resource "teleport_provision_token" "app" {
  count = var.app_aws_arn == null ? 0 : 1

  version = "v2"

  metadata = {
    name        = var.app_token_name
    description = "Open-Inspect web app on ECS: the Teleport app service joins with the web task role"
  }

  spec = {
    roles       = ["App"]
    join_method = "iam"
    allow = [{
      aws_account = var.aws_account
      aws_arn     = var.app_aws_arn
    }]
  }
}

output "bot_token_name" {
  description = "Pass as `beams.join_token`."
  value       = teleport_provision_token.bot.metadata.name
}

output "app_token_name" {
  description = "Pass as `teleport_app_access.join_token`. Null unless app_aws_arn is set."
  value       = one(teleport_provision_token.app[*].metadata.name)
}

output "bot_name" {
  description = "The bot's name, for beams.delegation_bot or operator tooling."
  value       = teleport_bot.this.metadata.name
}

# The web terminal (Settings > Sandbox > Terminal): the Beams provider
# publishes each beam's ttyd port with `tsh beams publish`, which registers an
# ingress app owned by the bot. Opening one needs a role that matches those
# apps; this role matches every app the bot publishes, so its holders can open
# any session's terminal (the runtime's per-session token still applies).
# Assign it to people out of band, e.g. with `tctl users update`.
variable "terminal_role_name" {
  description = "Name of the role that opens the bot's published web terminals. Null creates no role."
  type        = string
  default     = "open-inspect-terminal"
}

resource "teleport_role" "terminal" {
  count = var.terminal_role_name == null ? 0 : 1

  version = "v8"

  metadata = {
    name        = var.terminal_role_name
    description = "Open-Inspect: open the web terminals the ${var.bot_name} bot publishes from its beams"
  }

  spec = {
    allow = {
      app_labels_expression = "labels[\"teleport.internal/beams/app-type\"] == \"ingress\" && labels[\"teleport.internal/beams/owner\"] == \"bot-${teleport_bot.this.metadata.name}\""
    }
  }
}

output "terminal_role_name" {
  description = "The terminal role, to assign to the people who may open session terminals. Null unless terminal_role_name is set."
  value       = one(teleport_role.terminal[*].metadata.name)
}

# SSH into session beams with `tsh beams ssh <beam>`, for operators who use
# tsh. The bot owns every session beam, and the preset beam-user role only
# covers a user's own beams, so this role matches the bot's beams instead.
# It gives its holders a shell on any session's beam, with no per-session
# token: the role is the only gate. Assign it out of band, like the terminal
# role.
variable "ssh_role_name" {
  description = "Name of the role that can list and SSH into the bot's beams. Null creates no role."
  type        = string
  default     = "open-inspect-ssh"
}

resource "teleport_role" "ssh" {
  count = var.ssh_role_name == null ? 0 : 1

  version = "v8"

  metadata = {
    name        = var.ssh_role_name
    description = "Open-Inspect: list and SSH into the beams the ${var.bot_name} bot runs"
  }

  spec = {
    allow = {
      logins                 = ["beams"]
      beam_labels_expression = "labels[\"teleport.internal/beams/owner\"] == \"bot-${teleport_bot.this.metadata.name}\""
      node_labels_expression = "labels[\"teleport.internal/beams/owner\"] == \"bot-${teleport_bot.this.metadata.name}\""
      rules = [{
        resources = ["beam"]
        verbs     = ["list", "read"]
      }]
    }
  }
}

output "ssh_role_name" {
  description = "The SSH role, to assign to operators who may open a shell on session beams. Null unless ssh_role_name is set."
  value       = one(teleport_role.ssh[*].metadata.name)
}
