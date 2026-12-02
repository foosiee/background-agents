# ---------------------------------------------------------------------------
# Buckets
# ---------------------------------------------------------------------------
# Media is what the control plane stores for users; backups holds Litestream's
# replica of the global store under control-plane/. Private, versioned and
# encrypted, as in ../aws-control-plane.

resource "aws_s3_bucket" "media" {
  bucket        = "${var.name}-media-${local.account_id}"
  force_destroy = var.force_destroy_storage

  tags = merge(local.tags, { Name = "${var.name}-media" })
}

resource "aws_s3_bucket" "backups" {
  bucket        = "${var.name}-backups-${local.account_id}"
  force_destroy = var.force_destroy_storage

  tags = merge(local.tags, { Name = "${var.name}-backups" })
}

locals {
  buckets = {
    media   = aws_s3_bucket.media.id
    backups = aws_s3_bucket.backups.id
  }
}

resource "aws_s3_bucket_public_access_block" "this" {
  for_each = local.buckets

  bucket                  = each.value
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "this" {
  for_each = local.buckets

  bucket = each.value
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  for_each = local.buckets

  bucket = each.value
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "this" {
  for_each = local.buckets

  bucket = each.value

  rule {
    id     = "expire-noncurrent-versions"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }

  # Runtime checkpoints of Beams sandboxes (control plane
  # src/sandbox/checkpoint-storage.ts): the control plane deletes superseded
  # ones, and this expires the rest, such as those of deleted sessions.
  dynamic "rule" {
    for_each = each.key == "media" ? [1] : []
    content {
      id     = "expire-sandbox-checkpoints"
      status = "Enabled"

      filter {
        prefix = "sandbox-checkpoints/"
      }

      expiration {
        days = var.sandbox_checkpoint_retention_days
      }
    }
  }

  depends_on = [aws_s3_bucket_versioning.this]
}

# ---------------------------------------------------------------------------
# Image registries
# ---------------------------------------------------------------------------

resource "aws_ecr_repository" "control_plane" {
  name                 = "${var.name}-control-plane"
  image_tag_mutability = "MUTABLE"
  force_delete         = var.force_destroy_storage

  image_scanning_configuration {
    scan_on_push = true
  }

  tags = merge(local.tags, { Name = "${var.name}-control-plane" })
}

resource "aws_ecr_repository" "web" {
  count = local.web_enabled ? 1 : 0

  name                 = "${var.name}-web"
  image_tag_mutability = "MUTABLE"
  force_delete         = var.force_destroy_storage

  image_scanning_configuration {
    scan_on_push = true
  }

  tags = merge(local.tags, { Name = "${var.name}-web" })
}

locals {
  ecr_lifecycle_policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the 20 most recent images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 20
      }
      action = { type = "expire" }
    }]
  })
}

resource "aws_ecr_lifecycle_policy" "control_plane" {
  repository = aws_ecr_repository.control_plane.name
  policy     = local.ecr_lifecycle_policy
}

resource "aws_ecr_lifecycle_policy" "web" {
  count = local.web_enabled ? 1 : 0

  repository = aws_ecr_repository.web[0].name
  policy     = local.ecr_lifecycle_policy
}

# ---------------------------------------------------------------------------
# Data file system (data_volume = "efs")
# ---------------------------------------------------------------------------
# Every file under DATA_DIR on EFS, so session files, the alarm index and the
# jobs table survive a deploy as they do on the EC2 module's EBS volume. The
# access point makes every NFS operation the image's uid and roots the task in
# its own directory; IAM authorization and TLS in transit are required by the
# task definition.

resource "aws_efs_file_system" "data" {
  count = local.efs ? 1 : 0

  encrypted        = true
  performance_mode = "generalPurpose"
  throughput_mode  = "elastic"

  tags = merge(local.tags, { Name = "${var.name}-data" })

  lifecycle {
    # The deployment's state, like the EC2 module's data volume. Releasing it
    # is a deliberate `terraform state rm`, not a mistyped destroy.
    prevent_destroy = true
  }
}

resource "aws_efs_backup_policy" "data" {
  count = local.efs ? 1 : 0

  file_system_id = aws_efs_file_system.data[0].id

  backup_policy {
    status = "ENABLED"
  }
}

resource "aws_efs_mount_target" "data" {
  count = local.efs ? length(aws_subnet.public) : 0

  file_system_id  = aws_efs_file_system.data[0].id
  subnet_id       = aws_subnet.public[count.index].id
  security_groups = [aws_security_group.efs[0].id]
}

resource "aws_efs_access_point" "data" {
  count = local.efs ? 1 : 0

  file_system_id = aws_efs_file_system.data[0].id

  posix_user {
    uid = local.app_uid
    gid = local.app_uid
  }

  root_directory {
    path = "/control-plane-data"

    creation_info {
      owner_uid   = local.app_uid
      owner_gid   = local.app_uid
      permissions = "0700"
    }
  }

  tags = merge(local.tags, { Name = "${var.name}-data" })
}
