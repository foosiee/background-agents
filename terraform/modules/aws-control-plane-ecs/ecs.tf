# The control plane: one Fargate task, never two.
#
# The Node host keeps its state in SQLite under DATA_DIR and is a single
# writer by design, so the service runs exactly one task and a deployment
# stops the old task before it starts the new one (minimum 0%, maximum 100%).
# A deploy is therefore a short outage -- the drain, then the new task's image
# pull, restore and boot -- in exchange for two hosts never writing the same
# files or the same Litestream replica. Do not `aws ecs run-task` this task
# definition alongside the service for the same reason.
#
# Containers in the task, in start order:
#
#   volume-init        root, exits: owns the shared volumes to the image's uid
#   teleport-identity  exits: writes the Secrets Manager identity (identity_source = "secret")
#   tbot               keeps the shared Beams identity renewed (identity_source = "tbot")
#   app                the Node host; its entrypoint restores global.db from S3 on an empty /data
#   litestream         replicates global.db to S3 once the app is healthy

resource "aws_ecs_cluster" "this" {
  name = var.name

  lifecycle {
    precondition {
      condition     = var.teleport_app_access == null || var.web != null
      error_message = "teleport_app_access publishes the web app, so it needs `web`."
    }
    precondition {
      condition     = (var.cloudfront == null) == (var.hostname != null)
      error_message = "Set exactly one of `hostname` and `cloudfront`: with cloudfront the control plane answers on the distribution's own name."
    }
    precondition {
      condition     = var.web == null || try(var.web.hostname != null, false) || var.teleport_app_access != null
      error_message = "web.hostname is required unless teleport_app_access publishes the web app instead of the ALB."
    }
    precondition {
      condition     = var.cloudfront == null || !local.web_on_alb
      error_message = "With cloudfront the web app cannot sit behind the ALB; publish it with teleport_app_access."
    }
  }

  setting {
    name  = "containerInsights"
    value = var.container_insights ? "enabled" : "disabled"
  }

  tags = local.tags
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/open-inspect/${var.name}"
  retention_in_days = var.log_retention_days
  tags              = local.tags
}

locals {
  # A container that exits is restarted in place, keeping the task -- and on
  # ephemeral storage, the task's files -- rather than replacing it. Only once
  # it has run for the attempt period, so a crash loop still fails the task.
  restart_policy = {
    enabled              = true
    restartAttemptPeriod = 60
  }

  data_mount     = { sourceVolume = "data", containerPath = local.data_dir, readOnly = false }
  teleport_mount = { sourceVolume = "teleport", containerPath = local.teleport_dir, readOnly = false }

  # On EFS the access point already owns /data to the image's uid, and a
  # recursive walk of a network file system on every start is the wrong cost.
  volume_init_script = join(" && ", concat(
    ["set -eu"],
    ["install -d -o ${local.app_uid} -g ${local.app_uid} -m 700 ${local.teleport_dir} ${local.identity_dir} ${local.delegation_bot_storage}"],
    local.efs ? [] : ["install -d -o ${local.app_uid} -g ${local.app_uid} -m 700 ${local.data_dir}"],
  ))

  volume_init_container = {
    name        = "volume-init"
    image       = local.image
    essential   = false
    user        = "0"
    entryPoint  = ["/bin/sh", "-c"]
    command     = [local.volume_init_script]
    mountPoints = [local.data_mount, local.teleport_mount]
    logConfiguration = {
      logDriver = "awslogs"
      options   = merge(local.log_options, { "awslogs-stream-prefix" = "control-plane" })
    }
  }

  # The identity file arrives as an environment variable and leaves as a file
  # only the app's uid can read, written whole before it is renamed into place.
  identity_secret_container = {
    name       = "teleport-identity"
    image      = local.image
    essential  = false
    user       = tostring(local.app_uid)
    entryPoint = ["/bin/sh", "-c"]
    command = [
      "umask 077 && printf '%s\\n' \"$TELEPORT_IDENTITY\" > ${local.identity_file}.new && mv ${local.identity_file}.new ${local.identity_file}",
    ]
    secrets     = local.identity_from_secret ? [{ name = "TELEPORT_IDENTITY", valueFrom = var.beams.identity_secret_arn }] : []
    mountPoints = [local.teleport_mount]
    dependsOn   = [{ containerName = "volume-init", condition = "SUCCESS" }]
    logConfiguration = {
      logDriver = "awslogs"
      options   = merge(local.log_options, { "awslogs-stream-prefix" = "control-plane" })
    }
  }

  # Not essential: a Teleport-side problem (no join token yet, a role change)
  # should fail Beams launches with tsh's error, not take the whole control
  # plane down. The restart policy brings tbot back if it exits; the health
  # check only reports whether an identity has been written.
  tbot_container = {
    name       = "tbot"
    image      = local.image
    essential  = false
    entryPoint = ["/usr/local/bin/tbot"]
    command    = ["start"]
    environment = [
      { name = "AWS_REGION", value = local.region },
      { name = "TBOT_CONFIG", value = local.tbot_sidecar ? base64encode(yamlencode(local.tbot_config)) : "" },
    ]
    mountPoints   = [local.teleport_mount]
    dependsOn     = [{ containerName = "volume-init", condition = "SUCCESS" }]
    restartPolicy = local.restart_policy
    healthCheck = {
      command     = ["CMD-SHELL", "test -s ${local.identity_file}"]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 120
    }
    logConfiguration = {
      logDriver = "awslogs"
      options   = merge(local.log_options, { "awslogs-stream-prefix" = "control-plane" })
    }
  }

  app_container = {
    name      = "app"
    image     = local.image
    essential = true
    portMappings = [{
      name          = "http"
      containerPort = 8787
      protocol      = "tcp"
    }]
    environment = local.control_plane_environment
    secrets     = local.control_plane_secrets
    mountPoints = [local.data_mount, local.teleport_mount]
    dependsOn = concat(
      [{ containerName = "volume-init", condition = "SUCCESS" }],
      local.identity_from_secret ? [{ containerName = "teleport-identity", condition = "SUCCESS" }] : [],
      # START, not HEALTHY: the host boots without waiting for Teleport, for
      # the reason the tbot container is not essential.
      local.tbot_sidecar ? [{ containerName = "tbot", condition = "START" }] : [],
    )
    # SHUTDOWN_TIMEOUT_MS (30 s) plus the host's own 5 s before it forces its
    # exit, as compose's stop_grace_period does.
    stopTimeout   = 40
    restartPolicy = local.restart_policy
    # The image's HEALTHCHECK, which ECS does not read from the image.
    healthCheck = {
      command     = ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval    = 10
      timeout     = 3
      retries     = 3
      startPeriod = 60
    }
    logConfiguration = {
      logDriver = "awslogs"
      options   = merge(local.log_options, { "awslogs-stream-prefix" = "control-plane" })
    }
  }

  # The same command and configuration as compose's litestream service, from
  # the control-plane image, which carries the binary and /etc/litestream.yml.
  # The entrypoint is bypassed so this container never attempts a restore of
  # its own. Essential: a deployment that has stopped replicating should be
  # replaced, not left running quietly without a backup.
  litestream_container = {
    name       = "litestream"
    image      = local.image
    essential  = true
    entryPoint = ["/usr/local/bin/litestream"]
    command    = ["replicate", "-config", "/etc/litestream.yml"]
    environment = [
      { name = "AWS_REGION", value = local.region },
      { name = "LITESTREAM_BUCKET", value = aws_s3_bucket.backups.bucket },
    ]
    mountPoints   = [local.data_mount]
    dependsOn     = [{ containerName = "app", condition = "HEALTHY" }]
    restartPolicy = local.restart_policy
    logConfiguration = {
      logDriver = "awslogs"
      options   = merge(local.log_options, { "awslogs-stream-prefix" = "control-plane" })
    }
  }

  control_plane_containers = concat(
    [local.volume_init_container],
    local.identity_from_secret ? [local.identity_secret_container] : [],
    local.tbot_sidecar ? [local.tbot_container] : [],
    [local.app_container, local.litestream_container],
  )
}

resource "aws_ecs_task_definition" "control_plane" {
  family                   = "${var.name}-control-plane"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.control_plane_cpu)
  memory                   = tostring(var.control_plane_memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.control_plane_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  ephemeral_storage {
    size_in_gib = var.ephemeral_storage_gb
  }

  container_definitions = jsonencode(local.control_plane_containers)

  volume {
    name = "data"

    dynamic "efs_volume_configuration" {
      for_each = local.efs ? [1] : []

      content {
        file_system_id     = aws_efs_file_system.data[0].id
        transit_encryption = "ENABLED"

        authorization_config {
          access_point_id = aws_efs_access_point.data[0].id
          iam             = "ENABLED"
        }
      }
    }
  }

  volume {
    name = "teleport"
  }

  tags = local.tags

  lifecycle {
    precondition {
      condition     = length(setintersection(keys(local.control_plane_env_map), keys(local.secret_value_from))) == 0
      error_message = "A key is set both in `config` (or derived by the module) and as a secret: ${join(", ", setintersection(keys(local.control_plane_env_map), keys(local.secret_value_from)))}. Keep each key in one place."
    }
  }
}

resource "aws_ecs_service" "control_plane" {
  name            = "${var.name}-control-plane"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.control_plane.arn
  launch_type     = "FARGATE"

  # One writer, always: see the top of this file.
  desired_count                      = 1
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # Long enough for a restore from the replica plus migrations before the ALB's
  # health check counts against the task.
  health_check_grace_period_seconds = 180

  enable_execute_command  = var.enable_execute_command
  enable_ecs_managed_tags = true
  propagate_tags          = "SERVICE"

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.control_plane.id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.control_plane.arn
    container_name   = "app"
    container_port   = 8787
  }

  # The web app's server side reaches the control plane by this private name
  # (web.tf), not through the ALB: an allowlisted ALB would refuse the web
  # task's public address.
  dynamic "service_registries" {
    for_each = local.web_enabled ? [1] : []

    content {
      registry_arn = aws_service_discovery_service.control_plane[0].arn
    }
  }

  # The target group must belong to a listener before a service can use it, and
  # the file system must be mountable before a task can start.
  depends_on = [
    aws_lb_listener_rule.control_plane,
    aws_efs_mount_target.data,
    aws_iam_role_policy.execution,
  ]

  tags = local.tags
}
