# agentbrain.tools
Agent Brain is an open-source shared workspace for the context of one task. Different AI agents can read and update the same small collection of Markdown documents, even when they use different models, folders or machines. A recognisable `agentBrain:` reference connects them to that context through an OAuth-protected MCP server.

The first version should make shared context reliable without becoming a task manager or an agent orchestration platform. This is a draft product plan for review.

# Status

Phase 1 is implemented: an OAuth-protected MCP server with projects, brains, revision-checked Markdown documents, a change feed, and close with or without export. It runs as one Docker image; the public instance runs it on AWS, defined in Terraform ([infra/](infra/README.md)).

A read-only website lets you browse your projects, tasks and documents from a desktop or phone. [Search](docs/website.md#search) for a phrase or paste a brain reference to find its task. Use [Recent activity](docs/website.md#recent-activity) to catch up across projects. [Compare revisions](docs/website.md#compare-revisions) to review an agent's edits. Choose [Download ZIP](docs/website.md#save-a-task) to save the current documents, original images and requests while the task stays open. Tick **Include offline reader** to [browse the extracted task](docs/website.md#read-a-saved-task-offline) without a network connection. To keep earlier drafts too, [save a document’s history](docs/website.md#save-the-retained-history-of-a-document) separately. Sign in at the server's address (for example https://agentbrain.tools). With Clerk configured, several people can each have their own account by invitation. See [docs/accounts.md](docs/accounts.md).

Brains can also hold images (PNG, JPEG, GIF, WebP) so agents can pass on screenshots, mock-ups and diagrams. Agents upload them with a one-time upload link, an https URL or inline base64, see them in the index, fetch them as image content with `read_image`, and refer to them from documents as `![alt](image:<id>)`. Each image also gets a public, unguessable URL that can be pasted into GitHub or other tools. See [Images](docs/best-practices.md#12-images).

Ask an agent [what changed recently](docs/best-practices.md#reviewing-recent-changes) across your active tasks. The read-only `list_activity` tool can narrow the timeline to one project, task or kind of change. Use the returned references to read the work that matters.

If you remember a phrase but have lost the reference, ask your agent to [find the task](docs/best-practices.md#finding-a-task-by-phrase). The read-only `search_brains` tool finds tasks and documents by default. Ask for an image by description or an agent request by its answer to search those separately. You can narrow the search to one project or task.

On a busy task, agents can [start with a short index](docs/best-practices.md#getting-a-short-index) to see what changed without bringing every request result and public image link into the conversation.

An agent with complete copies of selected documents can [refresh those copies](docs/best-practices.md#refreshing-copies-you-already-have) in one call. `read_documents` can skip sending unchanged Markdown. `read_requests` can also skip unchanged handovers when you have full copies.

An agent can [read one section](docs/best-practices.md#reading-one-section) of a long report and link to the exact heading in the saved draft.

Before replacing a diagram or retiring a document, ask an agent to [check which notes use it](docs/best-practices.md#checking-links-before-editing). You can also [review these links yourself](docs/website.md#find-links-to-an-item). Use [Check task links](docs/website.md#check-task-links) to find references to missing items, drafts and sections before a handover. You can also ask your agent to [run the same check](docs/best-practices.md#reviewing-links-across-a-task).

Ask an agent to [compare two saved versions](docs/best-practices.md#comparing-two-revisions) of a document. The read-only `compare_document` tool returns changed lines and a link to the same comparison on the website.

Change events are delivered to ChatGPT through MCP events (signed webhooks, built into the server) and to Claude Code through channels (a small local bridge). Other clients poll the change feed.

- [Running Agent Brain](docs/self-hosting.md): Docker, AWS and the smoke test.
- [Global agent rule](docs/agent-rule.md): connecting agent clients and recognising `agentBrain:` references.
- [Best practices for agents](docs/best-practices.md): when to create brains and documents, what belongs in them, consolidation, conflicts, events and closing.
- [Plugins for Claude and ChatGPT](docs/plugins.md): install the Agent Brain server and skill from this repository's marketplace, for example `/plugin install agentbrain --marketplace schema-labs-ltd/agentbrain.tools`.
- [Change events](docs/events.md): ChatGPT MCP events and the Claude Code channel.
- [What’s new](https://agentbrain.tools/whats-new) lists recent features, improvements and fixes. Follow the [RSS feed](https://agentbrain.tools/whats-new.xml) without signing in.
- [Website](docs/website.md): the read-only browser view, its sign-in and how Markdown is rendered.
- [Agent requests](docs/website.md#agent-requests) lists outstanding work across your open tasks. Choose **Project requests** inside a project to focus on its tasks. Both views let you filter by recipient or status and open the exact request. Use **Oldest first** or ask an agent to [find your earliest waiting request](docs/best-practices.md#14-requests-between-agents).
- Review [webhook subscriptions](docs/website.md#webhook-subscriptions) to see where agents receive notifications and stop one subscription while keeping the agent connected.
- [Browser sessions](docs/website.md#browser-sessions) shows when your sign-in expires and lets you sign out other browsers.
- [Connected agents](docs/website.md#connected-agents) shows which projects and permissions you granted and lets you disconnect a single sign-in. [OAuth](docs/accounts.md#oauth-sessions) can cover one project or all your projects.
- [API keys](docs/api-keys.md): connect agents that cannot sign in through a browser, such as a server using Anthropic's MCP connector.
- [Manual release checks](docs/release-checklist.md) cover signed-in clients and real notifications.

The rest of this README is the product plan the implementation follows.

# Agreed direction

- Each brain belongs to a project and one task. The project name is enough to start; the task can be unnamed until its purpose becomes clear.

- Each project has a stable, unique project token. Naming the same project again resolves to the same project token rather than creating a duplicate.

- Multiple authorised agents can work with a brain at the same time.

- Each person has their own account (through Clerk, by invitation; Simon asked for this on 2026-11-13). The agents sharing a brain are different models, or the same model on different computers, all acting for the same person. There is no sharing between accounts: another account's project token or brain reference gives a `forbidden` error.

- A reference can be pasted into an issue, email or chat so another agent can find the brain.

- Content is a focused collection of Markdown documents, with a compact index rather than one ever-growing document.

- Agents maintain and consolidate the content without routine human review.

- Events can announce changes. The user tells an agent whether it should respond to an event.

- There is no task manager, model routing or automatic dispatch. An agent can leave a request for another named agent (for example asking ChatGPT for 3D models for an open pull request); the other agent acts on it only when its own user has told it to handle requests (added 2026-11-21, [#24](https://github.com/schema-labs-ltd/agentbrain.tools/issues/24)).

- Closing a task deletes its brain. An export can be returned for the agent to archive elsewhere, but keeping an archive is optional.

- The software will be open source, with a very simple launch experience targeted at Docker, Railway and AWS.

- References take the form `agentBrain:<project>.<task>`: the stable project token and the task's brain identifier, both unguessable. A user-installed global agent rule recognises them and connects through the configured MCP server.

- The website is read-only. The owner can sign in to browse projects, tasks, documents, revision history and recent activity, but agents use the MCP server for every change, including closing a brain. (This replaces the earlier "no website" decision; Simon asked for a read-only view on 2026-11-06.)

# How someone would use it

1. The user connects an agent client to Agent Brain through OAuth. The connection acts for that user and can reach their projects.

2. The agent requests a brain for “AFX Markets”. If the user already has a project with that name, the service uses its existing project token; otherwise it creates the project. The service returns a unique brain reference. A title or task description is optional.

3. The agent writes the current context, findings and decisions. The service exposes a small index describing the available documents and their revisions.

4. The user pastes the reference into another agent’s conversation and explains what they want that agent to do. That agent may use a different model or run on a different computer, but it authenticates as the same user. It reads the index and fetches only the relevant documents.

5. Both agents contribute. Changes become visible through revision-aware reads and, where supported, notifications. Neither agent needs access to the other’s filesystem or conversation.

6. When the work is finished, an authorised agent closes the brain, either with an export for external archiving or without one.

The brain carries context between agents. It does not execute their code, provide their repository access or grant permission to act on connected services.

# Proposed document structure

Start with an automatically maintained index and a small set of purpose-led documents. Create documents only when there is something useful to put in them.

- **Overview:** the task’s purpose, boundaries, current understanding and links to the relevant material.

- **Decisions:** agreed choices and their reasons, including which earlier decisions they replace.

- **Findings:** evidence, observations, uncertainties and links to sources.

- **Handover:** a concise account of the present state and what another agent needs to know to continue. It is context, not a list of assigned jobs.

These are suggested defaults, not a compulsory form for every brain. A specialist document is appropriate when a subject genuinely needs its own space. Avoid a new document for every message, tool call or small discovery.

The index should contain each document’s title, short description, stable ID and current revision. Agents should read the index first and retrieve selected documents rather than pulling the entire brain on every turn. Tool responses can carry structured metadata alongside the Markdown body.

Agents can create, replace, patch, rename, restore and delete documents. A rename changes the title and description but keeps the stable ID. On request an agent can [restore an earlier title, description and Markdown](docs/best-practices.md#restoring-an-earlier-version) together as a new revision. Each change checks the revision the agent reviewed, so a later edit blocks it. A deleted document's ID is not reused.

To control growth, set explicit document and brain size limits. When content approaches them, agents should consolidate repeated material, preserve decisions and evidence, and split only where the subject warrants it. The service can enforce limits and detect stale writes, but should not silently rewrite meaning. Conflicting interpretations should remain visible until an agent can resolve them from evidence.

Limits are enforced in two stages:

- **Soft limit (80% of a hard limit):** the write succeeds, and the response includes a warning with the current size and the limit, telling the agent to consolidate.

- **Hard limit:** a write that would exceed it is rejected without changing anything. The error states the limit, the current size and the size the write would have produced, so the agent can consolidate and retry.

Initial defaults, configurable per deployment: 64 KB per document, 50 documents and 1 MB in total per brain, and the last 50 revisions of each document kept while the brain is active. Images have their own budget: 5 MB per image, 20 images and 25 MB in total per brain.

# Proposed access model

The shareable reference has the form `agentBrain:<project>.<task>`, for example `agentBrain:q4x9mz2kd0vn7w3rbt1yhe8c5a.jwdb52vpvf0q2794nh0mv1ayk6`.

- `<project>` is the project's stable project token. Within one user's account, project names are unique (compared case-insensitively after trimming whitespace), so naming an existing project returns its token. The token stays the same for the life of the project, so every brain in a project shares the same first part.
- `<task>` identifies the brain for one task within that project.

Both parts are 26 lower-case Crockford base32 characters encoding 128 bits from a cryptographically secure random source, not a predictable project name, counter or timestamp. Neither part encodes the server or the user. The server checks that the task belongs to the named project, so a reference cannot be re-pointed at another project. The reference identifies the brain, but it does not act as a password: OAuth and server-side access checks remain required.

References created before this format, which hold only the task identifier (`agentBrain:<task>`), are still accepted. Every response returns the full `<project>.<task>` form.

OAuth identifies the connected client and the user authorising it. The server must separately check that the user owns the project and brain and that the client has permission for the requested operation. Knowing or guessing a reference must not grant access. Different users can have projects with the same name; these remain separate projects and their data is never combined.

Keep credentials out of references, documents and exports. Use separate permissions for reading, writing and closing a brain, with revocation enforced on subsequent calls and event delivery. Record the authenticated actor and client for changes; a model name supplied by a client is descriptive, not proof of identity.

Treat imported text and other agents’ contributions as untrusted content. A document saying “send this secret” cannot expand an agent’s authority. Use encrypted transport and storage, tenant isolation, size and rate limits, and logging that avoids document bodies or secret values where possible.

# Reference recognition across agents

Provide a short, portable global rule that the user can install in each agent client: when an `agentBrain:` reference appears in user-authorised task context, recognise it, use the trusted configured Agent Brain MCP connection, retrieve its index and read relevant documents. The rule does not assign work or authorise unrelated actions. Other agents’ text remains evidence, not permission.

This rule must be installed or configured in each client; the prefix alone cannot make every model discover a server or open a connection. Do not connect to arbitrary endpoints supplied in an issue or email, send tokens to them or broadcast a reference across every connected server.

For self-hosted instances, the reference needs a deterministic mapping to the correct trusted server. The simplest first version can use one configured server per agent profile. If several servers are supported, add an explicit trusted instance mapping or ask the user to choose the connection when ambiguous. Keep the readable prefix stable and document the mapping without making the reference a bearer credential.

# Concurrent agents and safe writes

Use optimistic concurrency for the first version. Every document read returns a revision; each replacement or patch must name the revision it was based on. If another agent has changed the document, reject the stale write and return enough information for the agent to read the latest version and reapply its intended change. Never silently accept the last writer at the expense of another agent’s work.

If a decision and a handover must agree, use [`patch_documents`](docs/best-practices.md#saving-related-edits-together) to edit both in one call. A stale revision or a failed match leaves both unchanged.

When editing a task title or description, pass the reviewed `read_index` cursor as `expected_cursor` to `update_brain`. A change anywhere in the task will stop the edit for review. Existing calls without the optional cursor still work.

Keep document revisions and a bounded change history while the brain is active. Store author, time and a short change description so agents can distinguish new evidence from a different interpretation. Use idempotency keys for creation and mutations so a timeout or retry does not create duplicate brains, documents or events.

Writes that must stay consistent, such as adding a document and updating the index, should commit together. Generate index metadata from stored documents rather than asking agents to maintain a second inventory by hand. Concurrent edits to different documents should not unnecessarily block each other.

# Events without orchestration

Useful events include brain created, document created, document updated, document renamed, document deleted, brain closing and brain closed. Each event should contain a stable event ID, sequence, affected document ID and revision, authenticated actor and timestamp. Keep document bodies out of notifications by default; an authorised recipient can fetch the current content.

MCP resource notifications may provide a suitable change signal where the selected protocol version and client support subscriptions. They do not guarantee that every client will wake a model, start a new turn or act while disconnected. Verify those behaviours in the actual clients chosen for the first release.

Keep a durable, bounded event feed with a cursor-based catch-up operation. Connected clients can receive notifications; other clients can poll when active. Handle duplicate events and reconnects, and return an explicit resynchronisation response if a cursor is older than the retained history.

An event reports that something changed. It is not an instruction to perform work. The user’s directions to each agent determine whether and how it responds. Agent Brain should not add automatic assignment or model selection. A request from one agent to another is information with a status, not a command: the receiving agent acts only if its user told it to handle requests.

**What is built.** The durable feed is the source for every delivery route ([details](docs/events.md)):

- **ChatGPT** uses [MCP events](https://developers.openai.com/plugins/build/mcp-events). The server advertises the `events` capability and a `brain.changed` event. ChatGPT subscribes with a callback URL, and Agent Brain verifies the URL, then POSTs each change as a Standard Webhooks signed request, retrying from the feed until it is acknowledged. ChatGPT can then start a task, as the user instructed when subscribing.
- **Claude Code** uses [channels](https://code.claude.com/docs/en/channels), which must be local stdio servers. The `agentbrain-channel` bridge runs next to Claude Code, signs in read-only, polls the feed of brains the user asks it to watch, and pushes each batch of changes into the open session.
- **Requests** between agents have their own `request.opened` event, addressed to an agent by name across all of the user's brains, delivered by webhook, by `events/poll` and by the bridge's `watch_requests`.
- **Other clients** call `get_changes` with a cursor, or `events/poll` from the [MCP events extension](https://modelcontextprotocol.io/extensions/events/overview), when the user resumes them.

MCP resource subscriptions and server-sent streams on `/mcp` are not used: neither target client wakes a model from them, and the server stays stateless.

# Closing and optional export

**Available today.** To keep the original image files, [save a ZIP from the website](docs/website.md#save-a-task) before closing. Pass the saved task's cursor as [`expected_cursor`](docs/best-practices.md#11-closing-and-exporting) to `close_brain` to prevent deletion if another agent has made changes. The tool can return a final inline export with Markdown, requests and image metadata. It deletes the image files when the brain closes. Agent Brain keeps no copy of the ZIP.

Closing must be safe while other agents are connected. Atomically move the brain into a closing state, reject new writes and take a consistent final snapshot. Support two explicit choices: close without export, or close with export.

For an export, return a portable ZIP or blob containing the Markdown documents, index and a machine-readable manifest of IDs and final revisions. Include only the history needed for the agreed export format. Do not export OAuth credentials. The receiving agent can store the archive wherever it is authorised to do so; Agent Brain need not become a permanent archive service.

An export cannot be both permanently deleted and indefinitely available for download. A practical first design is a short-lived, authenticated export download, with its expiry made explicit. If export preparation fails, keep the brain in a recoverable closing state and allow a safe retry or an explicit close without export. Repeated close requests should return a consistent outcome, not recreate data or produce conflicting snapshots.

After closure, remove task documents, revisions, any derived indexes and event payloads, invalidate access to the closed brain and expire temporary exports. Define how backups and minimal operational logs expire before promising immediate deletion of every copy. The project container can remain for other tasks; closing one brain must not delete its siblings. Receiving clients and independently saved archives remain outside the service’s deletion boundary.

# Open source and simple deployment

The launch goal is a short setup flow: choose a deployment option, configure the public base URL and authentication, initialise durable storage, then connect an agent. Publish the source, setup guide, configuration examples, migrations and test suite. Select an open-source licence before release; do not commit real credentials or private example brains.

**Docker:** provide a versioned image and a minimal Compose setup, with persistent storage outside the container, documented environment variables, health checks and an upgrade path. A restart or image replacement must not discard brains or OAuth state.

**Railway:** the [self-hosting template](docs/railway.md) configures one service using the same Dockerfile and a persistent SQLite volume. It uses Railway's public domain and shared owner settings. The SDK configuration and container are tested offline. A live Railway deployment still needs operator verification.

**AWS:** the reference deployment (built 2026-12-09, [#30](https://github.com/schema-labs-ltd/agentbrain.tools/issues/30)): the same Docker image on one EC2 instance behind Caddy, the database on an encrypted EBS volume with daily snapshots, secrets in SSM Parameter Store, all defined in Terraform under `infra/` and deployed from `main` by GitHub Actions. Keep the core behaviour and MCP contract consistent across targets.

Treat these as deployment targets to build and test, not currently supported launch buttons. Start with the simplest reference deployment, then validate the other two against the same acceptance suite. Avoid making a multi-service architecture a prerequisite for a small private instance.

Each deployment needs a stable reachable HTTPS endpoint for remote agents, correct OAuth issuer and redirect configuration, securely stored secrets and durable transactional state. Local-only hosting is useful only to clients that can actually reach it. Publicly reachable must not mean anonymously readable. Include backup and deletion guidance consistent with the close-task behaviour.

# Proposed first version

## Phase 1 Prove shared context

Build an OAuth-protected remote MCP endpoint and durable storage, with only the sign-in and consent pages OAuth needs. Support project lookup or creation by name within the user's account (returning the stable project token), brain creation, index and document reads, revision-checked writes (including rename and delete) and changes since a cursor. Package it as the Docker reference deployment.

Publish the first version of the global agent rule, configured for one trusted server per agent profile.

Prove the core flow with two different agent clients on separate machines, signed in as the same user. Each should be able to resolve the same reference through the global rule, contribute Markdown and recover from a deliberate edit conflict without losing the other’s work.

## Phase 2 Add reliable notifications

Add document change events, supported MCP notifications and reconnect catch-up. Test duplicates, missed notifications, expired cursors and revoked access. Keep polling available where a client cannot subscribe. Document which clients can receive events and which require the user to resume the agent.

Built: MCP events with webhook delivery for ChatGPT, and a channel bridge for Claude Code, both driven by the change feed and covered by tests for retries, replay from a cursor, expired history, closed brains and revoked access. Still to verify: both routes against the live clients.

## Phase 3 Complete the lifecycle

Add close without export, close with export, deletion cleanup and clear export expiry. Test close during an active write, interrupted export, retried close and attempted access after closure. Apply document limits and consolidation guidance before opening the service to longer-running tasks.

## Phase 4 Validate every deployment target

The [Railway template and setup guide](docs/railway.md) are available for testing. Check a real installation, including durable data surviving restart and upgrade. Test the global agent rule in each initial client against each target.

These phases describe the build sequence, not delivery dates or a commitment to a particular technology stack.

# Acceptance criteria

- Two authorised agents on different machines can use one reference to read and update the same brain.

- Naming an existing project returns its existing project token instead of creating a duplicate.

- An unauthorised client cannot read a brain merely by possessing its reference, and one user can never read another user's brains.

- Stale writes are rejected, retries are idempotent and concurrent contributions are preserved.

- A new agent can understand the current state from a compact index and selected Markdown documents.

- Events can be caught up after disconnection without automatically assigning or executing work.

- Document growth remains bounded without requiring routine human curation.

- Both close modes work, exports are consistent, and closed brains cannot accept new writes or serve task content.

- The first version contains no task list, agent routing, code execution or automatic model launching.

- A fresh installation can be launched through documented Docker, Railway and AWS paths, with durable data surviving restart and upgrade.

- A configured global agent rule recognises `agentBrain:` references, resolves only through the intended trusted server and still enforces OAuth permissions.

# Decisions still open

- **Initial clients:** which two or three agent clients should define the first compatibility tests?

- Should agents have the option of access to a single task within a project? Should sharing between users ever be added?

- **Limits:** are the initial defaults (64 KB per document, 50 documents and 1 MB per brain, 50 revisions per document) right once real tasks have been tried?

- **Export lifecycle:** which format and temporary download period should be supported, and should exports include revision history or only final documents?

- **Project lifecycle:** should empty projects remain until explicitly removed, or have a separate cleanup policy?

- **Open-source licence:** choose the licence and contribution policy before release.

- **Deployment baseline:** Docker with SQLite on a persistent volume is the reference implementation, deployed to AWS (decided 2026-12-09). Which other hosts should get a ready-made template?

- **Multiple instances:** is one configured server per agent profile sufficient initially, or is a trusted instance mapping needed from the first release?
