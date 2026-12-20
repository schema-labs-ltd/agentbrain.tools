# Working on Agent Brain

Agent Brain is an OAuth-protected MCP server that lets several AI agents share the Markdown context of one task. These are the rules for any agent changing this repository, whatever model or client it runs on. Product behaviour is described in [README.md](README.md) and [docs/](docs/).

## Layout

- `src/core/`: the server (MCP tools in `mcp.ts`, storage in `store.ts` and `schema.ts`, OAuth in `oauth.ts`, website in `web.ts` and `site.ts`, events in `events.ts`).
- `src/node/`: the Node entry point and SQLite adapter. `src/channel/`: the Claude Code channel bridge.
- `test/`: Vitest suites. Use `test/helpers.ts` to run the app in process.
- `plugins/agentbrain/`: the Claude and ChatGPT plugin (MCP config and the `agent-brain` skill).
- `infra/`: Terraform for production on AWS (see [infra/README.md](infra/README.md)).
- `scripts/`: `canary.ts` (anonymous checks), `smoke.ts` (end-to-end writes), `sync-guide.ts` and `plan-guard.ts`.

## Commands

Use a current Node.js LTS release (22.14 or later). SQLite needs Node-API 10.

```sh
npm ci
npm run typecheck   # tsc over src, test and scripts
npm run check:docs  # offline links, anchors, examples, settings and script names
npm run check:links # manual external link review from a trusted checkout, see docs/release-checklist.md
npm test            # vitest
npm run build
npm run dev         # local server on :8787; set OWNER_EMAIL and OWNER_PASSWORD (12+ characters)
npm run canary      # anonymous checks against AGENTBRAIN_URL
npm run smoke       # writes to AGENTBRAIN_URL; see docs/self-hosting.md
docker build -t agentbrain:ci .
npm run test:docker # Compose checks on 127.0.0.1:8787 with a disposable volume
npm run test:upgrade # needs agentbrain:base and agentbrain:ci images
npm run test:browser # requires OpenSSL and Playwright Chromium, see docs/website.md
npm run test:channel # after npm run build and docker build, see docs/events.md
npm run test:events # after docker build, see docs/events.md
npm run test:metadata # after docker build, requires OpenSSL, see docs/self-hosting.md
```

CI runs these checks on every PR:

- **changes:** selects additional checks using the PR base or the previous push to main.
- **test:** typecheck, test and build.
- **docs:** checks README and documentation offline for documentation, configuration and shared build changes. Keep the [manual release checks](docs/release-checklist.md) separate from CI results.
- **plugin:** for plugin, guide, MCP or shared build changes, compares the release with the base commit and validates both the marketplace and the plugin using the Claude Code CLI. See [checking a release](docs/plugins.md#checking-a-release).
- **website-browser:** for server, browser or shared build changes, checks the compiled Node server over local HTTPS in Chromium on desktop and phone layouts, including a restart with a signed-in session.
- **docker:** builds the image and checks its size, Compose configuration, `HEALTHCHECK`, `/healthz`, anonymous endpoints, smoke test, storage, restart and graceful shutdown. Server, container, build and workflow changes also run the [upgrade check](docs/self-hosting.md#testing-an-upgrade).
  - **Railway:** [template](.railway/railway.ts) changes also select the Docker upgrade check. Unit tests render the project with the SDK offline. See [the setup guide](docs/railway.md) for separate live checks.
  - **channel-stdio:** checks the built Claude Code bridge over stdio against this image for channel, server, container or shared build changes.
  - **docker-events:** checks signed webhooks, the Node retry timer and startup delivery for server, container, receiver or shared build changes.
  - **docker-metadata:** checks HTTPS OAuth client metadata and signed client assertions on the shipped server for server, container, fixture or shared build changes.
- **terraform:** `fmt` and `validate`, then plans production and refuses deletes or replacements.
- **verify:** always runs and checks every required job and selected step. Keep the path rules and tests in `scripts/checks.ts` and `test/checks.test.ts` in step with the workflow.

Actions keeps [test reports](docs/self-hosting.md#test-reports) for seven days. Use synthetic data in checks and only keep filtered diagnostics from the disposable containers.

## A merge is a production deploy

Every push to `main` runs the Deploy workflow. It runs CI, then `terraform apply`, then deploys the new image to https://agentbrain.tools. So:

- Merge only once every check on the PR has passed. Never merge while checks are running.
- If the production plan deletes or replaces a resource, CI fails. Confirm that the replacement is intended, say so in the PR, then add the `infra-replace-ok` label. Editing `infra/production/templates/user-data.sh.tftpl` replaces the instance.
- Never edit the Terraform state, the AWS account or the DNS by hand to work around a failing check.

## Keep these in step

- **Guide.** After editing `plugins/agentbrain/skills/agent-brain/SKILL.md`, run `npm run sync-guide`. A test fails if `src/core/guide.ts` differs.
- **Plugin version.** When the skill or the server's tools change, bump the version in both plugin manifests and both marketplace entries (`docs/plugins.md`). `test/plugins.test.ts` checks that they match.
- **Agent guidance.** `docs/best-practices.md`, `docs/agent-rule.md`, the skill and the server's MCP instructions say the same things. Change them together.
- **Docs.** Update the page in `docs/` that describes any behaviour, configuration or environment variable you change.
- **What’s new.** In the same PR as a change users or self-hosters will notice, prepend a plain-English note to [src/core/whats-new.ts](src/core/whats-new.ts). Use the UTC release date, a unique permanent ID and `new`, `improved` or `fixed`. Say what changed and what to do. Keep existing links working. Omit internal work, unpublished plans, credentials and customer data. See the [release checklist](docs/release-checklist.md#public-release-notes).

## Pull requests and issues

- Start each piece of work from a GitHub issue and link it from the PR (`Closes #N`).
- Title PRs and commits as `Area: what changes`, for example `Website: let browsers keep pages`.
- Add a test that fails without your change. Never skip, weaken or delete a test or check to get green.
- Never commit secrets, API keys or `.env` files.
