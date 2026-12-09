# Secrets the app reads at start. Terraform creates each parameter with a
# placeholder; the real values are set outside Terraform (see infra/README.md),
# so they never appear in code, plans or state.
locals {
  secret_parameters = ["OWNER_EMAIL", "OWNER_PASSWORD", "CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY"]
}

resource "aws_ssm_parameter" "secret" {
  for_each    = toset(local.secret_parameters)
  name        = "${local.param_path}/${each.key}"
  description = "Agent Brain ${each.key}. Set the value outside Terraform."
  type        = "SecureString"
  value       = "unset"
  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/agentbrain/production"
  retention_in_days = 30
}

# Short-lived files for moving data onto the instance, such as a database dump.
resource "aws_s3_bucket" "transfer" {
  bucket        = "agentbrain-transfer-${local.account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "transfer" {
  bucket                  = aws_s3_bucket.transfer.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "transfer" {
  bucket = aws_s3_bucket.transfer.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "transfer" {
  bucket = aws_s3_bucket.transfer.id
  rule {
    id     = "expire"
    status = "Enabled"
    filter {}
    expiration {
      days = 7
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}
