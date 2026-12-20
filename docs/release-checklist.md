# Manual release checks

## Public release notes

For each user-facing change, update [What’s new](../src/core/whats-new.ts) in the PR that ships it. The website serves these entries with the installed version. Internal changes such as CI maintenance need no entry.

1. Add the note at the top with the UTC release date, a short permanent ID and the type `new`, `improved` or `fixed`. Recheck the date before merging. Keep earlier IDs when correcting the wording.
2. Write a short title and explain the change in plain English. Include where to find it and any action or compatibility requirement. Use only public information. Leave out private references, credentials and internal discussions.
3. Run `npm test` to check dates, unique links, filters, actions and rendering. The same entries supply the RSS feed. The [upgrade check](self-hosting.md#testing-an-upgrade) compares the published links on the two images. If another update has shipped in the meantime, put all new entries above it, including those with the same date. Correct existing notes in place so each published link still leads to exactly one entry.
4. Review the browser screenshots at phone and desktop widths. The browser suite parses the feed as XML, compares each item with the release notes and opens the first link. Check that the link to your entry also works after filtering.
5. After deployment, confirm the anonymous check passed for the expected image. It requests `/whats-new` and `/whats-new.xml` without credentials and checks the page security policy, RSS response and agreement on the latest update.

## Failed production checks

1. Read the failed Deploy step. Record the UTC time, commit, run link, route and short failure reason. Treat a failure of the optional signed-in smoke test separately from an anonymous check.
2. From a network that can reach the public site, run `AGENTBRAIN_URL=https://agentbrain.tools npm run canary` from the same revision. This [anonymous check](self-hosting.md#checking-a-deployment) needs no credentials. A network restriction or a failed runner alone leaves service health unverified. Check the deployment result and existing monitoring before declaring an outage.
3. For a confirmed production incident, search GitHub with `is:issue is:open label:p1` and check Change Request for the same incident. Update the existing issue with new observations. If none exists, open one `p1` issue, assign the responder and link it in Change Request as In progress. Keep repeated failures together until recovery.
4. Verify recovery with a successful anonymous check and the expected healthy image. Record the recovery time and evidence on the issue, then close it and confirm the board has updated.

These are manual steps. Keep raw logs, response bodies, credentials and customer data out of public reports.

## Weekly link review

From a trusted checkout of `main`, run `npm ci` and `npm run check:links`. This is a manual network check. It is separate from the offline documentation checks that gate pull requests.

The command reads the public references in README and `docs/`, groups duplicate pages and lists the files that link to each page. It sends one anonymous HTTPS request at a time, discards response bodies and skips page fragments. Each page has a ten-second budget and at most five redirects. New hosts, credentials, query strings and non-standard ports require review before any request is made to them. Inspect new destinations before updating the host list in `scripts/external-docs.ts`.

- **ok** means the page responded successfully. The check does not inspect the text or validate external anchors.
- **missing** means the site returned 404 or 410. Check for a replacement and update the listed files.
- **unavailable** means a network error, timeout, rate limit or service failure prevented a result. Check connectivity and try again later.
- **review** flags an unapproved URL, redirect problem, sign-in requirement or other unexpected status. Check the destination manually.

Any unresolved entry gives a non-zero exit code. Keep the link until you have evidence that it is obsolete.

## Signed-in clients

No signed-in client run has a verified date on record.

Run `npm run check:docs` after `npm ci` to check local links, examples, configuration tables and script names. CI also exercises the server, the [plugin](plugins.md#checking-a-release), a loopback receiver and a compiled channel. Use the following checks for the signed-in clients themselves.

Use an approved test instance and account. Create a disposable brain with a short, non-sensitive document and keep its reference. Use a separate writer to change that document while each client is listening.

- [ ] Connect the [ChatGPT plugin](plugins.md#chatgpt-and-codex) using its client ID metadata document (CIMD). Approve consent and read the test brain with `read_index`.
- [ ] Connect Claude.ai using dynamic client registration (DCR) or the [plugin](plugins.md#claude-web-and-desktop). Read the same reference.
- [ ] Connect [Claude Code](plugins.md#claude-code) using DCR or the plugin. Check the guide and read the test document.
- [ ] Ask ChatGPT to watch the brain in a Work chat. Make one edit and confirm a real [webhook notification](events.md#chatgpt-mcp-events-over-webhooks) identifies the new revision without the document contents.
- [ ] Start the [Claude Code channel](events.md#set-it-up) and call `watch_brain`. Make another edit and confirm one channel announcement carries the right reference and revision without the document contents.
- [ ] Stop both watches, close only the disposable brain and revoke temporary grants. Record the date, release version, clients and any failures here. Leave out credentials, callback URLs and private references.
