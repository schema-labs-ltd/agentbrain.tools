variable "region" {
  type    = string
  default = "eu-west-2"
}

variable "domain" {
  description = "Public hostname; PUBLIC_URL is https://<domain>."
  type        = string
  default     = "agentbrain.tools"
}

variable "extra_hostnames" {
  description = "Other hostnames Caddy may get certificates for, such as a temporary name for checks before a DNS switch."
  type        = list(string)
  default     = []
}

variable "acme_email" {
  description = "Contact address for Let's Encrypt expiry notices. Empty sends none."
  type        = string
  default     = ""
}

variable "instance_type" {
  type    = string
  default = "t3.small"
}

variable "data_volume_size" {
  description = "Size in GiB of the EBS volume that holds the database and certificates."
  type        = number
  default     = 20
}

variable "snapshot_retention_days" {
  description = "Daily snapshots of the data volume are kept this many days."
  type        = number
  default     = 14
}

variable "vpc_cidr" {
  type    = string
  default = "10.71.0.0/16"
}
