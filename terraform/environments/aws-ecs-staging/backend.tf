# Terraform state in S3 with native locking, beside the EC2 environments'
# (../aws-staging/backend.tf explains the bucket). A key of its own, so this
# environment and the EC2 staging environment never share state.
#
#   terraform init -backend-config=backend.tfvars

terraform {
  backend "s3" {
    key = "aws-ecs-staging/terraform.tfstate"

    encrypt      = true
    use_lockfile = true
  }
}
