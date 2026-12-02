terraform {
  required_version = ">= 1.17.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
    teleport = {
      source  = "terraform.releases.teleport.dev/gravitational/teleport"
      version = "~> 19.0"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Application = "open-inspect"
      Environment = local.environment
    }
  }
}

# CloudFront-scoped WAF resources (`cloudfront`) must be created in us-east-1.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = {
      Application = "open-inspect"
      Environment = local.environment
    }
  }
}

# Used only with `teleport` set: the operator's tsh profile.
provider "teleport" {
  addr         = try(var.teleport.addr, null)
  profile_name = try(var.teleport.profile_name, null)
}
