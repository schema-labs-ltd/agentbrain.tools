data "aws_ssm_parameter" "al2023" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

# The database and certificates live here, not on the instance, so the
# instance can be replaced (for example after a user data change) without
# losing anything. Terraform refuses to destroy it.
resource "aws_ebs_volume" "data" {
  availability_zone = local.az
  size              = var.data_volume_size
  type              = "gp3"
  encrypted         = true
  tags              = { Name = "${local.name}-data", Snapshot = "${local.name}-data" }
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_instance" "host" {
  ami                    = data.aws_ssm_parameter.al2023.value
  instance_type          = var.instance_type
  subnet_id              = aws_subnet.public.id
  vpc_security_group_ids = [aws_security_group.web.id]
  iam_instance_profile   = aws_iam_instance_profile.host.name
  # Needed to reach AWS APIs and the internet before the Elastic IP is attached.
  associate_public_ip_address = true

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_size = 16
    volume_type = "gp3"
    encrypted   = true
  }

  user_data = templatefile("${path.module}/templates/user-data.sh.tftpl", {
    region         = var.region
    data_volume_id = replace(aws_ebs_volume.data.id, "-", "")
    param_path     = local.param_path
    public_url     = "https://${var.domain}"
    hostnames      = local.hostnames
    acme_email     = var.acme_email
    log_group      = aws_cloudwatch_log_group.app.name
    registry       = split("/", aws_ecr_repository.app.repository_url)[0]
  })
  user_data_replace_on_change = true

  tags = { Name = "${local.name}-production", AgentBrainRole = "production" }

  lifecycle {
    # A newer AMI is picked up when the instance is next replaced, not by itself.
    ignore_changes = [ami]
  }
}

resource "aws_volume_attachment" "data" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.data.id
  instance_id                    = aws_instance.host.id
  stop_instance_before_detaching = true
}

resource "aws_eip" "host" {
  domain = "vpc"
  tags   = { Name = "${local.name}-production" }
}

resource "aws_eip_association" "host" {
  allocation_id = aws_eip.host.id
  instance_id   = aws_instance.host.id
}

resource "aws_dlm_lifecycle_policy" "data" {
  description        = "Agent Brain data volume daily snapshots"
  execution_role_arn = aws_iam_role.dlm.arn
  state              = "ENABLED"
  policy_details {
    resource_types = ["VOLUME"]
    target_tags    = { Snapshot = "${local.name}-data" }
    schedule {
      name = "daily"
      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = ["03:00"]
      }
      retain_rule {
        interval      = var.snapshot_retention_days
        interval_unit = "DAYS"
      }
      copy_tags = true
    }
  }
}
