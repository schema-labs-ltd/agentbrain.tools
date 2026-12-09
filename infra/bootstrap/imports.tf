# These resources were first created by hand on 2026-12-09 so that GitHub
# Actions could run Terraform at all. The import blocks adopt them into state
# on the first apply and do nothing afterwards.
import {
  to = aws_s3_bucket.state
  id = "agentbrain-tfstate-926114524989"
}

import {
  to = aws_iam_role.deploy
  id = "agentbrain-github-deploy"
}

import {
  to = aws_iam_role_policy_attachment.deploy_admin
  id = "agentbrain-github-deploy/arn:aws:iam::aws:policy/AdministratorAccess"
}

import {
  to = aws_s3_bucket_versioning.state
  id = "agentbrain-tfstate-926114524989"
}

import {
  to = aws_s3_bucket_server_side_encryption_configuration.state
  id = "agentbrain-tfstate-926114524989"
}

import {
  to = aws_s3_bucket_public_access_block.state
  id = "agentbrain-tfstate-926114524989"
}

import {
  to = aws_iam_role.plan
  id = "agentbrain-github-plan"
}

import {
  to = aws_iam_role_policy_attachment.plan_read_only
  id = "agentbrain-github-plan/arn:aws:iam::aws:policy/ReadOnlyAccess"
}

import {
  to = aws_iam_role_policy.plan
  id = "agentbrain-github-plan:agentbrain-plan"
}
