# Agent Brain production on AWS: one EC2 instance runs the app container and
# Caddy (HTTPS), with the SQLite database on its own encrypted EBS volume.
# See infra/README.md for the layout, deploys and recovery.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  backend "s3" {
    bucket       = "agentbrain-tfstate-926114524989"
    key          = "production.tfstate"
    region       = "eu-west-2"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = "agentbrain", ManagedBy = "terraform", Stack = "production" }
  }
}

data "aws_caller_identity" "current" {}

locals {
  name       = "agentbrain"
  account_id = data.aws_caller_identity.current.account_id
  param_path = "/agentbrain/production"
  hostnames  = concat([var.domain], var.extra_hostnames)
}
