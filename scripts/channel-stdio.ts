/** Exercise the compiled Claude Code channel, including its real OAuth callback. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { runDockerCheck } from "./ci-reports.js";
import { owner, project, target } from "./compose.js";
import { connect, temporarySignIn, withCleanup, type Defer, type Target } from "./test-client.js";

const notification = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.strictObject({ content: z.string(), meta: z.record(z.string(), z.string()) }),
});

async function callbackPort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  socket.close();
  await once(socket, "close");
  assert(address && typeof address !== "string");
  return address.port;
}

async function startBridge(base: string, home: string, port: number, defer: Defer) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/channel/main.js"],
    env: {
      AGENTBRAIN_URL: base, AGENTBRAIN_NO_BROWSER: "1", AGENTBRAIN_CHANNEL_HOME: home,
      AGENTBRAIN_POLL_SECONDS: "2", AGENTBRAIN_CALLBACK_PORT: String(port),
    },
  });
  const client = new Client({ name: "Channel checks", version: "1" });
  const notices: z.infer<typeof notification>["params"][] = [];
  client.setNotificationHandler(notification, async ({ params }) => { notices.push(params); });
  defer(() => client.close());
  await client.connect(transport);
  assert.deepEqual(client.getServerCapabilities()?.experimental?.["claude/channel"], {});

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult;
    const first = result.content[0];
    assert(!result.isError && first?.type === "text", `Unexpected ${name} result`);
    return first.text;
  }
  async function next() {
    const until = Date.now() + 20_000;
    while (!notices.length && Date.now() < until) await delay(50);
    const event = notices.shift();
    assert(event, "No channel notification arrived within 20 seconds.");
    return event;
  }
  return { client, call, next };
}

function signInLink(text: string, base: string, callback: string) {
  const link = text.match(/https?:\/\/\S+/)?.[0];
  assert(link, "Missing channel sign-in link.");
  const url = new URL(link);
  assert(url.origin + url.pathname === base + "/authorize");
  assert(url.searchParams.get("redirect_uri") === callback);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert(url.searchParams.has("state"));
  assert.equal(url.searchParams.get("scope"), "brain:read");
  return link;
}

async function consent(server: Target, link: string, callback: string, decision: "allow" | "deny" = "allow") {
  const form = await server.fetch(link);
  const request = /name="request_id" value="([^"]+)"/.exec(await form.text())?.[1];
  assert(request && form.ok, "Missing consent form.");
  const response = await server.fetch(server.base + "/authorize", {
    method: "POST", redirect: "manual", body: new URLSearchParams({ ...owner, request_id: request, decision }),
  });
  const location = response.headers.get("location");
  assert(location && location.startsWith(callback + "?"), "Expected a loopback redirect.");
  const params = new URL(location).searchParams;
  assert(params.get("state") === new URL(link).searchParams.get("state"));
  assert(decision === "allow" ? params.has("code") : params.get("error") === "access_denied");
  const result = await server.fetch(location);
  assert.equal(result.status, decision === "allow" ? 200 : 400);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.headers.get("connection"), "close");
}

type State = { client: { client_id: string }; tokens: { access_token: string; refresh_token: string; scope: string } };

async function revoke(server: Target, { tokens, client }: State) {
  for (const token of [tokens.access_token, tokens.refresh_token]) {
    const response = await server.fetch(server.base + "/revoke", {
      method: "POST", body: new URLSearchParams({ client_id: client.client_id, token }),
    });
    assert.equal(response.status, 200);
  }
  const check = await server.fetch(server.base + "/mcp", {
    method: "POST", headers: { authorization: "Bearer " + tokens.access_token, "content-type": "application/json" }, body: "{}",
  });
  assert.equal(check.status, 401);
}

export async function checkChannel(server: Target) {
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(server.base), "This check requires a disposable local server.");
  await withCleanup(async (defer) => {
    const home = mkdtempSync(join(tmpdir(), "agentbrain-channel-"));
    defer(async () => rmSync(home, { recursive: true }));
    const statePath = join(home, "channel-" + new URL(server.base).host.replace(":", "_") + ".json");
    function saved() {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as State;
      assert(!("verifier" in state), "The verifier is only needed during consent.");
      assert(state.tokens?.access_token && state.tokens.refresh_token);
      defer(() => revoke(server, state));
      assert.equal(statSync(statePath).mode & 0o777, 0o600);
      assert.equal(state.tokens.scope, "brain:read");
      return state;
    }
    const port = await callbackPort();
    const callback = `http://127.0.0.1:${port}/callback`;
    const grant = await temporarySignIn(server, "Channel writer", owner, defer);
    const writer = await connect(server, grant.access_token);
    defer(() => writer.client.close());
    const project = "Channel " + (process.env.GITHUB_RUN_ID ?? crypto.randomUUID());
    const brain = await writer.call("create_brain", { project, title: "Fieldwork" });
    const { reference } = brain.body;
    assert(reference);
    let closed = false;
    async function close() {
      const result = await writer.call("close_brain", { reference, export: true });
      assert.equal(result.body.export?.reference, reference);
      closed = true;
      return result.body.export;
    }
    defer(async () => { if (!closed) await close(); });

    const first = await startBridge(server.base, home, port, defer);
    const watch = () => first.call("watch_brain", { reference });
    const link = signInLink(await watch(), server.base, callback);
    // Give the real polling timer a turn before the user submits their original link.
    await delay(2500);
    assert(signInLink(await watch(), server.base, callback) === link, "The channel replaced a pending sign-in.");
    // A stale callback must leave this sign-in intact.
    const stale = await server.fetch(callback + "?error=access_denied&state=previous");
    assert.equal(stale.status, 400);
    await consent(server, link, callback);
    const state = saved();
    assert.deepEqual((await first.next()).meta, { reference, cursor: brain.body.cursor });

    const markdown = "Private field notes";
    const created = await writer.call("create_document", { reference, title: "Notes", markdown });
    const { id } = created.body.document;
    const notice = await first.next();
    assert.deepEqual(notice.meta, { reference, cursor: String(Number(brain.body.cursor) + 1), events: "1" });
    assert(notice.content.includes(id) && notice.content.includes("Notes") && !notice.content.includes(markdown));
    await first.client.close();

    const restarted = await startBridge(server.base, home, port, defer);
    const again = () => restarted.call("watch_brain", { reference });
    assert.equal(JSON.parse(await again()).watching, reference);
    await revoke(server, state);
    const renewed = signInLink(await again(), server.base, callback);
    assert(renewed !== link, "Expected a new consent request after revocation.");
    await consent(server, renewed, callback, "deny");
    const retry = signInLink(await again(), server.base, callback);
    assert(retry !== renewed, "Expected a new link after declining consent.");
    await consent(server, retry, callback);
    const fresh = saved();
    assert(fresh.tokens.access_token !== state.tokens.access_token, "Expected a new grant.");

    const edit = await writer.call("replace_document", { reference, document_id: id, base_revision: 1, markdown: markdown + " revised" });
    assert.equal(edit.body.document.revision, 2);
    const change = await restarted.next();
    assert.deepEqual(change.meta, { reference, cursor: String(Number(notice.meta.cursor) + 1), events: "1" });
    assert(change.content.includes("revision 2") && !change.content.includes(markdown));
    assert.equal((await close()).documents[0].markdown, markdown + " revised");
    assert.deepEqual((await restarted.next()).meta, { reference, closed: "true" });
    assert.deepEqual(JSON.parse(await restarted.call("list_watched_brains")).brains, []);

    // A request watch counts existing work and announces only new work, without private details.
    const inbox = (await writer.call("create_brain", { project, title: "Review" })).body.reference;
    assert(inbox);
    defer(async () => {
      const result = await writer.call("close_brain", { reference: inbox, export: true });
      assert.equal(result.body.export?.reference, inbox);
    });
    const to = "Surveyor";
    const request = { reference: inbox, to, details: "Private review instructions" };
    assert(!(await writer.call("create_request", { ...request, title: "Earlier" })).isError);
    assert.equal(JSON.parse(await restarted.call("watch_requests", { to })).alreadyWaiting, 1);
    const arrival = (await writer.call("create_request", { ...request, title: "Review dimensions" })).body.request;
    const announcement = await restarted.next();
    assert.deepEqual(announcement.meta, { kind: "request", to, reference: inbox, request_id: arrival.id, status: "open" });
    assert(announcement.content.includes(arrival.title) && !announcement.content.includes(request.details));
    assert.equal(JSON.parse(await restarted.call("unwatch_requests", { to })).stopped, true);
    await restarted.client.close();

    // Simulate the broader scope stored by older builds. The grant is still
    // valid, so reuse would be visible as a successful request instead of consent.
    writeFileSync(statePath, JSON.stringify({ ...fresh, tokens: { ...fresh.tokens, scope: "brain:read brain:write brain:close" } }));
    const upgraded = await startBridge(server.base, home, port, defer);
    const requestLink = signInLink(await upgraded.call("watch_requests", { to: "Surveyor" }), server.base, callback);
    await consent(server, requestLink, callback, "deny");
  });
  console.log("Channel sign-in, private state, notifications, restart, revocation and closure passed.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { start, compose } = project();
  await runDockerCheck("channel-stdio", compose, async () => {
    start(process.argv[2] ?? "agentbrain:ci");
    await checkChannel(target);
  });
}
