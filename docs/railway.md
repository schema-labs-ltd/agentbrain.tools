# Run Agent Brain on Railway

Use the [project template](../.railway/railway.ts) to run a private instance with one owner. It builds the repository's [Dockerfile](../Dockerfile), exposes port 8787 and checks `/healthz`. One replica writes to a required volume at `/data`. Railway charges for resources, including storage. Check your plan before provisioning anything.

**Use a dedicated, empty Railway project and environment.** The file describes the entire project. Applying it to an existing installation could remove resources or variables absent from the file. The project name in the file does not select the target.

## Prepare the project

1. Use a trusted checkout, Node.js 22.14 or newer, and Railway CLI 5.42.1 or newer. The template uses the TypeScript SDK pinned in the lockfile. Run `npm ci` from the repository root.
2. Review the GitHub source in the template. The default is `schema-labs-ltd/agentbrain.tools` on `main`. If hosting a fork, set your repository and branch before planning. Give the Railway GitHub integration access to that source. Check which pushes can deploy to your instance.
3. Create a dedicated project and select the environment in Railway. In its shared variables, set `OWNER_EMAIL` and `OWNER_PASSWORD`. Generate a unique password with a password manager, at least 12 characters long, and store it securely. The template refers to these variables by name. Keep values out of the checkout, command history and logs.
4. Sign in to the Railway CLI. Run the following from the repository root and select only the new project and environment.

```sh
railway link
railway status
railway config plan
```

Check that the plan targets the intended project, creates only the `agentbrain` service and `agentbrain-data` volume, and mounts the volume at `/data`. Stop on any unexpected changes or deletions. For an approved plan run `railway config apply` and review the final confirmation.

## Connect the service

1. Under **Networking** for the service, generate a Railway public domain for port **8787**. The template sets `PUBLIC_URL` to `https://${{RAILWAY_PUBLIC_DOMAIN}}`. Redeploy after generating the domain so the service receives the resolved origin. Keep this domain stable. It identifies the OAuth issuer and MCP resource.
2. Check that the volume is attached at `/data` and writable by the image's `node` user. If startup reports a permissions error, check volume ownership and mount settings before continuing. Keep one replica and the same volume across deployments. An empty directory on the container filesystem loses its database on replacement.
3. Confirm a successful deployment and a healthy `/healthz`. Use the actual HTTPS origin, without `/mcp`, for the [anonymous check](self-hosting.md#checking-a-deployment).

```sh
AGENTBRAIN_URL=https://your-domain.up.railway.app npm run canary
```

Open the origin in a browser and sign in with the owner account. Connect your agent to that origin with `/mcp` appended. The repository marketplace plugin points to the hosted service, so configure your own endpoint in the client for this installation. See [the agent rule](agent-rule.md) for how references map to one trusted server.

## Verify persistence

Before storing real work, create a disposable task with two revisions and an image. Save the reference and cursor. Restart the service and confirm the owner can still read both revisions and the image. Back up the volume before upgrading. Redeploy a reviewed revision against the same volume, re-run the anonymous check and verify that the original agent can still read and edit the task. Remove only your disposable test data after checking it. Keep backups private and set a retention period that accounts for deleted tasks.

The repository tests evaluate the template with `railway/iac` and check the service, mount, port, health check and variable references. The [Docker checks](self-hosting.md#testing-an-upgrade) exercise persistence and upgrades with the same Dockerfile. Live domain provisioning, mounted-volume permissions and a Railway restart require an actual installation. No Railway account is needed for the repository tests.
