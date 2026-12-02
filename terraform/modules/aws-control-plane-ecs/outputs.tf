output "hostname" {
  description = "Public FQDN the control plane answers on: `hostname`, or the CloudFront distribution's name with `cloudfront`. WORKER_URL is https://<this>."
  value       = local.public_hostname
}

output "alb_dns_name" {
  description = "DNS name of the ALB. Without route53_zone_id, point `hostname` (and `web_hostname`) at it with a CNAME or alias."
  value       = aws_lb.this.dns_name
}

output "alb_zone_id" {
  description = "Hosted zone id of the ALB, for an alias record in a zone this module does not manage."
  value       = aws_lb.this.zone_id
}

output "region" {
  description = "Region everything here lives in."
  value       = local.region
}

output "cluster_name" {
  description = "ECS cluster, for `aws ecs update-service --cluster <this>` and `aws ecs execute-command`."
  value       = aws_ecs_cluster.this.name
}

output "control_plane_service_name" {
  description = "ECS service running the control plane."
  value       = aws_ecs_service.control_plane.name
}

output "web_service_name" {
  description = "ECS service running the web app. Null unless `web` is set."
  value       = one(aws_ecs_service.web[*].name)
}

output "log_group_name" {
  description = "CloudWatch log group every container writes to: `aws logs tail <this> --follow`. Streams are prefixed control-plane/<container>/ and web/<container>/."
  value       = aws_cloudwatch_log_group.this.name
}

output "ecr_repository_url" {
  description = "Registry the control-plane image is pushed to."
  value       = aws_ecr_repository.control_plane.repository_url
}

output "web_ecr_repository_url" {
  description = "Registry the web image is pushed to. Null unless `web` is set."
  value       = one(aws_ecr_repository.web[*].repository_url)
}

output "control_plane_image" {
  description = "Image reference the control-plane task definition names."
  value       = local.image
}

output "web_build_args" {
  description = "NEXT_PUBLIC_* build arguments for the web image, which Next.js inlines at build time."
  value       = local.web_build_args
}

output "media_bucket" {
  description = "S3 bucket backing the object store."
  value       = aws_s3_bucket.media.id
}

output "backups_bucket" {
  description = "S3 bucket holding the Litestream replica of the global store (control-plane/global.db)."
  value       = aws_s3_bucket.backups.id
}

output "data_file_system_id" {
  description = "EFS file system holding DATA_DIR. Null unless data_volume = \"efs\"."
  value       = one(aws_efs_file_system.data[*].id)
}

output "secret_names" {
  description = "Secrets Manager secrets this module created, each of which needs a value before the first task can start."
  value       = sort([for secret in aws_secretsmanager_secret.env : secret.name])
}

output "control_plane_task_role_arn" {
  description = "Role the control-plane task (app, tbot, litestream) acts as."
  value       = aws_iam_role.control_plane_task.arn
}

output "web_task_role_arn" {
  description = "Role the web task acts as. Null unless `web` is set."
  value       = one(aws_iam_role.web_task[*].arn)
}

output "teleport_iam_join" {
  description = "What the Teleport IAM join tokens must allow (README.md, ../teleport-beams-bot): the account, and the STS ARN pattern of each task role. `bot` is for the Beams bot's token (roles [Bot]); `app_service` for the App Access token (roles [App])."
  value = {
    aws_account = local.account_id
    bot         = local.control_plane_join_arn
    app_service = local.web_join_arn
  }
}

output "beams_identity_file" {
  description = "BEAMS_IDENTITY_FILE inside the control-plane task. `aws ecs execute-command --container app --command \"tsh -i <this> --proxy=<proxy> beams ls\"` lists the shared identity's beams, which a person's own `tsh beams ls` does not show. Null unless `beams` is set."
  value       = local.beams_enabled ? local.identity_file : null
}
