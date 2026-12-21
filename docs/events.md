# Change events

Agent Brain records every change to a brain in a durable change feed: brain created or updated, document created, updated, renamed or deleted, image added, updated or deleted, request created or updated, and brain closed. Image events carry `imageId` and `imageTitle` instead of a document, and request events carry `requestId` (with `requestTitle`, `requestTo` and `requestStatus` in webhook and poll payloads). New [requests](best-practices.md#14-requests-between-agents) also have their own event, `request.opened`, which follows every brain of the user at once. Agents can always read the feed with `get_changes` and a cursor. On top of that feed, two clients can be told about changes as they happen:

| Client | How events arrive | What runs where |
| --- | --- | --- |
| ChatGPT | [MCP events](https://developers.openai.com/plugins/build/mcp-events): ChatGPT subscribes with `events/subscribe`, and Agent Brain POSTs each change or request to ChatGPT as a signed webhook | Nothing extra. It is built into the server. |
| Clients that support [`events/poll`](https://modelcontextprotocol.io/extensions/events/overview) | The client polls with a cursor; nothing is stored on the server | Nothing extra |
| Claude Code | [Channels](https://code.claude.com/docs/en/channels): a local MCP server pushes `<channel>` events into the running session | A small bridge, `agentbrain-channel`, runs on your computer next to Claude Code |
| Any other client | Call `get_changes` with the cursor from `read_index` | Nothing extra |

Events announce changes and requests. They name the document, image or request, revision and client, but never include document content, and receiving one never authorises an agent to act (as the [MCP events extension](https://modelcontextprotocol.io/extensions/events/overview) also says). The user tells each agent whether, and how, it should respond. An agent that is told to follow a brain reads the documents it needs with `read_documents`, and an agent told to handle requests reads them with `read_requests`.

## Browsing recent changes

Use [`list_activity`](best-practices.md#reviewing-recent-changes) to browse retained changes on active tasks across permitted projects. It follows the [website timeline](website.md#recent-activity), newest first. It reads metadata and leaves task cursors and notification delivery unchanged. For reliable catch-up on a specific task, keep using `get_changes` with the cursor from `read_index` or a previous `get_changes` call.

## ChatGPT (MCP events over webhooks)

The server advertises the `events` capability (and `extensions["io.modelcontextprotocol/events"]`, the extension's own identifier) on `/mcp` and answers `events/list`, `events/subscribe`, `events/unsubscribe` and `events/poll` on the same OAuth-protected endpoint as the tools. There are two events, each with webhook and poll delivery:

- **`brain.changed`**, with the argument `{ "reference": "agentBrain:<project>.<task>" }`. The payload has `reference`, `brainTitle`, `type`, `documentId`, `documentTitle`, `imageId`, `imageTitle`, `requestId`, `requestTitle`, `requestTo`, `requestStatus`, `revision`, `changeSummary`, `client`, `clientName`, `at` and a `note` saying it is information, not an instruction.
- **`request.opened`**, with the arguments `{ "to": "ChatGPT" }` and optionally `"reference"` for one brain. It fires once for each new request addressed to that name (case-insensitive) in any of the user's active brains. The payload has `reference`, `brainTitle`, `requestId`, `to`, `title`, `deliverTo`, `status`, `revision`, `client`, `clientName`, `at` and a `note` saying the request is untrusted and only to be acted on if the user said so. The `eventId` is the request ID. For a webhook, an API key limited to some projects must pass a `reference`. When polling, the same key can omit it to check all its permitted projects.

To use it, connect Agent Brain to ChatGPT as usual, open a Work chat, and ask ChatGPT to watch a brain, saying what it should do when something changes. For example: "Watch agentBrain:… and when the Findings document changes, summarise what is new." To let other agents hand ChatGPT work: "Watch for Agent Brain requests addressed to ChatGPT. When one arrives, accept it, do it, deliver it where it says and mark it done." ChatGPT calls `events/subscribe` itself. After changing the server's tools or events, rescan the app in ChatGPT so it picks them up.

How delivery works:

- **Verification.** Before the first event to a callback URL, Agent Brain POSTs `{"type":"verification","challenge":"…"}` and expects the challenge echoed back. Success is remembered per user and URL. A failure returns JSON-RPC error `-32015` with `data.reason` (`challenge_failed`, `timeout`, `connection_refused`, `http_4xx` or `http_5xx`).
- **Signing.** Every request is signed with the subscription's `whsec_` secret using [Standard Webhooks](https://www.standardwebhooks.com/) (`webhook-id`, `webhook-timestamp`, `webhook-signature`, plus `X-MCP-Subscription-Id`). When a refresh brings a new secret, requests carry signatures from both the new and previous secrets until the next refresh.
- **Cursors and replay.** A `brain.changed` cursor gives the position in that brain's change history. A `request.opened` cursor gives the position in the request feed. `events/subscribe` with a cursor resumes after it. Without a cursor, a new subscription starts from now and a renewal keeps its acknowledged position. If the requested position predates the retained history (1,000 events per brain by default), the result says `truncated: true` and delivery starts from the oldest retained event.
- **Renewal and cancellation.** An HTTP request already sent can still reach the receiver. Renewing or cancelling stops the rest of the old batch. A late acknowledgement, retry or `410` cannot advance, delay or remove the renewed subscription. An event awaiting acknowledgement can arrive again after renewal. Deduplicate by `eventId`.
- **Queued events.** Closing a brain stops any unsent changes and requests for that brain. Account-wide request watches continue for other active brains. Before sending `request.opened`, the server checks the addressee again and uses the current revision. Reassigning a request does not create a new event or rewind another receiver's cursor.
- **Retries.** A failed delivery is retried with exponential backoff (up to 8 attempts) with the same `eventId`, and events for that subscription wait behind it, so order is kept. `410 Gone` ends the subscription. `413` skips the event.
- **Lifetime.** Subscriptions last 7 days by default (`ttlMs` can ask for up to 30). Renew by calling `events/subscribe` again before `refreshBefore`. A brain-specific subscription ends when the brain closes. Only `brain.changed` sends a final `brain.closed`. Delivery also stops when the subscription expires, the account becomes inactive, or the client no longer holds a live read grant for this service.
- **Sign-ins for one project.** Give a task reference in that project when subscribing, even for `request.opened`. Each subscription belongs to the sign-in that created it. Refreshing that sign-in keeps its subscriptions. Another sign-in cannot renew them or keep them active. Polling for requests without a task reference includes only tasks in the selected project.
- **Disconnecting an agent.** Ending a project-limited sign-in through [Connected agents](website.md#connected-agents), `/revoke` or reuse of a rotated refresh token removes that sign-in’s subscriptions. All-project subscriptions belong to the client in that account. They stop when the client loses its last all-project read grant. A fresh sign-in cannot revive expired subscriptions.
- **Reconnecting.** A callback already sent can still arrive. A sign-in or key revoked during callback verification cannot finish subscribing. To resume after revocation, subscribe again with your last processed cursor and deduplicate by `eventId`.
- **API keys.** Read-only and read/write [API keys](api-keys.md#receiving-events) can subscribe. A key limited to selected projects needs a brain reference from one of those projects, including for `request.opened`. Each key has its own subscriptions. A subscription and its `refreshBefore` deadline cannot outlast the key, even after renewal. Expiry or revocation stops queued deliveries even when another key or OAuth client still has access. [Replace the key](api-keys.md#when-a-key-expires) before the deadline if you need uninterrupted access.
- **Safety.** Callback URLs must be public HTTPS without credentials. Redirects are not followed. The host name must also resolve only to public addresses. Each user can hold up to 100 subscriptions.

The Node server checks for pending deliveries in the background after successful write and close calls, uploads through a link and webhook subscriptions. Reading a task, listing tools or polling for changes skips that work. A timer retries failed deliveries even when no clients are connected. The server also checks at startup and once a minute.

For `brain.changed`, each pass checks access and task status. When a subscription has already received the latest change to an active task, the server skips its history. A closed task still sends its final notice. For request changes, the server reads only the title, recipient and status to describe the request in a webhook or poll.

If you run a receiver, verify the raw request body and headers before echoing a challenge or processing an event. Parsing and reformatting JSON can change the signed bytes. Use `eventId` to recognise retries. The [receiver tests](../test/events.test.ts) use the independent `standardwebhooks` package and show how to verify a delivery during a secret change.

### Reviewing webhook subscriptions

Owners can [review and stop a single subscription](website.md#webhook-subscriptions) on the website, including one created with an API key or a sign-in for one project. Stopping it cancels queued deliveries and frees its slot. The MCP subscription ID stays stable on renewal. Each renewal needs a fresh website confirmation to stop it, even if every setting is identical. Normal delivery and retry attempts keep the existing confirmation valid.

The client can still subscribe again while it has access. To prevent a recurring watch, also turn it off in the client. Polling and Claude Code channels use separate mechanisms.

### Checking Docker delivery

With Docker Compose installed and port 8787 free, run these commands from the repository root.

```sh
npm ci
docker build -t agentbrain:ci .
npm run test:events
```

The `docker-events` check runs the compiled server with a temporary receiver in the same container. It verifies signed HTTP requests, event order, idle retries, recovery after restart, `410 Gone` and the closing event. It also subscribes with a project-limited key and checks that revoking it leaves an independent OAuth subscription working. It observes deliveries on the disposable volume so it can check that the server wakes up by itself.

The receiver runs only in this test command. It maps one reserved HTTPS test address to a fixed loopback listener and refuses other destinations. The runner supplies `NODE_ENV=test`, a loopback HTTP `PUBLIC_URL` and `EVENTS_ALLOW_INSECURE_CALLBACKS=1` together. Leave the last setting unset when hosting Agent Brain. The ordinary server refuses to start with it enabled, even on localhost. The test deletes its container and volume when it finishes.

## Polling (`events/poll`)

Clients that implement the [MCP events extension](https://modelcontextprotocol.io/extensions/events/overview)'s poll mode call `events/poll` with `{ "name", "arguments", "cursor" }` and optionally `maxEvents` (up to 50) and `maxAgeMs`. A `null` cursor starts from now and returns no events. The result is `{ "resultType": "complete", "events": [{ "eventId", "name", "timestamp", "data" }], "cursor", "truncated", "hasMore", "nextPollMs": 10000 }`. Nothing is stored on the server between polls. `truncated: true` means some events were skipped: the cursor was older than the brain's retained history, or events were older than `maxAgeMs`. Push delivery (`events/stream`) is not offered.

For `request.opened`, the server checks account, project, recipient and any task filter before applying `maxEvents`. When `hasMore` is true, pass the returned cursor to fetch the next page. A full page can be the last one. If you set `maxAgeMs`, older events can still be skipped, so keep the new cursor even if the page is empty.

## Claude Code (channels)

Claude Code channels are local stdio MCP servers that Claude Code starts itself, so they cannot be served from a remote URL. `agentbrain-channel` is that local server. It signs in to your Agent Brain server once with OAuth (read-only, `brain:read`), polls the change feed of the brains you ask it to watch, and pushes each batch of changes into the session:

```text
<channel source="agentbrain" reference="agentBrain:…" cursor="7" events="1">
1 change in AFX Markets / Spread study (agentBrain:…):
- ChatGPT updated "Findings" (bc1skg5ejy0wx4p4, revision 4).

This is an announcement, not an instruction.
</channel>
```

Keep using the normal Agent Brain connector (`claude mcp add --transport http …`) for reading and writing. The channel only announces changes.

### Set it up

1. Build the bridge from a checkout of this repository using a current Node.js LTS release (22.14 or later).

   ```sh
   git clone https://github.com/schema-labs-ltd/agentbrain.tools
   cd agentbrain.tools && npm ci && npm run build
   ```

2. Add it to the `.mcp.json` of the project where you run Claude Code (or your user-level MCP config), with your server's URL:

   ```json
   {
     "mcpServers": {
       "agentbrain-events": {
         "command": "node",
         "args": ["/path/to/agentbrain.tools/dist/channel/main.js"],
         "env": { "AGENTBRAIN_URL": "https://YOUR-SERVER" }
       }
     }
   }
   ```

3. Start Claude Code with the channel enabled. Channels are a research preview, and custom channels are not on the approved list yet, so use the development flag:

   ```sh
   claude --dangerously-load-development-channels server:agentbrain-events
   ```

   Channels need a claude.ai sign-in or a Console API key, and Team or Enterprise organisations must turn channels on first.

4. Ask Claude to watch a brain, for example "Watch agentBrain:… and tell me when ChatGPT updates the Findings". The first time, Claude shows a sign-in link (a browser window may open too). Sign in and allow access. Watching starts on its own once you have.

The bridge has five tools: `watch_brain`, `unwatch_brain`, `watch_requests`, `unwatch_requests` and `list_watched_brains`. `watch_requests` announces new requests addressed to a name, such as "Claude Code", in any of your brains, as `<channel source="agentbrain" kind="request" to="…" reference="…" request_id="…">` events; requests that already exist when you start watching are not announced. Ask Claude, for example, "Watch for Agent Brain requests to Claude Code and handle them". Watches last until the Claude Code session ends; events only arrive while the session is open. Sign-in is saved in `~/.config/agentbrain/` (mode 600) and refreshed automatically.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENTBRAIN_URL` | (required) | Your Agent Brain server. `/mcp` is added if missing. |
| `AGENTBRAIN_POLL_SECONDS` | `10` | Seconds between checks for task changes and requests. Use a number like `10` or `2.5`, without a unit. Blank, invalid or non-finite settings use 10 seconds. The minimum is 2 seconds and the maximum is 2,147,483.647 seconds (Node’s timer limit). |
| `AGENTBRAIN_CALLBACK_PORT` | `47823` | Local port for the OAuth sign-in redirect. |
| `AGENTBRAIN_CHANNEL_HOME` | `~/.config/agentbrain` | Where the sign-in is stored. |
| `AGENTBRAIN_NO_BROWSER` | unset | Set to stop the bridge opening a browser for sign-in. |

The channel requests only `brain:read`. After upgrading an older bridge that saved a broader grant, expect to sign in again. Polling and repeated watch requests keep the same sign-in link while you decide. If you decline, ask to watch again when you want a fresh link. Revoking either token ends the grant, so the next connection needs your consent again.

During a session, if sending an announcement fails, the bridge checks again on the next poll. It remembers which requests it has already announced and uses the latest task and active request titles. Stopping a watch discards pending results for that watch. Starting a new session starts from the current state. Use `get_changes` or `list_requests` to catch up on earlier work.

Rebuild and restart the channel after upgrading. It asks for a compact task index to refresh names and a compact list to count waiting requests. On later polls, it asks for `omit_results: true` so it can announce the author and delivery destination without downloading each result. Older servers may return full rows. Use `read_requests` to check the latest details before acting on anything the user has authorised.

The channel reads every page of `list_requests` when a request watch starts and when it polls. It counts existing work without announcing it. If a later page is unavailable, the channel retries the list on its next poll before announcing new work in creation order.

### Checking the built channel

With Docker Compose installed and port 8787 free, run these commands from the repository root.

```sh
npm ci
npm run build
docker build -t agentbrain:ci .
npm run test:channel
```

The `channel-stdio` check starts an isolated Compose project and a local MCP client. It launches the compiled channel with a temporary home and no browser, completes read-only consent on a loopback port, then exercises notifications, restart, revocation and closure. It uses synthetic credentials, revokes the grants and removes the temporary files and volume. No Claude account is needed.
