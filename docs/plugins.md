# Plugins for Claude and ChatGPT

This repository is also a plugin marketplace. It offers one plugin, **agentbrain**, which bundles:

- the Agent Brain MCP server at `https://agentbrain.tools/mcp` (OAuth sign-in on first use), and
- the **agent-brain** skill, which teaches the agent the tools, the everyday workflows (pick up a reference, start a brain, end a session, close) and the [best practices](best-practices.md).

With the plugin installed you don't need to add the connector or the [global agent rule](agent-rule.md) by hand, although the rule still helps in clients that load skills only when they seem relevant.

**Already connected Agent Brain by hand?** Claude Code skips a plugin's MCP server when a server with the same URL is already configured, so `/mcp` shows only your existing `agent-brain` entry and no `plugin:agentbrain:agentbrain`. That is expected: the tools come from your existing connection and the plugin adds the skill. To have the plugin own the connection instead, remove the manual one (`claude mcp remove agent-brain --scope user`), restart Claude Code, then sign in to `plugin:agentbrain:agentbrain` in `/mcp`.

## Without the plugin

The server itself serves the same guide, so any client connected to `https://agentbrain.tools/mcp` gets it, plugin or not:

- the `read_guide` tool, which the server instructions ask agents to call once before their first write;
- the `agent-brain` prompt (a slash command in Claude Code, the + menu in claude.ai);
- the `agentbrain://guide` resource.

All three return the body of `skills/agent-brain/SKILL.md`. After editing the skill, run `npm run sync-guide` to regenerate `src/core/guide.ts`; a test fails if they differ.

## Claude Code

```text
/plugin marketplace add schema-labs-ltd/agentbrain.tools
/plugin install agentbrain@agentbrain
```

Or in one step on Claude Code 2.1.275 or later: `/plugin install agentbrain --marketplace schema-labs-ltd/agentbrain.tools`. Then run `/mcp` and sign in to `plugin:agentbrain:agentbrain`; it shows "Needs authentication" until you do. The skill is available as `/agentbrain:agent-brain` and loads on its own when a message contains an `agentBrain:` reference.

## Claude (web and desktop)

Open Customize → Plugins → Add → Add marketplace, enter `schema-labs-ltd/agentbrain.tools`, and install **agentbrain**. The MCP server is not connected automatically: open the plugin, go to its Connectors tab and connect Agent Brain there (or keep using an Agent Brain connector you already added). Plugins installed this way also sync to Claude Code.

## ChatGPT and Codex

The plugin uses the portable [Agent Plugins](https://developers.openai.com/plugins/build/plugins) format (`plugin.json`, `mcp.json` and `skills/` at the plugin root), and the repository carries `.agents/plugins/marketplace.json`.

```sh
codex plugin marketplace add schema-labs-ltd/agentbrain.tools
```

Restart the ChatGPT desktop app, open the Plugins Directory, choose the **Agent Brain** marketplace and install **agentbrain**. ChatGPT signs in with OAuth on install, identifying itself with a client metadata document (CIMD), which Agent Brain supports.

## Self-hosted servers

The plugin points at `https://agentbrain.tools/mcp`. For your own server, copy `plugins/agentbrain` into your own marketplace and change the URL in both `.mcp.json` (Claude) and `mcp.json` (ChatGPT and Codex).

## Layout

```text
.claude-plugin/marketplace.json      Claude marketplace
.agents/plugins/marketplace.json     ChatGPT and Codex marketplace
plugins/agentbrain/
  .claude-plugin/plugin.json         Claude manifest
  .mcp.json                          Claude MCP config (type "http")
  plugin.json                        Agent Plugins manifest with OpenAI display settings
  mcp.json                           Agent Plugins MCP config (type "streamable-http", OAuth via CIMD)
  skills/agent-brain/SKILL.md        The skill, shared by both
  assets/icon.svg
```

## Checking a release

When you change the skill or the server's tools, increase the same semantic version in both manifests and both marketplace entries. Run `npm run sync-guide` after editing the skill. The plugin tests check all four version fields, both server URLs, the packaged icon files and guide parity.

To check committed changes locally with Node.js, Git and the Claude Code CLI, run the following from the repository root. Replace `origin/main` if the base of the change is different.

```sh
npm ci
npm test -- test/plugins.test.ts test/plugin-version.test.ts
node --experimental-strip-types scripts/plugin-version.ts "$(git merge-base origin/main HEAD)"
claude plugin validate .
claude plugin validate ./plugins/agentbrain
```

The `plugin` CI job compares the candidate against the base commit. Changes under `plugins/` or to the generated guide require a newer release, including renames and deletions. Editing only the marketplace metadata can keep the current release. CI installs a pinned Linux CLI separately in `scripts/claude-cli`, runs both local validations and needs no Claude account. Publishing to the Claude plugin directory has [additional release decisions](../README.md), including the licence.
