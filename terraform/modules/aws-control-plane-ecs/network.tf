# One VPC with public subnets in two AZs, which an ALB requires. The tasks
# take public addresses in the same subnets rather than sitting behind a NAT
# gateway: they reach ECR, Secrets Manager, CloudWatch and Teleport over the
# internet gateway, S3 over a free gateway endpoint, and their security groups
# admit nothing but the ALB.

resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = merge(local.tags, { Name = "${var.name}-vpc" })
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id

  tags = merge(local.tags, { Name = "${var.name}-igw" })
}

resource "aws_subnet" "public" {
  count = length(var.public_subnet_cidrs)

  vpc_id                  = aws_vpc.this.id
  cidr_block              = var.public_subnet_cidrs[count.index]
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = false # the services ask for public addresses themselves

  tags = merge(local.tags, { Name = "${var.name}-public-${local.azs[count.index]}" })
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }

  tags = merge(local.tags, { Name = "${var.name}-public" })
}

resource "aws_route_table_association" "public" {
  count = length(aws_subnet.public)

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# Media and Litestream's continuous replication are most of the egress.
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.this.id
  service_name      = "com.amazonaws.${local.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.public.id]

  tags = merge(local.tags, { Name = "${var.name}-s3" })
}

# ---------------------------------------------------------------------------
# Security groups
# ---------------------------------------------------------------------------

resource "aws_security_group" "alb" {
  name_prefix = "${var.name}-alb-"
  description = "Open-Inspect ALB: HTTP and HTTPS in, the tasks out"
  vpc_id      = aws_vpc.this.id

  tags = merge(local.tags, { Name = "${var.name}-alb" })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  for_each = toset(local.cloudfront_enabled ? [] : var.ingress_cidrs)

  security_group_id = aws_security_group.alb.id
  description       = "HTTP, redirected to HTTPS"
  cidr_ipv4         = each.value
  from_port         = 80
  to_port           = 80
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  # With public paths, listener rules enforce the allowlist (alb.tf).
  for_each = toset(local.cloudfront_enabled ? [] : (
    local.public_paths_enabled ? ["0.0.0.0/0"] : var.ingress_cidrs
  ))

  security_group_id = aws_security_group.alb.id
  description       = "HTTPS and WebSockets"
  cidr_ipv4         = each.value
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "alb_to_vpc" {
  security_group_id = aws_security_group.alb.id
  description       = "To the tasks"
  cidr_ipv4         = var.vpc_cidr
  ip_protocol       = "-1"
}

resource "aws_security_group" "control_plane" {
  name_prefix = "${var.name}-control-plane-"
  description = "Open-Inspect control-plane task: the ALB in, everything out"
  vpc_id      = aws_vpc.this.id

  tags = merge(local.tags, { Name = "${var.name}-control-plane" })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "control_plane_from_alb" {
  security_group_id            = aws_security_group.control_plane.id
  description                  = "Control plane port, from the ALB only"
  referenced_security_group_id = aws_security_group.alb.id
  from_port                    = 8787
  to_port                      = 8787
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "control_plane_all" {
  security_group_id = aws_security_group.control_plane.id
  description       = "All outbound: AWS APIs, Teleport, sandbox providers, model APIs"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

resource "aws_security_group" "web" {
  count = local.web_enabled ? 1 : 0

  name_prefix = "${var.name}-web-"
  description = "Open-Inspect web task: the ALB in (unless published through Teleport), everything out"
  vpc_id      = aws_vpc.this.id

  tags = merge(local.tags, { Name = "${var.name}-web" })

  lifecycle {
    create_before_destroy = true
  }
}

# Absent with Teleport App Access: the web app trusts Teleport's assertion
# header then, so nothing but the app service in its own task may reach it.
resource "aws_vpc_security_group_ingress_rule" "web_from_alb" {
  count = local.web_on_alb ? 1 : 0

  security_group_id            = aws_security_group.web[0].id
  description                  = "Web app port, from the ALB only"
  referenced_security_group_id = aws_security_group.alb.id
  from_port                    = 3000
  to_port                      = 3000
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "control_plane_from_web" {
  count = local.web_enabled ? 1 : 0

  security_group_id            = aws_security_group.control_plane.id
  description                  = "Control plane port, from the web app over the private name"
  referenced_security_group_id = aws_security_group.web[0].id
  from_port                    = 8787
  to_port                      = 8787
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "web_all" {
  count = local.web_enabled ? 1 : 0

  security_group_id = aws_security_group.web[0].id
  description       = "All outbound: the control plane through the ALB, Teleport"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

resource "aws_security_group" "efs" {
  count = local.efs ? 1 : 0

  name_prefix = "${var.name}-efs-"
  description = "Open-Inspect data file system: NFS from the control-plane task"
  vpc_id      = aws_vpc.this.id

  tags = merge(local.tags, { Name = "${var.name}-efs" })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "efs_from_control_plane" {
  count = local.efs ? 1 : 0

  security_group_id            = aws_security_group.efs[0].id
  description                  = "NFS from the control-plane task"
  referenced_security_group_id = aws_security_group.control_plane.id
  from_port                    = 2049
  to_port                      = 2049
  ip_protocol                  = "tcp"
}
