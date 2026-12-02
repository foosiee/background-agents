# =============================================================================
# CloudFront in front of the ALB (optional, `cloudfront`)
# =============================================================================
# For a deployment without a domain of its own: CloudFront serves HTTPS on its
# own *.cloudfront.net name with AWS's certificate, so the control plane needs
# no ACM certificate or Route 53 zone. WebSockets pass through CloudFront.
#
# Who may connect is decided by an AWS WAF web ACL on the distribution: only
# `cloudfront.allowed_cidrs` (an operator's address, the beams' egress) get in.
# The ALB then admits only CloudFront's origin-facing addresses, and only
# requests carrying a secret header this distribution adds, so another
# CloudFront distribution cannot reach the ALB around the web ACL.
#
# CloudFront reaches the ALB over plain HTTP: the ALB's own name cannot hold a
# trusted certificate. Viewers always use HTTPS to CloudFront.

locals {
  cloudfront_enabled = var.cloudfront != null

  # The FQDN WORKER_URL, the web app and the beams use.
  public_hostname = local.cloudfront_enabled ? one(aws_cloudfront_distribution.this[*].domain_name) : var.hostname

  origin_verify_header = "X-Origin-Verify"
}

resource "random_password" "origin_verify" {
  count = local.cloudfront_enabled ? 1 : 0

  length  = 48
  special = false
}

data "aws_ec2_managed_prefix_list" "cloudfront_origin_facing" {
  count = local.cloudfront_enabled ? 1 : 0

  name = "com.amazonaws.global.cloudfront.origin-facing"
}

data "aws_cloudfront_cache_policy" "caching_disabled" {
  count = local.cloudfront_enabled ? 1 : 0

  name = "Managed-CachingDisabled"
}

# Everything the viewer sent except Host: the ALB routes by the secret header,
# and the origin is addressed by the ALB's own name.
data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  count = local.cloudfront_enabled ? 1 : 0

  name = "Managed-AllViewerExceptHostHeader"
}

# ---------------------------------------------------------------------------
# WAF: the allowlist (CloudFront-scoped resources live in us-east-1)
# ---------------------------------------------------------------------------

resource "aws_wafv2_ip_set" "allowed" {
  count    = local.cloudfront_enabled ? 1 : 0
  provider = aws.us_east_1

  name               = "${var.name}-allowed"
  description        = "Addresses allowed to reach ${var.name}"
  scope              = "CLOUDFRONT"
  ip_address_version = "IPV4"
  addresses          = var.cloudfront.allowed_cidrs

  tags = local.tags
}

resource "aws_wafv2_web_acl" "this" {
  count    = local.cloudfront_enabled ? 1 : 0
  provider = aws.us_east_1

  name        = var.name
  description = "Only the allowlist reaches ${var.name}"
  scope       = "CLOUDFRONT"

  default_action {
    block {}
  }

  rule {
    name     = "allowlist"
    priority = 0

    action {
      allow {}
    }

    statement {
      ip_set_reference_statement {
        arn = aws_wafv2_ip_set.allowed[0].arn
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name}-allowlist"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = var.name
    sampled_requests_enabled   = true
  }

  tags = local.tags
}

# ---------------------------------------------------------------------------
# Distribution
# ---------------------------------------------------------------------------

resource "aws_cloudfront_distribution" "this" {
  count = local.cloudfront_enabled ? 1 : 0

  enabled         = true
  comment         = "${var.name} control plane"
  is_ipv6_enabled = false
  price_class     = var.cloudfront.price_class
  web_acl_id      = aws_wafv2_web_acl.this[0].arn
  http_version    = "http2"

  origin {
    origin_id   = "alb"
    domain_name = aws_lb.this.dns_name

    custom_origin_config {
      http_port                = 80
      https_port               = 443
      origin_protocol_policy   = "http-only"
      origin_ssl_protocols     = ["TLSv1.2"]
      origin_read_timeout      = 60
      origin_keepalive_timeout = 60
    }

    custom_header {
      name  = local.origin_verify_header
      value = random_password.origin_verify[0].result
    }
  }

  default_cache_behavior {
    target_origin_id         = "alb"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    compress                 = true
    cache_policy_id          = data.aws_cloudfront_cache_policy.caching_disabled[0].id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host[0].id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }

  tags = local.tags
}

# The ALB's HTTP listener serves CloudFront only: requests without the secret
# header get the listener's default 403.
resource "aws_lb_listener_rule" "control_plane_from_cloudfront" {
  count = local.cloudfront_enabled ? 1 : 0

  listener_arn = aws_lb_listener.http.arn
  priority     = 10

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.control_plane.arn
  }

  condition {
    http_header {
      http_header_name = local.origin_verify_header
      values           = [random_password.origin_verify[0].result]
    }
  }

  tags = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "alb_from_cloudfront" {
  count = local.cloudfront_enabled ? 1 : 0

  security_group_id = aws_security_group.alb.id
  description       = "HTTP from CloudFront origin-facing addresses"
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront_origin_facing[0].id
  from_port         = 80
  to_port           = 80
  ip_protocol       = "tcp"
}
