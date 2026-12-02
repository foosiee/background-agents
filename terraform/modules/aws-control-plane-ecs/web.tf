# The web app (packages/web) as its own service. It is stateless, so unlike the
# control plane it rolls (new tasks up before old ones go) and can run more
# than one task.
#
# It reaches the control plane at its public https:// URL through the ALB,
# the same URL the browser's WebSocket uses, rather than through service
# discovery: that keeps the two services independent and costs one hairpin
# through the internet gateway.
#
# With teleport_app_access, a `teleport` app-service container in the same
# task publishes http://localhost:3000 to the cluster and the ALB has no route
# to the web app at all.

locals {
  web_image = local.web_enabled ? "${aws_ecr_repository.web[0].repository_url}:${var.web.image_tag}" : null

  web_env_map = local.web_enabled ? {
    for key, value in {
      CONTROL_PLANE_URL = local.control_plane_private_url
      # Fargate sets HOSTNAME to the task's own name, overriding the image's
      # 0.0.0.0; Next.js then listens only on the ENI address and the health
      # check on 127.0.0.1 (and the app service on localhost) cannot reach it.
      HOSTNAME                  = "0.0.0.0"
      LOG_LEVEL                 = lookup(var.config, "LOG_LEVEL", "")
      NODE_OPTIONS              = "--max-old-space-size=${floor(var.web.memory * 0.6)}"
      TRUST_TELEPORT_APP_ACCESS = local.app_access ? "true" : ""
    } : key => value if value != ""
  } : {}

  web_container = local.web_enabled ? {
    name      = "web"
    image     = local.web_image
    essential = true
    portMappings = [{
      name          = "http"
      containerPort = 3000
      protocol      = "tcp"
    }]
    environment = [for key in sort(keys(local.web_env_map)) : { name = key, value = local.web_env_map[key] }]
    # The web app signs its control-plane requests with the secret the control
    # plane knows as SERVICE_AUTH_SECRET_WEB.
    secrets = [{ name = "SERVICE_AUTH_SECRET", valueFrom = lookup(local.secret_value_from, "SERVICE_AUTH_SECRET_WEB", "") }]
    healthCheck = {
      command     = ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/favicon.ico').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval    = 10
      timeout     = 3
      retries     = 3
      startPeriod = 30
    }
    logConfiguration = {
      logDriver = "awslogs"
      options   = merge(local.log_options, { "awslogs-stream-prefix" = "web" })
    }
  } : null

  # The distroless image has no shell, so its whole configuration arrives in
  # TELEPORT_CONFIG and the entrypoint is restated without the image's
  # `-c /etc/teleport/teleport.yaml`, a file that does not exist here.
  teleport_app_container = local.app_access ? {
    name       = "teleport-app-service"
    image      = "public.ecr.aws/gravitational/teleport-distroless:${var.teleport_version}"
    essential  = true
    entryPoint = ["/usr/bin/dumb-init", "/usr/local/bin/teleport", "start"]
    environment = [
      { name = "AWS_REGION", value = local.region },
      { name = "TELEPORT_CONFIG", value = base64encode(yamlencode(local.teleport_app_config)) },
    ]
    dependsOn = [{ containerName = "web", condition = "HEALTHY" }]
    logConfiguration = {
      logDriver = "awslogs"
      options   = merge(local.log_options, { "awslogs-stream-prefix" = "web" })
    }
  } : null

  # Two containers of different shapes: a conditional over the whole tuple
  # cannot type-check, so each one is included on its own.
  web_containers = concat(
    local.web_enabled ? [local.web_container] : [],
    local.web_enabled && local.app_access ? [local.teleport_app_container] : [],
  )

  # The same mapping docker-compose.yml's web build arguments use. Next.js
  # inlines these at build time, so CI builds the web image with them
  # (README.md).
  web_build_arg_sources = {
    NEXT_PUBLIC_APP_NAME         = "APP_NAME"
    NEXT_PUBLIC_APP_ICON_URL     = "APP_ICON_URL"
    NEXT_PUBLIC_SANDBOX_PROVIDER = "SANDBOX_PROVIDER"
    NEXT_PUBLIC_SCM_PROVIDER     = "SCM_PROVIDER"
  }

  web_build_args = merge(
    { NEXT_PUBLIC_WS_URL = "wss://${local.public_hostname}" },
    {
      for arg, key in local.web_build_arg_sources : arg => local.control_plane_env_map[key]
      if contains(keys(local.control_plane_env_map), key)
    },
  )
}

resource "aws_ecs_task_definition" "web" {
  count = local.web_enabled ? 1 : 0

  family                   = "${var.name}-web"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.web.cpu)
  memory                   = tostring(var.web.memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.web_task[0].arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode(local.web_containers)

  tags = local.tags

  lifecycle {
    precondition {
      condition     = contains(keys(local.secret_value_from), "SERVICE_AUTH_SECRET_WEB")
      error_message = "`web` needs SERVICE_AUTH_SECRET_WEB in secret_names or secret_arns: the web app signs its control-plane requests with it."
    }
  }
}

resource "aws_ecs_service" "web" {
  count = local.web_enabled ? 1 : 0

  name            = "${var.name}-web"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.web[0].arn
  launch_type     = "FARGATE"
  desired_count   = var.web.desired_count

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  health_check_grace_period_seconds = local.web_on_alb ? 60 : null

  enable_execute_command  = var.enable_execute_command
  enable_ecs_managed_tags = true
  propagate_tags          = "SERVICE"

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.web[0].id]
    assign_public_ip = true
  }

  dynamic "load_balancer" {
    for_each = local.web_on_alb ? [1] : []

    content {
      target_group_arn = aws_lb_target_group.web[0].arn
      container_name   = "web"
      container_port   = 3000
    }
  }

  depends_on = [aws_lb_listener_rule.web, aws_iam_role_policy.execution]

  tags = local.tags
}

# ---------------------------------------------------------------------------
# Private name for the control plane (Cloud Map), for the web app's server side
# ---------------------------------------------------------------------------
# Inside the VPC, plain HTTP to the task: the ALB's allowlist (`ingress_cidrs`)
# would refuse the web task's public address, and the hop never leaves the VPC.

locals {
  control_plane_private_url = local.web_enabled ? "http://control-plane.${var.name}.internal:8787" : null
}

resource "aws_service_discovery_private_dns_namespace" "this" {
  count = local.web_enabled ? 1 : 0

  name        = "${var.name}.internal"
  description = "Private names for ${var.name}"
  vpc         = aws_vpc.this.id

  tags = local.tags
}

resource "aws_service_discovery_service" "control_plane" {
  count = local.web_enabled ? 1 : 0

  name = "control-plane"

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.this[0].id
    routing_policy = "MULTIVALUE"

    dns_records {
      type = "A"
      ttl  = 10
    }
  }

  tags = local.tags
}
