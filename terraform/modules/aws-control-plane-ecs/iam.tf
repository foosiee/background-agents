# Three roles. The execution role is ECS's: it pulls images, writes logs and
# reads the secrets a task starts with. The task roles are what the containers
# themselves act as -- the control plane's reaches S3 (and EFS), and is the
# identity tbot and the Teleport app service prove with the AWS IAM join
# method, which needs no permission at all: sts:GetCallerIdentity is allowed
# to every principal.

locals {
  ecs_tasks_assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account_id }
      }
    }]
  })

  # `aws ecs execute-command` opens its channels as the task role.
  execute_command_statements = var.enable_execute_command ? [{
    Sid    = "ExecuteCommand"
    Effect = "Allow"
    Action = [
      "ssmmessages:CreateControlChannel",
      "ssmmessages:CreateDataChannel",
      "ssmmessages:OpenControlChannel",
      "ssmmessages:OpenDataChannel",
    ]
    Resource = "*"
  }] : []
}

# ---------------------------------------------------------------------------
# Task execution role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "execution" {
  name               = "${var.name}-execution"
  assume_role_policy = local.ecs_tasks_assume_role_policy
  tags               = local.tags
}

# ECR pull and CloudWatch Logs writes.
resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

locals {
  has_secretsmanager_secrets = length(local.secret_names) + length(local.operator_secretsmanager_arns) > 0

  execution_statements = concat(
    local.has_secretsmanager_secrets ? [{
      Sid      = "ReadSecrets"
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = local.secretsmanager_arns
    }] : [],
    length(local.ssm_parameter_arns) > 0 ? [{
      Sid      = "ReadParameters"
      Effect   = "Allow"
      Action   = ["ssm:GetParameters"]
      Resource = local.ssm_parameter_arns
    }] : [],
  )
}

# No kms:Decrypt: the secrets use the AWS-managed key, whose key policy admits
# account principals through Secrets Manager and SSM. A customer-managed key
# needs a grant here and on the key.
resource "aws_iam_role_policy" "execution" {
  count = length(local.execution_statements) > 0 ? 1 : 0

  name = "${var.name}-execution"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = local.execution_statements
  })
}

# ---------------------------------------------------------------------------
# Control-plane task role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "control_plane_task" {
  name               = "${var.name}-control-plane-task"
  assume_role_policy = local.ecs_tasks_assume_role_policy
  tags               = local.tags
}

resource "aws_iam_role_policy" "control_plane_task" {
  name = "${var.name}-control-plane-task"
  role = aws_iam_role.control_plane_task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          Sid    = "WriteMediaAndReplica"
          Effect = "Allow"
          Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
          Resource = [
            "${aws_s3_bucket.media.arn}/*",
            "${aws_s3_bucket.backups.arn}/control-plane/*",
          ]
        },
        {
          Sid      = "ListBuckets"
          Effect   = "Allow"
          Action   = ["s3:ListBucket", "s3:GetBucketLocation", "s3:ListBucketMultipartUploads"]
          Resource = [aws_s3_bucket.media.arn, aws_s3_bucket.backups.arn]
        },
      ],
      local.efs ? [{
        Sid      = "MountData"
        Effect   = "Allow"
        Action   = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Resource = aws_efs_file_system.data[0].arn
        Condition = {
          StringEquals = { "elasticfilesystem:AccessPointArn" = aws_efs_access_point.data[0].arn }
        }
      }] : [],
      local.execute_command_statements,
    )
  })
}

# ---------------------------------------------------------------------------
# Web task role
# ---------------------------------------------------------------------------
# Holds nothing but ECS Exec. With Teleport App Access it is also the identity
# the app service joins the cluster as.

resource "aws_iam_role" "web_task" {
  count = local.web_enabled ? 1 : 0

  name               = "${var.name}-web-task"
  assume_role_policy = local.ecs_tasks_assume_role_policy
  tags               = local.tags
}

resource "aws_iam_role_policy" "web_task" {
  count = local.web_enabled && var.enable_execute_command ? 1 : 0

  name = "${var.name}-web-task"
  role = aws_iam_role.web_task[0].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = local.execute_command_statements
  })
}
