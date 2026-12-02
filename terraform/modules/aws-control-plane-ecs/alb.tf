# One ALB for both services, routing by Host header. ALBs carry WebSockets
# natively (the Upgrade passes through an HTTP/1.1 listener rule like any other
# request), so the session and runtime sockets need nothing beyond an idle
# timeout long enough for them.
#
# The ALB appends to X-Forwarded-For rather than overwriting it, so the web
# app's TRUST_X_FORWARDED_FOR (which reads the header whole) is deliberately
# left unset here: a client could otherwise choose the address it is
# rate-limited by.

resource "aws_lb" "this" {
  name               = var.name
  load_balancer_type = "application"
  internal           = false
  security_groups    = [aws_security_group.alb.id]
  subnets            = aws_subnet.public[*].id

  idle_timeout               = var.alb_idle_timeout_seconds
  drop_invalid_header_fields = true

  tags = local.tags
}

resource "aws_lb_target_group" "control_plane" {
  name        = "${var.name}-cp"
  port        = 8787
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.this.id

  # The host drains on SIGTERM (SHUTDOWN_TIMEOUT_MS); the ALB stops sending new
  # requests first.
  deregistration_delay = 30

  health_check {
    path                = "/healthz"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = merge(local.tags, { Name = "${var.name}-control-plane" })
}

resource "aws_lb_target_group" "web" {
  count = local.web_on_alb ? 1 : 0

  name        = "${var.name}-web"
  port        = 3000
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.this.id

  deregistration_delay = 15

  health_check {
    path                = "/favicon.ico"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = merge(local.tags, { Name = "${var.name}-web" })
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"

  # Behind CloudFront this listener is the only one, and it forwards only
  # requests carrying CloudFront's secret header (cloudfront.tf).
  dynamic "default_action" {
    for_each = local.cloudfront_enabled ? [] : [1]

    content {
      type = "redirect"

      redirect {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }

  dynamic "default_action" {
    for_each = local.cloudfront_enabled ? [1] : []

    content {
      type = "fixed-response"

      fixed_response {
        content_type = "text/plain"
        message_body = "Forbidden"
        status_code  = "403"
      }
    }
  }

  tags = local.tags
}

resource "aws_lb_listener" "https" {
  count = local.cloudfront_enabled ? 0 : 1

  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = local.certificate_arn

  # A Host the module does not serve gets a 404, not the control plane.
  default_action {
    type = "fixed-response"

    fixed_response {
      content_type = "text/plain"
      message_body = "Not found"
      status_code  = "404"
    }
  }

  tags = local.tags
}

locals {
  # With public paths the security group lets everyone reach 443, so the
  # allowlist is enforced here instead: a rule may hold five condition values,
  # one for the host and up to four source CIDRs, hence the chunks.
  public_paths_enabled = length(var.public_path_patterns) > 0 && !local.cloudfront_enabled
  allowlist_chunks     = local.public_paths_enabled ? chunklist(var.ingress_cidrs, 4) : [null]
}

# Paths anyone may reach (`public_path_patterns`); each authenticates its own requests.
resource "aws_lb_listener_rule" "control_plane_public" {
  count = local.public_paths_enabled ? 1 : 0

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 5

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.control_plane.arn
  }

  condition {
    host_header {
      values = [var.hostname]
    }
  }

  condition {
    path_pattern {
      values = var.public_path_patterns
    }
  }

  tags = local.tags
}

resource "aws_lb_listener_rule" "control_plane" {
  count = local.cloudfront_enabled ? 0 : length(local.allowlist_chunks)

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 10 + count.index

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.control_plane.arn
  }

  condition {
    host_header {
      values = [var.hostname]
    }
  }

  dynamic "condition" {
    for_each = local.public_paths_enabled ? [local.allowlist_chunks[count.index]] : []

    content {
      source_ip {
        values = condition.value
      }
    }
  }

  tags = local.tags
}

resource "aws_lb_listener_rule" "web" {
  count = local.web_on_alb ? length(local.allowlist_chunks) : 0

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 20 + count.index

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web[0].arn
  }

  condition {
    host_header {
      values = [local.web_hostname]
    }
  }

  dynamic "condition" {
    for_each = local.public_paths_enabled ? [local.allowlist_chunks[count.index]] : []

    content {
      source_ip {
        values = condition.value
      }
    }
  }

  tags = local.tags
}

# Outside the allowlist, everything but the public paths is refused.
resource "aws_lb_listener_rule" "outside_allowlist" {
  count = local.public_paths_enabled ? 1 : 0

  listener_arn = aws_lb_listener.https[0].arn
  priority     = 40

  action {
    type = "fixed-response"

    fixed_response {
      content_type = "text/plain"
      message_body = "Forbidden"
      status_code  = "403"
    }
  }

  condition {
    path_pattern {
      values = ["/*"]
    }
  }

  tags = local.tags
}

# ---------------------------------------------------------------------------
# Certificate (when the operator does not bring one)
# ---------------------------------------------------------------------------

resource "aws_acm_certificate" "this" {
  count = var.certificate_arn == null && !local.cloudfront_enabled ? 1 : 0

  domain_name               = var.hostname
  subject_alternative_names = local.web_hostname == null ? [] : [local.web_hostname]
  validation_method         = "DNS"

  tags = local.tags

  lifecycle {
    create_before_destroy = true
  }
}

# Keyed by the hostnames, which the configuration knows at plan time; the
# validation records themselves are only known once ACM has the request.
locals {
  certificate_domains = var.certificate_arn != null || local.cloudfront_enabled ? [] : compact([var.hostname, local.web_hostname])
}

resource "aws_route53_record" "certificate_validation" {
  for_each = toset(local.certificate_domains)

  zone_id         = var.route53_zone_id
  name            = one([for option in aws_acm_certificate.this[0].domain_validation_options : option.resource_record_name if option.domain_name == each.key])
  type            = one([for option in aws_acm_certificate.this[0].domain_validation_options : option.resource_record_type if option.domain_name == each.key])
  records         = [one([for option in aws_acm_certificate.this[0].domain_validation_options : option.resource_record_value if option.domain_name == each.key])]
  ttl             = 60
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "this" {
  count = var.certificate_arn == null && !local.cloudfront_enabled ? 1 : 0

  certificate_arn         = aws_acm_certificate.this[0].arn
  validation_record_fqdns = [for record in aws_route53_record.certificate_validation : record.fqdn]
}

locals {
  certificate_arn = var.certificate_arn != null ? var.certificate_arn : one(aws_acm_certificate_validation.this[*].certificate_arn)
}

# ---------------------------------------------------------------------------
# DNS (optional)
# ---------------------------------------------------------------------------

resource "aws_route53_record" "control_plane" {
  count = var.route53_zone_id == null || local.cloudfront_enabled ? 0 : 1

  zone_id = var.route53_zone_id
  name    = var.hostname
  type    = "A"

  alias {
    name                   = aws_lb.this.dns_name
    zone_id                = aws_lb.this.zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "web" {
  count = var.route53_zone_id != null && local.web_on_alb ? 1 : 0

  zone_id = var.route53_zone_id
  name    = local.web_hostname
  type    = "A"

  alias {
    name                   = aws_lb.this.dns_name
    zone_id                = aws_lb.this.zone_id
    evaluate_target_health = false
  }
}
