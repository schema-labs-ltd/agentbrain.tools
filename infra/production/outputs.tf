output "public_ip" {
  description = "Point the domain's A record here."
  value       = aws_eip.host.public_ip
}

output "instance_id" {
  value = aws_instance.host.id
}

output "ecr_repository_url" {
  value = aws_ecr_repository.app.repository_url
}

output "transfer_bucket" {
  value = aws_s3_bucket.transfer.bucket
}

output "parameter_path" {
  value = local.param_path
}
