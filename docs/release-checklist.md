# Manual release checks

No completed run has a verified date on record.

Run `npm run check:docs` after `npm ci` to check local links, examples, configuration tables and script names. CI also exercises the server, the [plugin](plugins.md#checking-a-release), a loopback receiver and a compiled channel. Use the following checks for the signed-in clients themselves.

Use an approved test instance and account. Create a disposable brain with a short, non-sensitive document and keep its reference. Use a separate writer to change that document while each client is listening.

- [ ] Connect the [ChatGPT plugin](plugins.md#chatgpt-and-codex) using its client ID metadata document (CIMD). Approve consent and read the test brain with `read_index`.
- [ ] Connect Claude.ai using dynamic client registration (DCR) or the [plugin](plugins.md#claude-web-and-desktop). Read the same reference.
- [ ] Connect [Claude Code](plugins.md#claude-code) using DCR or the plugin. Check the guide and read the test document.
- [ ] Ask ChatGPT to watch the brain in a Work chat. Make one edit and confirm a real [webhook notification](events.md#chatgpt-mcp-events-over-webhooks) identifies the new revision without the document contents.
- [ ] Start the [Claude Code channel](events.md#set-it-up) and call `watch_brain`. Make another edit and confirm one channel announcement carries the right reference and revision without the document contents.
- [ ] Stop both watches, close only the disposable brain and revoke temporary grants. Record the date, release version, clients and any failures here. Leave out credentials, callback URLs and private references.
