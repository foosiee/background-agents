# Public paths through an IP-allowlisted ALB (public_path_patterns), planned against mocked providers.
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

run "allowlist_without_public_paths" {
  command = plan

  variables {
    ingress_cidrs = ["198.51.100.7/32"]
  }

  assert {
    condition     = toset([for rule in aws_vpc_security_group_ingress_rule.alb_https : rule.cidr_ipv4]) == toset(["198.51.100.7/32"])
    error_message = "Without public paths the security group alone enforces the allowlist."
  }

  assert {
    condition     = length(aws_lb_listener_rule.control_plane_public) == 0 && length(aws_lb_listener_rule.outside_allowlist) == 0
    error_message = "No public-path or refusal rules unless public paths are asked for."
  }
}

run "public_webhook_paths" {
  command = plan

  variables {
    ingress_cidrs        = ["198.51.100.7/32", "203.0.113.0/28", "192.0.2.1/32", "192.0.2.2/32", "192.0.2.3/32"]
    public_path_patterns = ["/webhooks/automation/*"]
  }

  assert {
    condition     = [for rule in aws_vpc_security_group_ingress_rule.alb_https : rule.cidr_ipv4] == ["0.0.0.0/0"]
    error_message = "With public paths, HTTPS opens to the internet and listener rules take over the allowlist."
  }

  assert {
    condition = (
      aws_lb_listener_rule.control_plane_public[0].priority == 5 &&
      toset(flatten([for c in aws_lb_listener_rule.control_plane_public[0].condition : [for p in c.path_pattern : p.values]])) == toset(["/webhooks/automation/*"])
    )
    error_message = "The public paths are forwarded first, from anywhere."
  }

  assert {
    condition = (
      length(aws_lb_listener_rule.control_plane) == 2 &&
      [for rule in aws_lb_listener_rule.control_plane : toset(flatten([for c in rule.condition : [for ip in c.source_ip : ip.values]]))] == [
        toset(["198.51.100.7/32", "203.0.113.0/28", "192.0.2.1/32", "192.0.2.2/32"]),
        toset(["192.0.2.3/32"]),
      ]
    )
    error_message = "Every other control-plane path is forwarded only from the allowlist, four CIDRs per rule."
  }

  assert {
    condition     = aws_lb_listener_rule.outside_allowlist[0].action[0].fixed_response[0].status_code == "403"
    error_message = "Everyone else gets a 403."
  }
}
