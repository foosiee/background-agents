# Plans the module against a mocked provider: no credentials, no AWS account.
# `override_during = plan` makes computed values (ARNs, repository URLs) known
# at plan time, so the container definitions can be decoded and checked.

mock_provider "aws" {
  override_during = plan
}

mock_provider "aws" {
  alias           = "us_east_1"
  override_during = plan
}

mock_provider "random" {}

override_data {
  target = data.aws_availability_zones.available
  values = { names = ["us-west-2a", "us-west-2b", "us-west-2c"] }
}

override_data {
  target = data.aws_region.current
  values = { region = "us-west-2" }
}

override_data {
  target = data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}

variables {
  name            = "oi-ecs-test"
  hostname        = "control-plane.example.com"
  route53_zone_id = "Z123EXAMPLE"
}

run "single_writer_by_default" {
  command = plan

  assert {
    condition = (
      aws_ecs_service.control_plane.desired_count == 1 &&
      aws_ecs_service.control_plane.deployment_minimum_healthy_percent == 0 &&
      aws_ecs_service.control_plane.deployment_maximum_percent == 100
    )
    error_message = "The control plane must run one task and stop it before starting its replacement: two hosts must never write the same SQLite files or replica."
  }

  assert {
    condition     = [for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container.name] == ["volume-init", "app", "litestream"]
    error_message = "Without beams, the task runs the volume init, the app and the Litestream sidecar, in that order."
  }

  assert {
    condition     = length(aws_ecs_service.web) == 0 && length(aws_lb_listener_rule.web) == 0 && length(aws_efs_file_system.data) == 0
    error_message = "A deployment that does not opt in must get no web service and no file system."
  }

  assert {
    condition = contains(
      [for variable in one([for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container if container.name == "app"]).environment : "${variable.name}=${variable.value}"],
      "WORKER_URL=https://control-plane.example.com",
    )
    error_message = "WORKER_URL must be the public https URL beams and browsers reach."
  }
}

run "beams_with_tbot_sidecar" {
  command = plan

  variables {
    beams = {
      proxy      = "example.teleport.sh:443"
      base_phase = "openinspect-base"
      join_token = "open-inspect-bot"
    }
  }

  assert {
    condition     = [for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container.name] == ["volume-init", "tbot", "app", "litestream"]
    error_message = "identity_source = \"tbot\" adds the tbot sidecar before the app."
  }

  assert {
    condition = length(setsubtract(
      ["SANDBOX_PROVIDER=beams", "BEAMS_PROXY=example.teleport.sh:443", "BEAMS_IDENTITY_FILE=/var/lib/teleport/identity/identity", "BEAMS_BASE_PHASE=openinspect-base"],
      [for variable in one([for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container if container.name == "app"]).environment : "${variable.name}=${variable.value}"],
    )) == 0
    error_message = "The app must be pointed at the sidecar's identity output."
  }

  assert {
    condition = (
      yamldecode(base64decode(one([for variable in one([for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container if container.name == "tbot"]).environment : variable.value if variable.name == "TBOT_CONFIG"]))).outputs[0].allow_reissue == true &&
      yamldecode(base64decode(one([for variable in one([for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container if container.name == "tbot"]).environment : variable.value if variable.name == "TBOT_CONFIG"]))).onboarding.join_method == "iam"
    )
    error_message = "tbot must join with the IAM method and ask for reissuable credentials, which a bot with direct role assignment requires."
  }

  assert {
    condition = !contains(
      [for variable in one([for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container if container.name == "app"]).environment : variable.name],
      "BEAMS_IDENTITY_MODE",
    )
    error_message = "Delegated mode must stay off unless asked for."
  }
}

run "beams_identity_from_secret" {
  command = plan

  variables {
    beams = {
      proxy               = "example.teleport.sh:443"
      base_phase          = "openinspect-base"
      identity_source     = "secret"
      identity_secret_arn = "arn:aws:secretsmanager:us-west-2:123456789012:secret:oi/teleport-identity-AbCdEf"
    }
  }

  assert {
    condition     = [for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container.name] == ["volume-init", "teleport-identity", "app", "litestream"]
    error_message = "identity_source = \"secret\" writes the identity in an init container instead of running tbot."
  }

  assert {
    condition     = strcontains(aws_iam_role_policy.execution[0].policy, "arn:aws:secretsmanager:us-west-2:123456789012:secret:oi/teleport-identity-AbCdEf")
    error_message = "The execution role must be able to read the identity secret."
  }
}

run "beams_tbot_needs_a_join_token" {
  command = plan

  variables {
    beams = {
      proxy      = "example.teleport.sh:443"
      base_phase = "openinspect-base"
    }
  }

  expect_failures = [var.beams]
}

run "beams_delegated_mode" {
  command = plan

  variables {
    beams = {
      proxy          = "example.teleport.sh:443"
      base_phase     = "openinspect-base"
      join_token     = "open-inspect-bot"
      delegated_mode = true
      delegation_bot = "open-inspect"
    }
  }

  assert {
    condition = length(setsubtract(
      ["BEAMS_IDENTITY_MODE=delegated", "BEAMS_DELEGATION_BOT=open-inspect", "BEAMS_TBOT_JOIN_METHOD=iam", "BEAMS_TBOT_TOKEN=open-inspect-bot", "BEAMS_TBOT_STORAGE=/var/lib/teleport/delegation-bot"],
      [for variable in one([for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container if container.name == "app"]).environment : "${variable.name}=${variable.value}"],
    )) == 0
    error_message = "Delegated mode must give the app's own tbot an IAM join and writable storage on the Teleport volume."
  }
}

run "web_behind_the_alb" {
  command = plan

  variables {
    web = { hostname = "app.example.com" }
  }

  assert {
    condition     = length(aws_ecs_service.web) == 1 && length(aws_lb_listener_rule.web) == 1 && length(aws_route53_record.web) == 1
    error_message = "`web` with a hostname runs the web service behind the ALB."
  }

  assert {
    condition = contains(
      [for variable in one([for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container if container.name == "app"]).environment : "${variable.name}=${variable.value}"],
      "WEB_APP_URL=https://app.example.com",
    )
    error_message = "The control plane's WEB_APP_URL follows the web hostname."
  }

  assert {
    condition     = output.web_build_args.NEXT_PUBLIC_WS_URL == "wss://control-plane.example.com"
    error_message = "The web image's WebSocket URL is the control plane's host."
  }
}

run "web_through_teleport_app_access" {
  command = plan

  variables {
    web = {}
    teleport_app_access = {
      proxy       = "example.teleport.sh:443"
      join_token  = "open-inspect-app"
      public_addr = "open-inspect.example.teleport.sh"
    }
  }

  assert {
    condition     = length(aws_lb_listener_rule.web) == 0 && length(aws_lb_target_group.web) == 0 && length(aws_vpc_security_group_ingress_rule.web_from_alb) == 0
    error_message = "A web app that trusts Teleport's assertion header must not be reachable through the ALB."
  }

  assert {
    condition     = [for container in jsondecode(aws_ecs_task_definition.web[0].container_definitions) : container.name] == ["web", "teleport-app-service"]
    error_message = "The Teleport app service runs beside the web app."
  }

  assert {
    condition = contains(
      [for variable in one([for container in jsondecode(aws_ecs_task_definition.web[0].container_definitions) : container if container.name == "web"]).environment : "${variable.name}=${variable.value}"],
      "TRUST_TELEPORT_APP_ACCESS=true",
    )
    error_message = "The web app must trust the App Access assertion."
  }

  assert {
    condition = length(setsubtract(
      ["TELEPORT_APP_JWKS_URL=https://example.teleport.sh/.well-known/jwks.json", "TELEPORT_APP_AUDIENCE=http://localhost:3000", "WEB_APP_URL=https://open-inspect.example.teleport.sh"],
      [for variable in one([for container in jsondecode(aws_ecs_task_definition.control_plane.container_definitions) : container if container.name == "app"]).environment : "${variable.name}=${variable.value}"],
    )) == 0
    error_message = "The control plane verifies App Access assertions against the cluster's JWKS and the app's uri."
  }
}

run "data_on_efs" {
  command = plan

  variables {
    data_volume = "efs"
  }

  assert {
    condition     = length(aws_efs_file_system.data) == 1 && length(aws_efs_mount_target.data) == 2 && length(aws_efs_access_point.data) == 1
    error_message = "data_volume = \"efs\" creates the file system, a mount target per subnet and the access point."
  }
}
