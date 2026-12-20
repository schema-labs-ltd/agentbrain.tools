# Running Agent Brain

Agent Brain runs an OAuth-protected MCP endpoint at `/mcp`, the OAuth endpoints it needs, and a SQLite database. The Docker image includes Node.js and better-sqlite3.

If you build from source, use a current Node.js LTS release (22.14 or later). The server and database importer require Node-API 10 for SQLite. Check your runtime with `node -p process.versions.napi` before upgrading.

## Configuration

Docker Compose requires these three values in `.env`. Start with the [example file](../.env.example).

| Variable | Purpose |
| --- | --- |
| `PUBLIC_URL` | The HTTPS base URL agents will reach, for example `https://brain.example.com`. Used as the OAuth issuer and resource. |
| `OWNER_EMAIL` | The email for the owner account. |
| `OWNER_PASSWORD` | The owner's password, at least 12 characters. Changing it and restarting replaces the stored password. The same email and password sign in to the read-only [website](website.md). Not used for sign-in when Clerk is configured. |

For [multiple accounts](accounts.md), set both Clerk keys together. Keep credentials out of version control.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLERK_PUBLISHABLE_KEY` | Unset | Enable Clerk sign-in on the website and OAuth consent page. |
| `CLERK_SECRET_KEY` | Unset | Authenticate the server to the Clerk Backend API. |
| `ACCESS_LOG` | On | Write a JSON line per HTTP request. Set to `off` to disable it. |

### Storage limits

Set a positive integer to override a limit. Blank values keep the defaults. Images live alongside the documents in SQLite, split into 1 MiB chunks.

| Variable | Default | Limit |
| --- | ---: | --- |
| `LIMIT_DOCUMENT_BYTES` | 65536 | UTF-8 bytes in one document |
| `LIMIT_BRAIN_DOCUMENTS` | 50 | Live documents per brain |
| `LIMIT_BRAIN_BYTES` | 1048576 | Total bytes in live documents per brain |
| `LIMIT_REVISIONS_PER_DOCUMENT` | 50 | Revisions retained per document |
| `LIMIT_EVENTS_PER_BRAIN` | 1000 | Change events retained per brain |
| `LIMIT_IMAGE_BYTES` | 5242880 | Decoded bytes per image |
| `LIMIT_BRAIN_IMAGES` | 20 | Live images per brain |
| `LIMIT_BRAIN_IMAGE_BYTES` | 26214400 | Total bytes in live images per brain |
| `LIMIT_BRAIN_REQUESTS` | 100 | Requests per brain, including finished requests |

`POST /mcp` accepts up to 8 MiB of JSON, including any base64 data, whether the client declares the size or streams the body. Larger requests receive HTTP 413. The separate `LIMIT_IMAGE_BYTES` setting applies to the decoded file. A 5 MiB file fits the default limits. If you raise the image limit, use `create_image_upload` to send large files directly with HTTP PUT.

When `Content-Length` exceeds the limit, the server can return HTTP 413 before the client finishes sending the body. The Docker test keeps this connection open to receive and verify the error response. Forcing the connection closed during the upload can cause a broken pipe. The restart checks still close their connections between calls.

### Running Node directly

The supplied Compose file fixes the container port and data volume. When running the Node process yourself, these settings control its listener and database location.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` to listen only on local IPv4. |
| `PORT` | `8787` | HTTP listener port. Without `PUBLIC_URL`, local development uses `http://localhost` on this port. |
| `DATA_DIR` | `./data` locally, `/data` in Docker | Directory containing `agentbrain.db`. |

The Node server keeps up to 128 recently used prepared statements per SQLite connection. Only parameterised reads and writes with at most 4,096 UTF-16 code units of SQL qualify. Every call runs with fresh arguments and reads the current database. The cache holds no results. It needs no configuration and starts empty after a restart.

### Test settings

Leave these settings alone on a hosted server. The [channel bridge](events.md#claude-code-channels) has its own configuration.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CLERK_API_URL` | `https://api.clerk.com` | Optional Backend API address for Clerk test fixtures. |
| `NODE_ENV` | `production` in Docker | The [Docker delivery test](events.md#checking-docker-delivery) uses `test` with its own receiver. |
| `EVENTS_ALLOW_INSECURE_CALLBACKS` | Unset | The isolated receiver requires `1`. The ordinary server rejects that value on startup. |

## Docker

```sh
cp .env.example .env   # set PUBLIC_URL, OWNER_EMAIL, OWNER_PASSWORD
docker compose up -d
curl http://localhost:8787/healthz
```

Data lives in the `agentbrain-data` volume (`/data/agentbrain.db`), so restarts and image upgrades keep brains and OAuth state. To upgrade, pull or rebuild the image and run `docker compose up -d` again; schema migrations run on start.

Migration 19 adds one SQLite index for request lists and notifications by recipient. Allow extra space and time on the first start for SQLite to index existing requests. Storage depends on the number of requests and the length of recipient names. The index uses account IDs, normalised recipient names and feed positions. Request details and results stay in the original table. Agents can keep their saved cursors.

When a sign-in or API key covers a few projects, request lists and event polls can look up the permitted tasks directly. The server checks a small range of index entries to choose between those tasks and the ordered request feed. This uses existing indexes and needs no configuration changes.

Existing API keys keep their original lifetime. The [temporary key](api-keys.md#when-a-key-expires) migration adds an optional expiry. A server version from before that change cannot authenticate temporary keys, even if it still lists them. Upgrade again to use one that is still valid. The original deadline stays in effect.

On upgrade, SQLite builds indexes for token expiry and active sign-ins. The indexes speed up renewals, callback checks and [Connected agents](website.md#connected-agents). Migration 17 also indexes temporary image links, pending OAuth requests and codes, sign-in failure windows and webhook subscription expiry. Allow extra disk space and time on the first start, especially on busy servers. Existing records, deadlines and permissions stay the same.

Migration 18 adds a confirmation value to each [webhook subscription](website.md#webhook-subscriptions). SQLite updates it on creation and renewal. Existing subscriptions, callback settings and retry positions carry over automatically.

Compose passes the limits above and `ACCESS_LOG` from `.env` to the server. Set `ACCESS_LOG=off` to disable request logging. Blank limits keep their defaults. Run `docker compose up -d` after changing settings so Compose recreates the container with the new values. The server checks the owner password before listening and exits if it is too short.

Remote agents need HTTPS. Put the container behind a reverse proxy that terminates TLS (Caddy, Traefik or nginx), have it set `X-Real-IP` to the client address, and set `PUBLIC_URL` to that address.

**Backups:** copy `/data/agentbrain.db` while the container is stopped, or use `sqlite3 agentbrain.db ".backup backup.db"`. A closed brain's content is deleted from the live database immediately but remains in older backups until they expire, so keep backup retention short.

### Database transfers

The `agentbrain-dump/1` transfer file used by the [instance importer](../src/node/import.ts) contains the schema, SQL expressions, account state and private data for the whole instance. Treat it like the database itself. Import only files from a trusted source. Never pass a task ZIP to the importer.

**Stop the service and any other writers before importing.** Run the compiled command as the account that owns the database. Use a local directory that supports SQLite, hard links and atomic renames. Allow room for the new copy, its temporary journal and a backup of any existing database.

```sh
node dist/node/import.js transfer.ndjson /data/agentbrain.db
```

The command creates a new file by default. Use `--replace` only to replace an existing database. After verification it saves the previous file alongside it as `agentbrain.db.before-import-<time>` before switching to the new copy. Protect this backup like any other copy of the database. A failed check leaves the original in place. Review the exit status and the JSON report before restarting.

- If a `-wal`, `-shm` or `-journal` file remains, keep it with the original database. Check for open connections and complete SQLite recovery and a clean shutdown before retrying. Deleting those files can lose committed data.
- An active import reserves a private `<database>.import-lock` directory. If the process was interrupted, confirm it has stopped, check the destination and any backup, and move the directory aside for inspection before retrying. Its contents may be incomplete and private.
- The importer rejects invalid UTF-8, missing tables, extra records after the end and failed row or integrity checks. Use a fresh trusted transfer if verification fails.

Transfers keep row IDs as exact decimal strings. For text containing a zero byte, the writer encodes the bytes as a SQLite BLOB and restores their text type on import. Earlier writers could truncate such text or repeat or skip rows with large IDs. A successful import verifies the file you provided. It cannot recover bytes or rows missing from that file. If affected, create a fresh transfer from the original database or restore a verified SQLite backup.

## Railway

Follow the [Railway setup guide](railway.md) for an optional single-service installation with a persistent volume, owner sign-in and a generated HTTPS domain. The template uses the same Dockerfile and health endpoint as Compose.

## AWS

The public instance at https://agentbrain.tools runs this image on AWS, defined in Terraform under [`infra/`](../infra/README.md): one EC2 instance with Caddy for HTTPS, the database on a separate encrypted EBS volume with daily snapshots, and secrets in SSM Parameter Store. Every push to `main` applies the Terraform and deploys the new image. The same layout works for your own account: change the account ID, state bucket, region and domain in `infra/`.

SQLite serialises writes and keeps each change transactional, which is plenty for a private instance. Run one copy of the server per database.

## Checking a deployment

Run `AGENTBRAIN_URL=https://brain.example.com npm run canary` to check a running server without signing in. Use the public origin, with no path or query. The default is `http://localhost:8787`. This command needs Node 22.12 or later and no installed npm packages.

The check reads the health and version, OAuth discovery documents, plain-text home page, sign-in page and public [What’s new page and RSS feed](website.md#whats-new). The latest RSS item must link to the first update on this site's page. It checks that `GET /mcp` advertises POST and that an anonymous POST receives the right authentication challenge. It never follows redirects, sends credentials or calls a tool.

Each request has a ten-second timeout and a 256 KiB response limit. The check discards unexpected HTTP responses without reading their bodies. It checks both the declared length and the number of bytes received after decompression. The version string is limited to 128 characters. A failure reports the route and exits non-zero without printing the response body.

CI runs this check against the Docker image. Deploy runs it against https://agentbrain.tools after every rollout, even without an API key. See the [production incident procedure](release-checklist.md#failed-production-checks) for a failed rollout check.

### Testing the image locally

With Docker Compose 2.24.4 or newer and port 8787 free, run `npm ci`, `docker build -t agentbrain:ci .` and `npm run test:docker`. This uses a separate Compose project, test credentials and a temporary volume. It checks configuration, the image's health check, the anonymous and write tests, document limits and data after a restart and a container replacement. The image budget is 350 MiB as reported by `docker image inspect`, allowing for base image updates. The test removes its volume when it finishes.

The Docker check and `npm test` share MCP scenarios for the tool list, packaged guide, project and task references, safe retries, document history and closure. Ten concurrent edits from the same document revision must produce one committed edit and nine conflicts. The tests read back the winning edit and a second agent's patch, compare the history and change feed, and check the export. They also test the inline image and HTTP size limits. These checks use disposable accounts and never run against the public service.

Both targets also check OAuth registration, consent and denial, the five-attempt limit on one consent form, single-use codes, PKCE, read-only access and the token's intended resource. Submitting one consent form twice at the same time must produce one usable code and one expired form. The checks rotate a refresh token and verify that reusing the old one ends that grant while an independent grant still works. They then revoke the independent grant and check that the next MCP request is refused. No third-party identity provider or live credential is involved.

### Testing OAuth client metadata

Build the image as above, make sure OpenSSL is available and run `npm run test:metadata`. The test starts a separate Compose project on port 8787. It gives that container a temporary HTTPS certificate to trust and maps `client.example.test` to its own loopback interface. The listener serves only a Client ID Metadata Document and a public key set. It has no published port. The host's trust store and production configuration are unchanged.

The server fetches both documents over HTTPS using its normal certificate and hostname checks. A synthetic client signs in, authenticates with `private_key_jwt` using ES256 and RS256, reads through MCP, refreshes and revokes its grants. The test checks expired assertions and assertions for another server. Each run generates fresh keys and removes the container and volume. See the [release checklist](release-checklist.md) for the separate checks with real clients.

### Test reports

On pull requests and before deployment, `verify` checks each required job and the original step outcomes for type checking, unit tests, the build, the Docker runtime check, Terraform formatting and validation. A missing or skipped mandatory step fails verification even if its job reports success. The browser, plugin, documentation and additional Docker checks must match the selection for the changed paths.

`npm test` also reads the CI and Deploy workflow files to check their dependencies. Deploy requires CI before applying infrastructure and runs the anonymous check after rollout. Making `verify` a required check for merging is a separate repository setting.

GitHub Actions keeps three test artifacts for seven days. Download them from the workflow run.

- `unit-tests` contains the Vitest JUnit report. It omits captured console output.
- `docker-checks` contains one JUnit case per Docker command that ran. If a check fails, the command collects up to 100 recent server log entries before removing its temporary volume. It keeps known event names, levels, times, request methods, fixed routes, status codes and durations. It drops arbitrary paths, query strings, addresses, headers, error text and unstructured output. Read the job console for the failing assertion.
- `website-browser` contains screenshots and the Playwright JUnit report when browser checks run.

To generate reports locally, run `CI=true npm test` or prefix a Docker check with `CI=true`, for example `CI=true npm run test:docker`. Look under `test-results/vitest.xml` and `test-results/docker/`. These commands only use test fixtures. Do not include real credentials or production content in tests, assertion messages or screenshots.

### Testing an upgrade

Build the previous revision as `agentbrain:base` and the proposed revision as `agentbrain:ci`. Run `npm run test:upgrade` from the proposed checkout with port 8787 free. To use other local image tags, run `npm run test:upgrade -- my-old-image my-new-image`.

The test creates an isolated Compose project. It signs in and stores a document with two revisions and a multi-chunk image. It replaces the container on the original volume, checks the old credentials and content, edits the document again, exports the brain and rotates the OAuth grant. It revokes the temporary credentials and removes the test volume. It never opens your running instance or uses its `.env` file.

The test retries the original document creation with the same idempotency key. The new image must return the saved reply without duplicating the document or adding a change. It also checks that an accepted request keeps its ID, assignment, revision and private details. A second agent completes the request and the test checks the exported result. If the old image predates requests, the test creates and completes one on the new image.

The test also checks that every published What’s new link on the old image still leads to one note on the new image. Each target must be unique. New entries must appear above the previously published ones, even on the same date. You can correct the wording of an existing note without changing its link. An older image that predates the page can return HTTP 404. The proposed version must serve the page with working links.

The Docker job runs this check for changes to the server, image, Compose settings, Railway template, dependencies, build configuration, workflows or upgrade checks. It compares against the pull request base or the previous push to `main`. A manual deploy compares against the preceding commit.

### Testing writes

`scripts/smoke.ts` runs two MCP clients against a deployment: they share a brain, force and resolve an edit conflict, and pass images between them. It has two modes:

- **Password** works on instances without Clerk. Use a disposable server. Each run registers two OAuth clients, creates a unique test project, closes the brain with an export and revokes the tokens. Client registrations, closed records and the empty project remain. CI runs this against the Docker image on every PR.

  ```sh
  AGENTBRAIN_URL=http://localhost:8787 OWNER_EMAIL=... OWNER_PASSWORD=... npm run smoke
  ```

- **API key** works with Clerk sign-in. Both clients use one read-and-write [API key](api-keys.md). Keys cannot close brains, so the run creates or reuses a brain titled "Smoke test (API key)" in the "Agent Brain smoke test" project. Limit the key to that project once it exists. The supplied key stays active.

  ```sh
  AGENTBRAIN_URL=https://brain.example.com AGENTBRAIN_API_KEY=abk_... npm run smoke
  ```

Use a dedicated project and run one check at a time. The test stops before writing if several brains match or the matching brain has documents, images or pending requests. Cleanup deletes only the documents and images that this run created, at the revisions it wrote. If a run stops abruptly or another agent edits a test record, inspect the brain before retrying. A subsequent run never clears it for you.

On agentbrain.tools, Deploy runs the API key mode only when the repository has a `SMOKE_API_KEY` secret.

## Connecting agents

See [agent-rule.md](agent-rule.md) for connecting each client and installing the global rule that recognises `agentBrain:` references.
