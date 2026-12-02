output "hostname" {
  description = "Public FQDN the control plane answers on."
  value       = module.control_plane.hostname
}

output "alb_dns_name" {
  description = "Point DNS at this when the module manages no records."
  value       = module.control_plane.alb_dns_name
}

output "region" {
  description = "Region to configure the AWS CLI and CI for."
  value       = module.control_plane.region
}

output "cluster_name" {
  description = "ECS cluster."
  value       = module.control_plane.cluster_name
}

output "control_plane_service_name" {
  description = "ECS service running the control plane."
  value       = module.control_plane.control_plane_service_name
}

output "web_service_name" {
  description = "ECS service running the web app; null unless `web` is set."
  value       = module.control_plane.web_service_name
}

output "log_group_name" {
  description = "Target for `aws logs tail`."
  value       = module.control_plane.log_group_name
}

output "ecr_repository_url" {
  description = "Where the control-plane image is pushed."
  value       = module.control_plane.ecr_repository_url
}

output "web_ecr_repository_url" {
  description = "Where the web image is pushed; null unless `web` is set."
  value       = module.control_plane.web_ecr_repository_url
}

output "web_build_args" {
  description = "NEXT_PUBLIC_* build arguments for the web image."
  value       = module.control_plane.web_build_args
}

output "secret_names" {
  description = "Secrets that need values before the first task starts."
  value       = module.control_plane.secret_names
}

output "teleport_iam_join" {
  description = "What the Teleport IAM join tokens must allow."
  value       = module.control_plane.teleport_iam_join
}

output "beams_identity_file" {
  description = "BEAMS_IDENTITY_FILE inside the control-plane task; null unless `beams` is set."
  value       = module.control_plane.beams_identity_file
}

output "dns_zone_name_servers" {
  description = "Name servers of the zone `dns_zone_name` creates: add them as NS records for that name at the parent domain's DNS provider."
  value       = try(aws_route53_zone.this[0].name_servers, null)
}

output "teleport_bot_name" {
  description = "The managed shared-identity bot; build the base Phase as it (the module README). Null unless `teleport` is set."
  value       = try(module.teleport[0].bot_name, null)
}

output "teleport_terminal_role" {
  description = "Role that opens the bot's published web terminals; assign it with `tctl users update <user> --set-roles=...`. Null unless `teleport` is set."
  value       = try(module.teleport[0].terminal_role_name, null)
}

output "teleport_ssh_role" {
  description = "Role that lists and SSHes into the bot's beams (`tsh beams ssh`); assign it with `tctl users update`. Null unless `teleport` is set."
  value       = try(module.teleport[0].ssh_role_name, null)
}
