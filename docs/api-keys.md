# API keys

Most agents connect to Agent Brain with OAuth: the first tool call opens a sign-in page in the browser. Agents that run without a browser cannot do that. A server that calls the Claude API with [Anthropic's MCP connector](https://docs.claude.com/en/docs/agents-and-tools/mcp-connector), for example, can only send a fixed `Authorization: Bearer <token>` header. For those agents, create an API key.

A key acts as the person who created it on the MCP endpoint (`/mcp`), within the limits set on the key. For agents with a browser, [OAuth sign-in](accounts.md#oauth-sessions) can also limit access to one project. Use a key to select several projects or set a fixed expiry.

## Creating a key

1. Sign in to the website (for example https://agentbrain.tools) and open **API keys** in the top bar.
2. Give the key a name that says which agent uses it, for example "Change Request intake agent". The name appears in document history and events as `API key "<name>"`, so changes made with the key can be traced.
3. Choose **Key lifetime**. **No expiry** keeps the key active until you revoke it. For temporary work, choose 1 hour, 24 hours, 7 days, 30 days or 90 days. The clock starts when you create the key. A day is 24 hours.
4. Choose its access:
   - **Read and write**: read, create and change projects, brains, documents and images.
   - **Read-only**: read only.

   No key can close a brain, because closing permanently deletes it. Close brains from an agent signed in with OAuth.
5. Optionally tick the projects the key may use. A key limited to projects sees only those projects in `list_projects`, `list_brains` and `list_activity`, and cannot create or open any other project. Leave them all unticked to allow every project, including new ones.
6. Select **Create key** and copy the key straight away. It starts with `abk_` and is shown only once. The server stores a SHA-256 hash for verification.

The list on the same page shows each active key's name, first few characters, access, projects, creation time, expiry and when it was last used (updated at most once a minute).

If creation fails, correct the highlighted error and review the form. Your valid access level, lifetime and project choices stay selected. If a project is unavailable, choose a project you can still use or select **start again** to return to a fresh form. Check the limits before submitting.

Each account can have up to 50 active keys. If two browser tabs request the last slot at the same time, only one can create a key. Revoking an unused key frees a slot immediately.

Treat a key like a password. Keep it in a secret store (for example an environment variable from your CI or cloud secret manager), never in a repository, a brain or a prompt.

## When a key expires

Check the UTC deadline above the new key or in **Your keys**. At that time the key leaves the list and frees its slot. New requests get HTTP 401 and event delivery stops. Requests and notifications already sent may still complete. Other keys, OAuth sign-ins and tasks are unaffected.

For a longer project, create a replacement before the deadline, update the agent's secret and check it can read the intended project. If it receives events, subscribe again with the new key and your last processed cursor. Revoke the old key when the switch is complete. The expiry of an existing key cannot be extended.

## Renaming a key

Under **Your keys**, check the first few characters of the key, especially when two agents have the same name. Choose **Rename**, enter up to 100 characters and choose **Save name**. **Cancel** leaves the name as it was. If the name changed while the form was open, check the current name before trying again.

The agent keeps working with the same key. Its access, expiry, temporary image links and webhook subscriptions stay the same. The webhook list and future activity use the new name. Earlier activity keeps the name recorded at the time. Choose a name you are comfortable seeing in task history and exports.

## Revoking a key

Under **Your keys**, choose **Revoke…**. Check the first few characters, access and projects, especially if two keys have the same name. **Cancel** leaves the key working.

Choose **Revoke this key** to stop it immediately and remove its event subscriptions. You can’t undo this. The next request using that key gets HTTP 401. Your other keys, browser sign-ins and tasks stay as they are. A key also stops working if its owner's account is removed or suspended.

## Image transfers

Temporary upload and download links last up to 15 minutes. Check `expiresAt` for the deadline. The links stop working when their key expires or you revoke it. Links created by other keys stay active. Older servers did not record the key that issued a download link, so those downloads keep their original 15-minute deadline after the upgrade.

A public image URL remains usable until someone replaces the URL, deletes the image or closes the task. On the owner’s request, a writer can [replace the public link](best-practices.md#12-images) with `rotate_image_url` and keep the image in the task. A new address is still public and cannot recall saved copies.

## Receiving events

To stop one webhook while leaving the key active, choose [Webhook subscriptions](website.md#webhook-subscriptions) on **API keys**. You can match the key name, destination host, event and subscription ID ending. An agent with continuing access can subscribe again.

A headless agent with a read-only or read/write key can [subscribe to changes](events.md) and poll for events. For a project-limited key, include a brain reference from an allowed project when subscribing to `brain.changed` or `request.opened`. An unrestricted key can follow requests for one recipient across all the account's projects. Polling still filters requests to the key's permitted projects.

Each subscription belongs to the key that created it. Revoking the key removes its subscriptions immediately and frees their slots. A setup that is still verifying its callback cannot finish. A request already sent may still reach the receiver. Create a new subscription after replacing a key, or if you subscribed before key-based delivery was supported. Supply your last processed cursor to replay missed events, then deduplicate by `eventId`.

## Using a key

Send the key as a bearer token to the MCP endpoint. Each request is independent: no session or `initialize` call is needed, and responses are plain JSON.

```sh
curl https://agentbrain.tools/mcp \
  -H "Authorization: Bearer $AGENTBRAIN_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "create_brain",
      "arguments": { "project": "Change Requests", "title": "CR-1042 new export format" }
    }
  }'
```

The result's text content is JSON with the new brain's `reference`. Pass it to `create_document`, `read_index` and the other tools in the same way.

With Anthropic's MCP connector, set `authorization_token` on the server entry in the request body. Replace the placeholder with your key at runtime.

```json
{
  "mcp_servers": [
    { "type": "url", "url": "https://agentbrain.tools/mcp", "name": "agentbrain", "authorization_token": "abk_..." }
  ]
}
```

For [a short inventory](best-practices.md#getting-a-short-index), pass `compact: true` to `read_index`. The key still needs read access to this project.

Read-only keys can [check links to an item](best-practices.md#checking-links-before-editing) with `find_links` or [review links across a task](best-practices.md#reviewing-links-across-a-task) with `check_links`. Every page checks the project grant.

Read-only keys can [read one section](best-practices.md#reading-one-section) with `document_outline` and `document_history`. Each call checks access to the saved revision.

Read-only keys can [refresh selected documents](best-practices.md#refreshing-copies-you-already-have) with `read_documents`. Supply `known_revisions` only for complete copies from this task. The key still needs access to the project on each read.

Use [`list_projects`](best-practices.md#finding-a-project) with `query` or `limit` for a smaller result. Both the name search and each subsequent page use the key’s current project permissions.

Every tool works with a key except `close_brain`, including `read_guide`, `list_projects`, `open_project`, `list_brains`, `list_activity`, `create_brain`, `read_index`, `read_documents`, `create_document`, `patch_document`, `patch_documents`, `replace_document`, `upload_image` and the request tools (`create_request`, `list_requests`, `read_requests`, `update_request`). A key limited to some projects only sees requests in those projects.

Read-only keys can use [`search_brains`](best-practices.md#finding-a-task-by-phrase). The server applies project limits before ranking or paging matches in every category. Looking up a task outside the key’s projects by its reference returns no hits. An explicit `project` or `reference` filter outside the key’s allowed projects gets HTTP 403.

Use [`list_activity`](best-practices.md#reviewing-recent-changes) with a read or write key to browse recent changes. Every page applies the key’s project limits before selecting the newest events. Use a permitted `project` or task `reference` to narrow the view.

`list_requests` applies the key's project limits and any filters before filling each page. To narrow the list, supply a permitted `project` name or token, or a single task `reference`. Use one of these filters at a time. Requests start with the newest matches unless you set `order` to `"oldest"`. When `hasMore` is true, pass `nextCursor` as `cursor` with the same order and filters to continue. Start without a cursor to switch direction. Every page checks the key's current access.

Set `compact` to `true` to get short rows with `hasResult` and skip result text, delivery destinations and authors. This works with a read key. Pass up to 50 selected IDs from one task as `request_ids` to `read_requests` with its `reference` to get the current details and results. To keep dates, authors and delivery destinations, use `omit_results: true` with `compact` off. This replaces `result` with `hasResult`. The compact view takes precedence if you request both. Leave both off for the usual list format.

For requests you still have in full, a read key can pass `known_revisions` to `read_requests`. Keep the copies listed in `unchanged` and apply the latest `brainTitle`. The same project limits apply to every refresh.

## Errors

- **HTTP 401** with `error: "invalid_token"` means the key is wrong, expired or revoked, or its account has been switched off.
- **HTTP 403**: the call is outside the key's limits. The body is still the JSON-RPC response, and its tool result is an error with code `forbidden`, `limit: "api_key"` and a message saying which limit applied: the key is read-only, it is limited to other projects (with `allowedProjects`), or it tried to close a brain. Nothing is changed. Ask the person who owns the key for a key with the access you need rather than retrying.

## Audit

There is no separate audit log. Every change already records who made it: changes made with a key show as `API key "<name>"` in document history, the website's activity list and change events, and each key records when it was last used.
