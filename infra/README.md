# Production infrastructure (AWS, Terraform)

https://agentbrain.tools runs in AWS account `926114524989`, region `eu-west-2`. Everything is defined in Terraform here.

| Stack | What it holds | Applied by |
| --- | --- | --- |
| `bootstrap/` | Terraform state bucket `agentbrain-tfstate-926114524989`, GitHub OIDC roles `agentbrain-github-deploy` (main) and `agentbrain-github-plan` (pull requests) | The **Bootstrap** workflow, run by hand |
| `production/` | VPC, EC2 instance, data volume and daily snapshots, Elastic IP, ECR repository, SSM parameters, CloudWatch logs, transfer bucket | The **Deploy** workflow on every push to `main`; planned on pull requests by **CI** |

## How it runs

One EC2 instance (Amazon Linux 2023, `t3.small`) runs two containers on a private Docker network:

- `app`: the image built from this repository's `Dockerfile`, with `DATA_DIR=/data` on the data volume (`/data/agentbrain/agentbrain.db`).
- `caddy`: terminates HTTPS with Let's Encrypt certificates and proxies to `app:8787`, passing the client address as `X-Real-IP`. A certificate is requested on the first HTTPS request for a listed hostname, so nothing is requested before DNS points at the instance.

The database and certificates live on a separate encrypted EBS volume (`agentbrain-data`, Terraform refuses to destroy it) with daily snapshots kept 14 days. The instance itself is disposable: changing the user data replaces it, the volume is re-attached and the last deployed image starts again. There is no SSH; use SSM Session Manager.

Secrets come from SSM Parameter Store under `/agentbrain/production/` (`OWNER_EMAIL`, `OWNER_PASSWORD`, `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`). Terraform creates them with the placeholder `unset` and never reads the real value back. Set one with:

```sh
aws ssm put-parameter --region eu-west-2 --type SecureString --overwrite \
  --name /agentbrain/production/OWNER_PASSWORD --value '...'
```

then redeploy (re-run the Deploy workflow) so the app restarts with it.

## DNS

The domain is registered with Cloudflare Registrar, which requires Cloudflare nameservers, so the zone stays there (Simon's decision, 2026-12-09). The apex `A` record points at the `public_ip` output, DNS only (not proxied). The Clerk records in the same zone are unrelated to hosting and stay as they are.

## Deploys

A push to `main` runs **Deploy**: tests, `terraform apply`, build and push the image tagged with the commit SHA, then `agentbrain-deploy <image>` on the instance through SSM, which waits for `/healthz`. To redeploy without a change, run the workflow by hand.

## Host commands

Run through SSM (`aws ssm start-session --target <instance_id>`, or `send-command` with `AWS-RunShellScript`):

- `agentbrain-deploy <image>`: switch to an image and wait until it is healthy.
- `agentbrain-import s3://agentbrain-transfer-926114524989/<key>`: replace the database with a dump (format in `src/core/dump.ts`). The previous file is kept as `agentbrain.db.before-import-<time>` and a per-table report of row counts and checksums is printed. The command fails and keeps the old database if any table differs.
- `journalctl -u agentbrain-app` / `agentbrain-caddy`, or CloudWatch Logs group `/agentbrain/production`.

## Restoring from a snapshot

Create a volume from the snapshot in the instance's availability zone, then point Terraform at it with `terraform import` after removing the old `aws_ebs_volume.data` from state (`terraform state rm`), and apply. The instance is replaced and starts on the restored data.
