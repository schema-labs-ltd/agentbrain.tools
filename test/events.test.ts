import { z } from "zod";
import { Webhook } from "standardwebhooks";
import { describe, expect, it, vi } from "vitest";
import { ChannelBridge } from "../src/channel/bridge.js";
import { signWebhook, type EventOptions } from "../src/core/events.js";
import { authorize, BASE, connect, OWNER, signIn, testInstance } from "./helpers.js";

const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
const HOOK = "https://hooks.example/agentbrain";

type Received = { headers: Record<string, string>; body: string; json: any };

/** An in-memory webhook receiver plus a controllable clock. */
function setup(
  respond: (r: Received) => Response | Promise<Response> | undefined = () => undefined,
  start = Date.parse("2026-11-06T12:00:00Z"),
  events: EventOptions = {},
  afterMcpRequest?: () => void,
) {
  const received: Received[] = [];
  let clock = start;
  const fetch = async (input: string, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    const r: Received = { headers: Object.fromEntries(new Headers(init?.headers).entries()), body, json: JSON.parse(body) };
    received.push(r);
    const custom = respond(r);
    if (custom) return custom;
    if (r.json.type === "verification") return Response.json({ challenge: r.json.challenge });
    return new Response(null, { status: 204 });
  };
  const instance = testInstance({}, { fetch, now: () => clock, events, afterMcpRequest });
  return { ...instance, received, hooks: () => received.filter((r) => r.json.type !== "verification"), advance: (ms: number) => (clock += ms) };
}

async function agent(t: ReturnType<typeof setup>, name = "ChatGPT") {
  const tokens = await signIn(t.fetch, name);
  const { client, call } = await connect(t.fetch, tokens.access_token);
  const rpc = (method: string, params: Record<string, unknown>) => client.request({ method, params } as never, z.any());
  return { client, call, rpc, tokens };
}

const subscribeParams = (reference: string, extra: Record<string, unknown> = {}) => ({
  name: "brain.changed",
  arguments: { reference },
  delivery: { mode: "webhook", url: HOOK, secret: SECRET },
  ...extra,
});

// Use the receiver's own timestamp tolerance. Verify the raw body before comparing the decoded event.
function verify(hit: Received, secret: string) {
  const receiver = new Webhook(secret);
  expect(receiver.verify(hit.body, hit.headers)).toEqual(hit.json);
  expect(() => receiver.verify(hit.body + " ", hit.headers)).toThrow();
  if (hit.json.type !== "verification") expect(hit.headers["webhook-id"]).toBe(hit.json.eventId);
}

describe("delivery scheduling", () => {
  function runtime(respond?: Parameters<typeof setup>[0]) {
    const passes: Promise<number | null>[] = [];
    const t = setup(respond, Date.now(), {}, () => { passes.push(t.events.deliver()); });
    const drain = async () => { await Promise.all(passes.splice(0)); };
    return { t, drain, passes };
  }

  it("does no subscription work during setup, discovery, ordinary reads or polling", async () => {
    const { t, drain, passes } = runtime();
    const a = await agent(t);
    expect(passes).toHaveLength(0);
    const { reference } = (await a.call("create_brain", { project: "Quiet" })).body;
    const { document } = (await a.call("create_document", { reference, title: "Plan", markdown: "Notes" })).body;
    await a.rpc("events/subscribe", subscribeParams(reference));
    await drain();
    expect(t.events.subscriptionCount()).toBe(1);
    const reads = vi.spyOn(t.sql, "all");
    const writes = vi.spyOn(t.sql, "run");
    try {
      await a.client.ping();
      await a.client.listTools();
      await a.client.listResources();
      await a.client.listPrompts();
      await a.rpc("events/list", {});
      await a.rpc("events/poll", { name: "brain.changed", arguments: { reference }, cursor: "0" });
      for (const [tool, args] of [
        ["read_index", { reference }],
        ["read_index", { reference, compact: true }],
        ["read_documents", { reference, document_ids: [document.id] }],
        ["document_outline", { reference, document_id: document.id, revision: 1 }],
        ["find_links", { reference, type: "document", id: document.id }],
        ["check_links", { reference }],
        ["get_changes", { reference, cursor: "0" }],
        ["list_projects", {}],
        ["list_activity", { reference }],
        ["list_requests", {}],
        ["search_brains", { query: "Notes" }],
      ] as const) {
        expect((await a.call(tool, args)).isError).toBe(false);
      }
      expect(passes).toHaveLength(0);
      const statements = [...reads.mock.calls, ...writes.mock.calls].map(([statement]) => statement);
      expect(statements.filter(statement => statement.includes("event_subscriptions"))).toEqual([]);
    } finally {
      reads.mockRestore();
      writes.mockRestore();
      await a.client.close();
    }
  });

  it("skips history on caught-up tasks and still delivers new changes and final closure", async () => {
    const t = setup();
    const a = await agent(t);
    const quiet = (await a.call("create_brain", { project: "Marsh", title: "Quiet" })).body.reference;
    const active = (await a.call("create_brain", { project: "Marsh", title: "Active" })).body.reference;
    await a.rpc("events/subscribe", subscribeParams(quiet));
    await a.rpc("events/subscribe", subscribeParams(active));
    const reads = vi.spyOn(t.sql, "all");
    const history = () => reads.mock.calls.filter(([q]) => /\bFROM events\b/i.test(q));
    try {
      expect(await t.events.deliver()).toBeNull();
      expect(history()).toEqual([]);
      expect(t.hooks()).toEqual([]);

      await a.call("create_document", { reference: active, title: "Survey", markdown: "Notes" });
      reads.mockClear();
      await t.events.deliver();
      expect(t.hooks().map(h => h.json.data.type)).toEqual(["document.created"]);
      expect(history().some(args => args.includes(quiet.split(".")[1]))).toBe(false);
      reads.mockClear();
      await t.events.deliver();
      expect(history()).toEqual([]);

      await a.call("close_brain", { reference: quiet, export: false });
      await t.events.deliver();
      await t.events.deliver();
      expect(t.hooks().map(h => h.json.data.type)).toEqual(["document.created", "brain.closed"]);
      expect(t.events.subscriptionCount()).toBe(1);
    } finally {
      reads.mockRestore();
      await a.client.close();
    }
  });

  it("reads only request titles, recipients and status for change webhooks and polls", async () => {
    const t = setup();
    const a = await agent(t);
    const { reference } = (await a.call("create_brain", { project: "Coast" })).body;
    const { cursor } = await a.rpc("events/subscribe", subscribeParams(reference));
    const { request } = (await a.call("create_request", {
      reference, title: "Review", to: "Reader", details: "Notes".repeat(3200), deliver_to: "Notebook",
    })).body;
    await a.call("update_request", { reference, request_id: request.id, base_revision: 1, status: "done", result: "Done".repeat(1000) });
    const reads = vi.spyOn(t.sql, "all");
    try {
      await t.events.deliver();
      const poll = await a.rpc("events/poll", { name: "brain.changed", arguments: { reference }, cursor });
      expect(poll.events.map((e: { data: unknown }) => e.data)).toEqual(t.hooks().map(h => h.json.data));
      expect(t.hooks().map(h => h.json.data.type)).toEqual(["request.created", "request.updated"]);
      for (const hook of t.hooks()) {
        expect(hook.json.data).toMatchObject({ requestId: request.id, requestTitle: "Review", requestTo: "Reader", requestStatus: "done" });
        expect(hook.body).not.toMatch(/NotesNotes|DoneDone|Notebook/);
      }
      const columns = reads.mock.calls.flatMap(([q], i) => {
        if (!/\bFROM requests\b/i.test(q)) return [];
        return reads.mock.results[i]!.value.map((row: object) => Object.keys(row).sort());
      });
      expect(columns.length).toBeGreaterThan(0);
      for (const names of columns) expect(names).toEqual(["status", "title", "to_name"]);
    } finally {
      reads.mockRestore();
      await a.client.close();
    }
  });

  it("hands a failed replay to the runtime timer without relying on another client request", async () => {
    let fail = true;
    const { t, drain, passes } = runtime(hit => {
      if (hit.json.type !== "verification" && fail) {
        fail = false;
        return new Response(null, { status: 503 });
      }
    });
    const a = await agent(t);
    const { reference } = (await a.call("create_brain", { project: "Retry" })).body;
    await drain();
    const delivery = vi.spyOn(t.events, "deliver");
    try {
      await a.rpc("events/subscribe", subscribeParams(reference, { cursor: "0" }));
      expect(delivery).toHaveBeenCalledTimes(1);
      const due = await passes.shift();
      const now = t.advance(0);
      expect(due).toBeGreaterThan(now);
      expect(t.hooks()).toHaveLength(1);
      t.advance(due! - now);
      expect(await t.events.deliver()).toBeNull();
      expect(t.hooks()).toHaveLength(2);
      expect(t.hooks()[1]!.json.eventId).toBe(t.hooks()[0]!.json.eventId);
    } finally {
      delivery.mockRestore();
      await a.client.close();
    }
  });

  it("schedules replay and each change, including a linked upload and closure, independently of overlapping readers", async () => {
    const { t, drain, passes } = runtime();
    const a = await agent(t);
    const b = await agent(t, "Reader");
    await drain();
    const { reference } = (await a.call("create_brain", { project: "Notify" })).body;
    expect(passes).toHaveLength(1);
    await drain();
    await a.rpc("events/subscribe", subscribeParams(reference, { cursor: "0" }));
    expect(passes).toHaveLength(1);
    await drain();
    expect(t.hooks().map(hit => hit.json.data.type)).toEqual(["brain.created"]);
    const [, edit] = await Promise.all([
      b.call("read_index", { reference }),
      a.call("create_document", { reference, title: "Plan", markdown: "First", idempotency_key: "plan" }),
      b.call("list_brains"),
    ]);
    expect(edit.isError).toBe(false);
    expect(passes).toHaveLength(1);
    await drain();
    await a.call("create_request", { reference, to: "Reviewer", title: "Check it" });
    expect(passes).toHaveLength(1);
    await drain();
    const link = (await a.call("create_image_upload", { reference, title: "Draft" })).body;
    await drain();
    const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    expect((await t.fetch(link.uploadUrl, { method: "PUT", body: pixel })).status).toBe(201);
    expect(passes).toHaveLength(1);
    await drain();
    await a.call("close_brain", { reference, export: false });
    expect(passes).toHaveLength(1);
    await drain();
    expect(t.hooks().map(hit => hit.json.data.type)).toEqual([
      "brain.created", "document.created", "request.created", "image.created", "brain.closed",
    ]);
    await a.client.close();
    await b.client.close();
  });
});

describe("Standard Webhooks receiver", () => {
  it("accepts the challenge, change, retry and closure across two secret rotations", async () => {
    let busy = true;
    const t = setup((r) => {
      if (r.json.name === "brain.changed" && busy) {
        busy = false;
        return new Response(null, { status: 500 });
      }
    }, Date.now());
    const a = await agent(t);
    const reference = (await a.call("create_brain", { project: "P" })).body.reference;
    const subscribe = (secret: string) => a.rpc("events/subscribe", subscribeParams(reference, {
      delivery: { mode: "webhook", url: HOOK, secret },
    }));
    const sub = await subscribe(SECRET);
    expect(t.received[0]!.json).toMatchObject({ type: "verification", challenge: expect.any(String) });
    verify(t.received[0]!, SECRET);

    await a.call("create_document", { reference, title: "Café ☕", markdown: "Private notes" });
    expect(await t.events.deliver()).toBeGreaterThan(0);
    const first = t.hooks()[0]!;
    verify(first, SECRET);
    expect(first.json.data).toMatchObject({ type: "document.created", documentTitle: "Café ☕" });
    expect(first.body).not.toContain("Private notes");
    t.advance(60_000);
    await t.events.deliver();
    const retry = t.hooks()[1]!;
    verify(retry, SECRET);
    expect(retry.json.eventId).toBe(first.json.eventId);
    expect(retry.body).not.toContain("Private notes");

    const second = "whsec_" + btoa("b".repeat(32));
    const third = "whsec_" + btoa("c".repeat(32));
    expect((await subscribe(second)).id).toBe(sub.id);
    await a.call("create_document", { reference, title: "Next", markdown: "Private notes" });
    await t.events.deliver();
    const overlap = t.hooks()[2]!;
    verify(overlap, second);
    verify(overlap, SECRET);
    expect(overlap.json.data.documentTitle).toBe("Next");

    expect((await subscribe(third)).id).toBe(sub.id);
    await a.call("close_brain", { reference, export: false });
    await t.events.deliver();
    const closed = t.hooks()[3]!;
    verify(closed, third);
    verify(closed, second);
    expect(() => new Webhook(SECRET).verify(closed.body, closed.headers)).toThrow();
    expect(closed.json.data.type).toBe("brain.closed");
    expect(t.received).toHaveLength(5);
    expect(t.events.subscriptionCount()).toBe(0);
  });

  it("accepts a signed request notification without its private details", async () => {
    const t = setup(undefined, Date.now());
    const a = await agent(t);
    const reference = (await a.call("create_brain", { project: "P" })).body.reference;
    await a.rpc("events/subscribe", {
      name: "request.opened", arguments: { to: "Receiver" },
      delivery: { mode: "webhook", url: HOOK, secret: SECRET },
    });
    verify(t.received[0]!, SECRET);
    await a.call("create_request", { reference, to: "Receiver", title: "Review", details: "Private instructions" });
    await t.events.deliver();
    expect(t.received).toHaveLength(2);
    const hit = t.hooks()[0]!;
    verify(hit, SECRET);
    expect(hit.json).toMatchObject({ name: "request.opened", data: { reference, title: "Review" } });
    expect(hit.body).not.toContain("Private instructions");
  });
});

describe("MCP events (webhooks, as used by ChatGPT)", () => {
  it("advertises the events capability and lists brain.changed", async () => {
    const t = setup();
    const a = await agent(t);
    // The SDK client drops capabilities it does not know, so read the raw initialize result.
    const init = await t.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.tokens.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "c", version: "1" } } }),
    });
    expect((await init.json()).result.capabilities.events).toEqual({});
    const list = await a.rpc("events/list", {});
    expect(list.events.map((e: { name: string }) => e.name)).toEqual(["brain.changed", "request.opened"]);
    expect(list.events[0].delivery).toEqual(["webhook", "poll"]);
    expect((await (await t.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.tokens.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "c", version: "1" } } }),
    })).json()).result.capabilities.extensions).toEqual({ "io.modelcontextprotocol/events": {} });
  });

  it("verifies the callback, then delivers each change as a signed Standard Webhooks POST", async () => {
    const t = setup();
    const a = await agent(t);
    const reference = (await a.call("create_brain", { project: "AFX Markets", title: "Spread study" })).body.reference;
    const sub = await a.rpc("events/subscribe", subscribeParams(reference));
    expect(sub).toMatchObject({ id: expect.stringMatching(/^sub_/), cursor: "1", truncated: false });
    expect(Date.parse(sub.refreshBefore)).toBeGreaterThan(Date.now() - 1e12);
    expect(t.received[0]!.json.type).toBe("verification");

    await a.call("create_document", { reference, title: "Findings", markdown: "# Secret findings\n", change_summary: "Start findings" });
    await t.events.deliver();
    const [hit] = t.hooks();
    expect(hit).toBeDefined();
    expect(hit!.json).toMatchObject({
      name: "brain.changed",
      cursor: "2",
      data: { reference, brainTitle: "Spread study", type: "document.created", documentTitle: "Findings", revision: 1, changeSummary: "Start findings" },
    });
    expect(hit!.body).not.toContain("Secret findings");
    expect(hit!.headers["webhook-id"]).toBe(hit!.json.eventId);
    expect(hit!.headers["x-mcp-subscription-id"]).toBe(sub.id);
    const expected = await signWebhook(SECRET, hit!.headers["webhook-id"]!, Number(hit!.headers["webhook-timestamp"]), hit!.body);
    expect(hit!.headers["webhook-signature"]).toBe(expected);

    // Subscribing again is idempotent and does not re-verify the same URL.
    const again = await a.rpc("events/subscribe", subscribeParams(reference));
    expect(again.id).toBe(sub.id);
    expect(t.received.filter((r) => r.json.type === "verification")).toHaveLength(1);

    await a.rpc("events/unsubscribe", { name: "brain.changed", arguments: { reference }, delivery: { mode: "webhook", url: HOOK } });
    await a.call("create_document", { reference, title: "Decisions", markdown: "x" });
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(1);
  });

  it("replays from a cursor and keeps retrying the same event until it is acknowledged", async () => {
    let fail = 2;
    const t = setup((r) => (r.json.type !== "verification" && fail-- > 0 ? new Response("busy", { status: 503 }) : undefined));
    const a = await agent(t);
    const reference = (await a.call("create_brain", { project: "P" })).body.reference;
    await a.call("create_document", { reference, title: "Overview", markdown: "x" });
    const sub = await a.rpc("events/subscribe", subscribeParams(reference, { cursor: "0" }));
    expect(sub.cursor).toBe("0");
    expect(await t.events.deliver()).toBeGreaterThan(0); // a retry is scheduled
    expect(t.hooks()).toHaveLength(1);
    t.advance(60_000);
    await t.events.deliver();
    t.advance(60_000);
    await t.events.deliver();
    const ids = t.hooks().map((e) => e.json.eventId);
    expect(ids).toHaveLength(4); // brain.created twice failed, then succeeded, then document.created
    expect(new Set(ids.slice(0, 3)).size).toBe(1);
    expect(t.hooks().slice(-2).map((e) => e.json.data.type)).toEqual(["brain.created", "document.created"]);
  });

  it("announces a closed brain once and ends the subscription; 410 also ends it", async () => {
    const t = setup((r) => (r.json.data?.type === "document.created" ? new Response(null, { status: 410 }) : undefined));
    const a = await agent(t);
    const one = (await a.call("create_brain", { project: "P" })).body.reference;
    const two = (await a.call("create_brain", { project: "P" })).body.reference;
    await a.rpc("events/subscribe", subscribeParams(one));
    await a.rpc("events/subscribe", subscribeParams(two));
    expect(t.events.subscriptionCount()).toBe(2);
    await a.call("close_brain", { reference: one, export: false });
    await a.call("create_document", { reference: two, title: "Doc", markdown: "x" });
    await t.events.deliver();
    expect(t.hooks().map((e) => e.json.data.type).sort()).toEqual(["brain.closed", "document.created"]);
    expect(t.events.subscriptionCount()).toBe(0);
  });

  it("rejects bad callbacks, bad secrets and brains the user cannot see", async () => {
    const t = setup();
    const a = await agent(t);
    const reference = (await a.call("create_brain", { project: "P" })).body.reference;
    const err = async (p: Record<string, unknown>) => {
      try {
        await a.rpc("events/subscribe", p);
        return undefined;
      } catch (e) {
        return e as { code: number; data?: { reason?: string } };
      }
    };
    expect((await err(subscribeParams(reference, { delivery: { mode: "webhook", url: "https://127.0.0.1/x", secret: SECRET } })))?.code).toBe(-32602);
    expect((await err(subscribeParams(reference, { delivery: { mode: "webhook", url: "http://hooks.example/x", secret: SECRET } })))?.code).toBe(-32602);
    expect((await err(subscribeParams(reference, { delivery: { mode: "webhook", url: HOOK, secret: "whsec_c2hvcnQ=" } })))?.code).toBe(-32602);
    expect((await err(subscribeParams(reference, { delivery: { mode: "poll" } })))?.code).toBe(-32026);
    expect((await err({ ...subscribeParams(reference), name: "nope" }))?.code).toBe(-32023);
    expect((await err(subscribeParams("agentBrain:aaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbb")))?.code).toBe(-32024);
  });

  it("fails subscription when the callback does not echo the challenge", async () => {
    const t = setup((r) => (r.json.type === "verification" ? Response.json({ challenge: "wrong" }) : undefined));
    const a = await agent(t);
    const reference = (await a.call("create_brain", { project: "P" })).body.reference;
    await expect(a.rpc("events/subscribe", subscribeParams(reference))).rejects.toMatchObject({ code: -32015, data: { reason: "challenge_failed" } });
    expect(t.events.subscriptionCount()).toBe(0);
  });

  it("does not reattach a sign-in while a callback is still verifying during disconnect", async () => {
    const arrived = deferred<string>();
    const pending = deferred<Response>();
    const t = setup((r) => {
      if (r.json.type !== "verification") return;
      arrived.resolve(r.json.challenge);
      return pending.promise;
    });
    const a = await agent(t);
    const user = t.store.findUserByEmail(OWNER.email)!.id;
    const reference = (await a.call("create_brain", { project: "P" })).body.reference;
    const subscribe = a.rpc("events/subscribe", subscribeParams(reference));
    const challenge = await arrived.promise;
    expect(t.oauth.disconnect(user, t.oauth.listConnections(user).items[0]!.id)).toBe(true);
    await signIn(t.fetch, "Reconnected", "brain:read", { clientId: a.tokens.clientId, redirect: "http://127.0.0.1:9999/callback" });
    pending.resolve(Response.json({ challenge }));
    await expect(subscribe).rejects.toMatchObject({ code: -32024 });
    expect(t.events.subscriptionCount()).toBe(0);
    await a.client.close();
  });

  it("keeps subscriptions for another read grant, then retires them on the last disconnect", async () => {
    const t = setup();
    const a = await agent(t);
    const user = t.store.findUserByEmail(OWNER.email)!.id;
    const reference = (await a.call("create_brain", { project: "P" })).body.reference;
    await a.rpc("events/subscribe", subscribeParams(reference));
    const first = t.oauth.listConnections(user).items[0]!;
    const client = { clientId: a.tokens.clientId, redirect: "http://127.0.0.1:9999/callback" };
    await signIn(t.fetch, "Second", "brain:read", client);
    expect(t.oauth.disconnect(user, first.id)).toBe(true);
    expect(t.events.subscriptionCount()).toBe(1);
    t.store.createDocument({ userId: user, clientId: "other" }, reference, { title: "One", markdown: "x" });
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(1);
    const second = t.oauth.listConnections(user).items[0]!;
    await signIn(t.fetch, "No read", "brain:write", client);
    expect(t.oauth.disconnect(user, second.id)).toBe(true);
    expect(t.events.subscriptionCount()).toBe(0);
    // A later sign-in must not revive the old callback.
    await signIn(t.fetch, "Reconnected", "brain:read", client);
    t.store.createDocument({ userId: user, clientId: "other" }, reference, { title: "Two", markdown: "y" });
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(1);
    await a.client.close();
  });

  it("stops delivering when the subscribing client's tokens are revoked", async () => {
    const t = setup();
    const a = await agent(t);
    const reference = (await a.call("create_brain", { project: "P" })).body.reference;
    await a.rpc("events/subscribe", subscribeParams(reference));
    await t.fetch("https://brain.test/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: a.tokens.refresh_token, client_id: a.tokens.clientId }).toString(),
    });
    t.store.createDocument({ userId: t.store.findUserByEmail("owner@example.com")!.id, clientId: "other" }, reference, { title: "Doc", markdown: "x" });
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(0);
    expect(t.events.subscriptionCount()).toBe(0);
  });

  it.each(["revoke", "reuse", "expired"])("keeps retired callbacks out of a fresh sign-in after %s", async (reason) => {
    const t = setup();
    const a = await agent(t);
    const { reference } = (await a.call("create_brain", { project: "Retired" })).body;
    await a.rpc("events/subscribe", subscribeParams(reference, { ttlMs: 30 * 86_400_000 }));
    const { clientId, refresh_token } = a.tokens;
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const rotate = () => t.oauth.refresh(clientId, refresh_token, null, null);
    t.advance(60 * 60_000 + 1); // A live refresh grant alone can keep a callback until rotation.
    const latest = await rotate();
    expect(t.events.subscriptionCount()).toBe(1);
    if (reason === "revoke") {
      const res = await t.fetch(BASE + "/revoke", {
        method: "POST", body: new URLSearchParams({ client_id: clientId, token: latest.access_token }),
      });
      expect(res.status).toBe(200);
    } else if (reason === "reuse") {
      await expect(rotate()).rejects.toMatchObject({ error: "invalid_grant" });
    } else {
      // Simulate a grant that lapsed before this instance was restarted.
      t.sql.run("UPDATE oauth_tokens SET expires_at = 0");
    }
    expect(await t.oauth.verifyAccessToken(latest.access_token)).toBeUndefined();
    const before = t.events.subscriptionCount();
    const fresh = await signIn(t.fetch, "New", "brain:read", { clientId, redirect: "http://127.0.0.1:9999/callback" });
    t.store.createDocument({ userId, clientId: "writer" }, reference, { title: "After", markdown: "x" });
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(0);
    expect(t.events.subscriptionCount()).toBe(0);
    if (reason !== "expired") expect(before).toBe(0);
    expect(await t.oauth.verifyAccessToken(fresh.access_token)).toBeDefined();
    await a.client.close();
  });

  it("retains callbacks for a separate read grant and leaves another account alone", async () => {
    const t = setup();
    const a = await agent(t);
    const { reference } = (await a.call("create_brain", { project: "Shared app" })).body;
    await a.rpc("events/subscribe", subscribeParams(reference));
    const { clientId } = a.tokens;
    const client = { clientId, redirect: "http://127.0.0.1:9999/callback" };
    const other = t.store.upsertUser("second@example.test", "unused");
    t.sql.run(`INSERT INTO event_subscriptions
      (id, user_id, client_id, name, args, brain_id, url, secrets, delivered_seq, attempts, next_attempt_at, expires_at, created_at, updated_at)
      SELECT 'other', ?, client_id, name, args, brain_id, url, secrets, delivered_seq, attempts, next_attempt_at,
             expires_at, created_at, updated_at FROM event_subscriptions`, other);
    expect(t.sql.all("SELECT COUNT(DISTINCT review_id) AS n FROM event_subscriptions")).toEqual([{ n: 2 }]);
    const current = await signIn(t.fetch, "Another device", "brain:read", client);
    await t.oauth.revoke("other-app", current.access_token);
    await t.oauth.revoke(clientId, a.tokens.refresh_token);
    expect(t.events.subscriptionCount()).toBe(2);
    expect(await t.oauth.verifyAccessToken(current.access_token)).toBeDefined();
    await signIn(t.fetch, "Write only", "brain:write", client);
    await t.oauth.revoke(clientId, current.refresh_token);
    expect(t.sql.all("SELECT user_id FROM event_subscriptions")).toEqual([{ user_id: other }]);
    await a.client.close();
  });

  it("rolls back token revocation if subscription cleanup fails", async () => {
    const t = setup();
    const a = await agent(t);
    const { reference } = (await a.call("create_brain", { project: "Device" })).body;
    await a.rpc("events/subscribe", subscribeParams(reference));
    t.sql.run(`CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON event_subscriptions
               BEGIN SELECT RAISE(ABORT, 'storage error'); END`);
    const revoke = () => t.oauth.revoke(a.tokens.clientId, a.tokens.access_token);
    await expect(revoke()).rejects.toThrow("storage error");
    expect(await t.oauth.verifyAccessToken(a.tokens.access_token)).toBeDefined();
    expect(t.events.subscriptionCount()).toBe(1);
    t.sql.run("DROP TRIGGER fail_cleanup");
    await revoke();
    expect(await t.oauth.verifyAccessToken(a.tokens.access_token)).toBeUndefined();
    expect(t.events.subscriptionCount()).toBe(0);
    await a.client.close();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Keep one POST in flight while the client changes its subscription, without advancing the clock. */
async function pendingBatch(name: "brain.changed" | "request.opened", scoped = false) {
  const { promise: waiting, resolve: arrived } = deferred<void>();
  const { promise: pending, resolve: release } = deferred<Response>();
  let first = true;
  const t = setup((hit) => {
    if (hit.json.name === name && first) {
      first = false;
      arrived();
      return pending;
    }
  }, Date.now());
  const a = await agent(t);
  const reference = (await a.call("create_brain", { project: "P" })).body.reference;
  const params = subscribeParams(reference, name === "request.opened" ? {
    name, arguments: { to: "Receiver", ...(scoped ? { reference } : {}) },
  } : {});
  const sub = await a.rpc("events/subscribe", params);
  await t.events.deliver();
  const add = (title: string) => name === "brain.changed"
    ? a.call("create_document", { reference, title, markdown: "x" })
    : a.call("create_request", { reference, to: "Receiver", title });
  await add("First");
  const second = (await add("Second")).body;
  const run = t.events.deliver();
  await waiting;
  const finish = async (status: number) => {
    release(new Response(null, { status }));
    return run;
  };
  return { t, a, params, sub, finish, add, reference, second };
}

describe("changes while a webhook is in flight", () => {
  it("rechecks the first item too if the brain closes while awaiting account status", async () => {
    const t = setup();
    const a = await agent(t);
    const { reference } = (await a.call("create_brain", { project: "Pending" })).body;
    await a.rpc("events/subscribe", subscribeParams(reference));
    await a.call("create_document", { reference, title: "Withdrawn", markdown: "x" });
    const blocked = deferred<void>();
    const resume = deferred<void>();
    const isActive = t.accounts.isActive.bind(t.accounts);
    t.accounts.isActive = async (userId) => {
      t.accounts.isActive = isActive;
      blocked.resolve();
      await resume.promise;
      return isActive(userId);
    };
    const delivery = t.events.deliver();
    await blocked.promise;
    await a.call("close_brain", { reference, export: false });
    resume.resolve();
    expect(await delivery).toBeNull();
    expect(t.hooks().map((hit) => hit.json.data.type)).toEqual(["brain.closed"]);
    expect(t.events.subscriptionCount()).toBe(0);
    await a.client.close();
  });

  it.each([204, 503])("sends only the closing event after a late %i for a deleted brain", async (status) => {
    const { t, a, finish, reference } = await pendingBatch("brain.changed");
    await a.call("close_brain", { reference, export: false });
    expect(await finish(status)).toBeNull();
    expect(t.hooks().map((hit) => hit.json.data.type)).toEqual(["document.created", "brain.closed"]);
    const closed = t.hooks()[1]!;
    verify(closed, SECRET);
    expect(closed.json.data).toMatchObject({ reference, brainTitle: null, documentTitle: null, changeSummary: null });
    expect(t.events.subscriptionCount()).toBe(0);
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(2);
    await a.client.close();
  });

  it.each([204, 503])("ends a scoped request watch after closure despite a late %i", async (status) => {
    const { t, a, finish, reference } = await pendingBatch("request.opened", true);
    await a.call("close_brain", { reference, export: false });
    expect(await finish(status)).toBeNull();
    expect(t.hooks().map((hit) => hit.json.data.title)).toEqual(["First"]);
    expect(t.events.subscriptionCount()).toBe(0);
    await a.client.close();
  });

  it.each([204, 503])("continues a global request watch on the next active brain after a late %i", async (status) => {
    const { t, a, finish, reference } = await pendingBatch("request.opened");
    const other = (await a.call("create_brain", { project: "Other" })).body.reference;
    await a.call("create_request", { reference: other, to: "Receiver", title: "Third" });
    await a.call("close_brain", { reference, export: false });
    expect(await finish(status)).toBeNull();
    expect(t.hooks().map((hit) => hit.json.data.title)).toEqual(["First", "Third"]);
    verify(t.hooks()[1]!, SECRET);
    expect(t.hooks()[1]!.json.data.reference).toBe(other);
    expect(t.events.subscriptionCount()).toBe(1);
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(2);
    await a.client.close();
  });

  it.each(["amended", "reassigned"])("refreshes a queued request when %s", async (change) => {
    const { t, a, finish, reference, second, add } = await pendingBatch("request.opened");
    const edit = await a.call("update_request", {
      reference, request_id: second.request.id, base_revision: 1, status: "accepted",
      title: "Revised", to: change === "reassigned" ? "Someone else" : "Receiver",
    });
    expect(edit.isError).toBe(false);
    await add("Third");
    expect(await finish(204)).toBeNull();
    expect(t.hooks().map((hit) => hit.json.data.title)).toEqual(
      change === "reassigned" ? ["First", "Third"] : ["First", "Revised", "Third"],
    );
    if (change === "amended") {
      expect(t.hooks()[1]!.json.data).toMatchObject({ requestId: second.request.id, revision: 2, status: "accepted" });
    }
    await a.client.close();
  });

  it.each(["request.opened", "brain.changed"] as const)("refreshes a queued %s after renaming a brain", async (name) => {
    const { t, a, finish, reference } = await pendingBatch(name);
    expect((await a.call("update_brain", { reference, title: "Current title" })).isError).toBe(false);
    expect(await finish(204)).toBeNull();
    expect(t.hooks().map((hit) => hit.json.data.brainTitle)).toEqual(
      name === "request.opened" ? [null, "Current title"] : [null, "Current title", "Current title"],
    );
    await a.client.close();
  });

  it("keeps the next request moving when a reassigned request fails", async () => {
    const { t, a, finish, reference } = await pendingBatch("request.opened");
    const request_id = t.hooks()[0]!.json.data.requestId;
    const edit = await a.call("update_request", { reference, request_id, base_revision: 1, to: "Other" });
    expect(edit.isError).toBe(false);
    expect(await finish(503)).toBeNull();
    expect(t.hooks().map((hit) => hit.json.data.title)).toEqual(["First", "Second"]);
    expect(t.sql.all("SELECT attempts, next_attempt_at FROM event_subscriptions")).toEqual([
      { attempts: 0, next_attempt_at: 0 },
    ]);
    await a.client.close();
  });

  it("keeps a 410 terminal even when the brain closed during delivery", async () => {
    const { t, a, finish, reference } = await pendingBatch("request.opened");
    await a.call("close_brain", { reference, export: false });
    expect(await finish(410)).toBeNull();
    expect(t.hooks()).toHaveLength(1);
    expect(t.events.subscriptionCount()).toBe(0);
    await a.client.close();
  });
});

describe.each(["brain.changed", "request.opened"] as const)("%s delivery in flight", (name) => {
  it.each([204, 410, 503])("honours a replay and secret rotation despite a late %i", async (status) => {
    const { t, a, params, sub, finish } = await pendingBatch(name);
    const secret = "whsec_" + btoa("abcdefghijklmnopqrstuvwxyz098765");
    const renewal = await a.rpc("events/subscribe", {
      ...params, cursor: sub.cursor, delivery: { mode: "webhook", url: HOOK, secret },
    });
    expect(renewal.id).toBe(sub.id);
    expect(await finish(status)).toBeNull();
    expect(t.events.subscriptionCount()).toBe(1);
    const hits = t.hooks();
    expect(hits.map((h) => h.json.data.documentTitle ?? h.json.data.title)).toEqual(["First", "First", "Second"]);
    expect(hits[1]!.json.eventId).toBe(hits[0]!.json.eventId);
    for (const hit of hits.slice(1)) {
      verify(hit, secret);
      verify(hit, SECRET);
    }
    expect(t.sql.all("SELECT attempts, next_attempt_at, delivered_seq FROM event_subscriptions")).toEqual([
      { attempts: 0, next_attempt_at: 0, delivered_seq: Number(sub.cursor) + 2 },
    ]);
    await a.client.close();
  });

  it("does not send the queued event after cancellation", async () => {
    const { t, a, params, finish } = await pendingBatch(name);
    await a.rpc("events/unsubscribe", params);
    expect(await finish(204)).toBeNull();
    expect(t.hooks()).toHaveLength(1);
    expect(t.events.subscriptionCount()).toBe(0);
    await a.client.close();
  });

  it("stops a queued delivery even if the app signs back in after a disconnect", async () => {
    const { t, a, finish } = await pendingBatch(name);
    const user = t.store.findUserByEmail(OWNER.email)!.id;
    const signInId = t.oauth.listConnections(user).items[0]!.id;
    expect(t.oauth.disconnect(user, signInId)).toBe(true);
    await signIn(t.fetch, "Reconnected", "brain:read", { clientId: a.tokens.clientId, redirect: "http://127.0.0.1:9999/callback" });
    expect(await finish(204)).toBeNull();
    expect(t.events.subscriptionCount()).toBe(0);
    expect(t.hooks()).toHaveLength(1);
    await a.client.close();
  });

  it("does not delete a replacement subscription when the old receiver returns 410", async () => {
    const { t, a, params, sub, finish, add } = await pendingBatch(name);
    await a.rpc("events/unsubscribe", params);
    const replacement = await a.rpc("events/subscribe", params);
    expect(replacement.id).toBe(sub.id);
    expect(replacement.cursor).toBe(String(Number(sub.cursor) + 2));
    await finish(410);
    await add("Third");
    await t.events.deliver();
    expect(t.hooks().map((h) => h.json.data.documentTitle ?? h.json.data.title)).toEqual(["First", "Third"]);
    expect(t.events.subscriptionCount()).toBe(1);
    await a.client.close();
  });
});

it("keeps acknowledgements that arrive while validating a renewal without a cursor", async () => {
  const { promise: waiting, resolve: arrived } = deferred<void>();
  const { promise: pending, resolve: release } = deferred<void>();
  let initial = true;
  const t = setup(undefined, Date.now(), {
    async checkCallbackUrl() {
      if (!initial) {
        arrived();
        await pending;
      }
      initial = false;
    },
  });
  const a = await agent(t);
  const reference = (await a.call("create_brain", { project: "P" })).body.reference;
  const params = subscribeParams(reference);
  const sub = await a.rpc("events/subscribe", params);
  await t.events.deliver();
  const renewal = a.rpc("events/subscribe", params);
  await waiting;
  await a.call("create_document", { reference, title: "Note", markdown: "x" });
  await t.events.deliver();
  expect(t.hooks()).toHaveLength(1);
  release();
  expect((await renewal).cursor).toBe(String(Number(sub.cursor) + 1));
  await t.events.deliver();
  expect(t.hooks()).toHaveLength(1);
  await a.client.close();
});

it.each(["edit", "close", "fill quota"])("checks current state when verification ends after a concurrent %s", async (operation) => {
  const challenge = deferred<void>();
  const resume = deferred<void>();
  let first = true;
  const t = setup((hit) => {
    if (first && hit.json.type === "verification") {
      first = false;
      challenge.resolve();
      return resume.promise.then(() => Response.json({ challenge: hit.json.challenge }));
    }
  }, Date.now(), { maxSubscriptionsPerUser: 1 });
  const a = await agent(t);
  const reference = (await a.call("create_brain", { project: "P" })).body.reference;
  const creating = a.rpc("events/subscribe", subscribeParams(reference));
  await challenge.promise;
  if (operation === "edit") {
    await a.call("create_document", { reference, title: "New", markdown: "x" });
    resume.resolve();
    expect((await creating).cursor).toBe("1");
    await t.events.deliver();
    expect(t.hooks().map((h) => h.json.data.documentTitle)).toEqual(["New"]);
  } else if (operation === "close") {
    await a.call("close_brain", { reference, export: false });
    resume.resolve();
    await expect(creating).rejects.toThrow(/closed/);
    expect(t.events.subscriptionCount()).toBe(0);
  } else {
    const other = (await a.call("create_brain", { project: "P" })).body.reference;
    await a.rpc("events/subscribe", subscribeParams(other));
    resume.resolve();
    await expect(creating).rejects.toThrow(/Too many event subscriptions/);
    expect(t.events.subscriptionCount()).toBe(1);
  }
  await a.client.close();
});

it("skips a cancelled subscription waiting behind another receiver in the same pass", async () => {
  const { promise: waiting, resolve: arrived } = deferred<void>();
  const { promise: pending, resolve: release } = deferred<Response>();
  const t = setup((hit) => {
    if (hit.json.name === "brain.changed") {
      arrived();
      return pending;
    }
  });
  const a = await agent(t);
  const subscriptions = new Map<string, { params: ReturnType<typeof subscribeParams>; reference: string }>();
  for (const title of ["A", "B"]) {
    const { reference } = (await a.call("create_brain", { project: "P", title })).body;
    const params = subscribeParams(reference);
    const { id } = await a.rpc("events/subscribe", params);
    subscriptions.set(id, { params, reference });
  }
  await t.events.deliver();
  for (const { reference } of subscriptions.values()) {
    await a.call("create_document", { reference, title: "Note", markdown: "x" });
  }
  const run = t.events.deliver();
  await waiting;
  const first = t.hooks()[0]!.headers["x-mcp-subscription-id"];
  const other = [...subscriptions.keys()].find((id) => id !== first);
  await a.rpc("events/unsubscribe", subscriptions.get(other!)!.params);
  release(new Response(null, { status: 204 }));
  await run;
  expect(t.hooks()).toHaveLength(1);
  expect(t.events.subscriptionCount()).toBe(1);
  await a.client.close();
});

it("keeps ordered delivery after a 413 and an exhausted retry", async () => {
  const t = setup((hit) => {
    const title = hit.json.data?.documentTitle;
    if (title === "Too large") return new Response(null, { status: 413 });
    if (title === "Unavailable") return new Response(null, { status: 503 });
  }, Date.now(), { maxAttempts: 2 });
  const a = await agent(t);
  const reference = (await a.call("create_brain", { project: "P" })).body.reference;
  await a.rpc("events/subscribe", subscribeParams(reference));
  await t.events.deliver();
  for (const title of ["Too large", "Unavailable", "Success"]) {
    await a.call("create_document", { reference, title, markdown: "x" });
  }
  expect(await t.events.deliver()).toBeGreaterThan(0);
  t.advance(60_000);
  expect(await t.events.deliver()).toBeNull();
  expect(t.hooks().map((h) => h.json.data.documentTitle)).toEqual(["Too large", "Unavailable", "Unavailable", "Success"]);
  await a.client.close();
});

describe("project-limited OAuth notifications", () => {
  async function limited(t: ReturnType<typeof setup>, clientId: string, project: string) {
    const { res, verifier, redirect } = await authorize(t.fetch, clientId, { scope: "brain:read", decision: "choose-project" });
    const choice_id = /name="choice_id" value="([^"]+)"/.exec(await res.text())![1]!;
    const finish = await t.fetch(BASE + "/authorize/project", {
      method: "POST", body: new URLSearchParams({ choice_id, project, decision: "approve-project" }), redirect: "manual",
    });
    const code = new URL(finish.headers.get("location")!).searchParams.get("code")!;
    const tokens = await t.oauth.exchangeCode(clientId, code, verifier, redirect, null);
    const { client } = await connect(t.fetch, tokens.access_token);
    const rpc = (method: string, params: Record<string, unknown>) => client.request({ method, params } as never, z.any());
    return { rpc, client, tokens };
  }

  it("polls and delivers only the selected project, and keeps callbacks separate for the same app", async () => {
    const t = setup(undefined, Date.now());
    const all = await agent(t);
    const a = (await all.call("create_brain", { project: "First" })).body;
    const b = (await all.call("create_brain", { project: "Second" })).body;
    const bot = await limited(t, all.tokens.clientId, a.project.token);
    const params = subscribeParams(a.reference);
    const requests = { name: "request.opened", arguments: { to: "Reader" } };
    const { cursor } = await bot.rpc("events/poll", requests);
    await expect(bot.rpc("events/poll", { name: "brain.changed", arguments: { reference: b.reference } })).rejects.toThrow(/limited/);
    await expect(bot.rpc("events/subscribe", subscribeParams(b.reference))).rejects.toThrow(/limited/);
    await expect(bot.rpc("events/subscribe", { ...params, ...requests })).rejects.toThrow(/limited/);
    expect(t.received).toHaveLength(0);
    const global = await all.rpc("events/subscribe", params);
    const local = await bot.rpc("events/subscribe", params);
    expect(local.id).not.toBe(global.id);
    expect((await bot.rpc("events/subscribe", params)).id).toBe(local.id);
    const requestParams = { ...params, ...requests, arguments: { to: "Reader", reference: a.reference } };
    await bot.rpc("events/subscribe", requestParams);
    expect(t.events.subscriptionCount()).toBe(3);
    const watches = t.events.listWebhooks(t.store.findUserByEmail(OWNER.email)!.id).items;
    expect(watches.filter(w => w.source === "Sign-in for one project")).toHaveLength(2);
    expect(watches.find(w => w.tag === local.id.slice(-8))).toMatchObject({
      task: { reference: a.reference, project: "First" }, source: "Sign-in for one project", name: "ChatGPT",
    });
    expect(watches.find(w => w.tag === global.id.slice(-8))?.source).toBe("Sign-in for all projects");
    expect(watches.find(w => w.recipient === "reader")?.task?.reference).toBe(a.reference);
    await t.oauth.revoke(all.tokens.clientId, all.tokens.access_token);
    expect(t.events.subscriptionCount()).toBe(2);
    const actor = { userId: t.store.findUserByEmail(OWNER.email)!.id, clientId: "fixture" };
    for (const { reference } of [a, b]) {
      t.store.createRequest(actor, reference, { title: "Read", to: "Reader" });
    }
    const polled = await bot.rpc("events/poll", { ...requests, cursor });
    expect(polled.events).toMatchObject([{ data: { reference: a.reference } }]);
    await t.events.deliver();
    expect(t.hooks().map(h => h.json.name).sort()).toEqual(["brain.changed", "request.opened"]);
    for (const hook of t.hooks()) {
      verify(hook, SECRET);
      expect(hook.json.data.reference).toBe(a.reference);
    }
    const other = await limited(t, all.tokens.clientId, a.project.token);
    await other.rpc("events/unsubscribe", params);
    expect(t.events.subscriptionCount()).toBe(2);
    const pair = await t.oauth.refresh(all.tokens.clientId, bot.tokens.refresh_token, null, null);
    await t.oauth.revoke(all.tokens.clientId, pair.access_token);
    expect(t.events.subscriptionCount()).toBe(0);
    for (const agent of [all, bot, other]) await agent.client.close();
  });

  it("checks the original grant after the callback challenge even when another sign-in is live", async () => {
    const arrived = deferred<string>();
    const pending = deferred<Response>();
    const t = setup(r => {
      if (r.json.type !== "verification") return;
      arrived.resolve(r.json.challenge);
      return pending.promise;
    });
    const all = await agent(t);
    const { reference, project } = (await all.call("create_brain", { project: "First" })).body;
    const bot = await limited(t, all.tokens.clientId, project.token);
    const subscribe = bot.rpc("events/subscribe", subscribeParams(reference));
    const challenge = await arrived.promise;
    await t.oauth.revoke(all.tokens.clientId, bot.tokens.refresh_token);
    pending.resolve(Response.json({ challenge }));
    await expect(subscribe).rejects.toMatchObject({ code: -32024 });
    expect(t.events.subscriptionCount()).toBe(0);
    await bot.client.close();
    await all.client.close();
  });
});

describe("API key webhooks", () => {
  async function receiver(t: ReturnType<typeof setup>, access: "read" | "write", projects?: string[], lifetime?: string) {
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const { key, summary } = await t.apiKeys.create(userId, { name: "Headless", access, projects, lifetime });
    const { client } = await connect(t.fetch, key);
    const subscribe = (name: string, args: Record<string, string>) => client.request({
      method: "events/subscribe", params: { name, arguments: args, delivery: { mode: "webhook", url: HOOK, secret: SECRET } },
    } as never, z.object({ id: z.string(), refreshBefore: z.string() }));
    return { client, subscribe, key, revoke: () => t.apiKeys.revoke(userId, summary.id), userId };
  }

  it("caps new and renewed subscriptions at key expiry and frees the slot without a delivery run", async () => {
    const t = setup(undefined, 0, { maxSubscriptionsPerUser: 1 });
    await t.ready();
    const bot = await receiver(t, "read", undefined, "1h");
    const other = await receiver(t, "read");
    const actor = { userId: bot.userId, clientId: "fixture" };
    const { reference } = t.store.createBrain(actor, { project: "Trial" });
    const first = await bot.subscribe("brain.changed", { reference });
    expect(first.refreshBefore).toBe(new Date(3_600_000).toISOString());
    t.advance(3_599_999);
    expect(await bot.subscribe("brain.changed", { reference })).toEqual(first);
    t.advance(1);
    await other.subscribe("brain.changed", { reference });
    expect(t.events.subscriptionCount()).toBe(1);
    t.store.createDocument(actor, reference, { title: "Report", markdown: "A" });
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(1);
    await bot.client.close();
    await other.client.close();
  });

  it("refuses a key that expires while its callback is being verified", async () => {
    const t = setup((hit) => {
      if (hit.json.type === "verification") t.advance(3_600_000);
    });
    await t.ready();
    const bot = await receiver(t, "read", undefined, "1h");
    await expect(bot.subscribe("request.opened", { to: "Agent" })).rejects.toMatchObject({ code: -32024 });
    expect(t.events.subscriptionCount()).toBe(0);
    await bot.client.close();
  });

  it("rejects a subscription when the API key is revoked during callback verification", async () => {
    const arrived = deferred<string>();
    const pending = deferred<Response>();
    const t = setup((hit) => {
      if (hit.json.type !== "verification") return;
      arrived.resolve(hit.json.challenge);
      return pending.promise;
    });
    const a = await agent(t);
    const { reference, project } = (await a.call("create_brain", { project: "Selected" })).body;
    const bot = await receiver(t, "read", [project.token]);
    const subscribe = bot.subscribe("brain.changed", { reference });
    const challenge = await arrived.promise;
    expect(bot.revoke()).toBe(true);
    pending.resolve(Response.json({ challenge }));
    await expect(subscribe).rejects.toMatchObject({ code: -32024 });
    expect(t.events.subscriptionCount()).toBe(0);
    await bot.client.close();
    await a.client.close();
  });

  it("atomically retires just the revoked API key's subscriptions and releases its slots", async () => {
    const t = setup(undefined, 0, { maxSubscriptionsPerUser: 2 });
    const a = await agent(t);
    const { reference } = (await a.call("create_brain", { project: "Allowed" })).body;
    const bot = await receiver(t, "read");
    const other = await receiver(t, "read");
    await bot.subscribe("brain.changed", { reference });
    await other.subscribe("brain.changed", { reference });
    t.sql.run(`CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON event_subscriptions
               BEGIN SELECT RAISE(ABORT, 'storage error'); END`);
    expect(bot.revoke).toThrow("storage error");
    expect(await t.apiKeys.verify(bot.key)).toBeDefined();
    expect(t.events.subscriptionCount()).toBe(2);
    t.sql.run("DROP TRIGGER fail_cleanup");
    expect(bot.revoke()).toBe(true);
    expect(bot.revoke()).toBe(false);
    expect(t.events.subscriptionCount()).toBe(1);
    expect(await t.apiKeys.verify(bot.key)).toBeUndefined();
    await a.rpc("events/subscribe", subscribeParams(reference));
    await a.call("create_document", { reference, title: "After", markdown: "x" });
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(2);
    await other.client.close();
    await bot.client.close();
    await a.client.close();
  });

  it.each(["read", "write"] as const)("delivers signed changes and requests within a %s key's project", async (access) => {
    const t = setup(undefined, Date.now());
    const a = await agent(t);
    const p = (await a.call("create_brain", { project: "Allowed" })).body;
    const q = (await a.call("create_brain", { project: "Other" })).body;
    const bot = await receiver(t, access, [p.project.token]);
    await expect(bot.subscribe("brain.changed", { reference: q.reference })).rejects.toThrow(/limited/);
    await expect(bot.subscribe("request.opened", { to: "Bot" })).rejects.toThrow(/limited/);
    await expect(bot.subscribe("request.opened", { reference: q.reference, to: "Bot" })).rejects.toThrow(/limited/);
    expect(t.received).toHaveLength(0);
    await bot.subscribe("brain.changed", { reference: p.reference });
    await bot.subscribe("request.opened", { to: "Bot", reference: p.reference });
    await t.events.deliver();
    expect(t.events.subscriptionCount()).toBe(2);
    expect(JSON.stringify(t.sql.all("SELECT * FROM event_subscriptions"))).not.toContain(bot.key);
    for (const { reference } of [p, q]) {
      await a.call("create_document", { reference, title: "Note", markdown: "Private document contents" });
      await a.call("create_request", { reference, to: "Bot", title: "Review", details: "Private request contents" });
    }
    await t.events.deliver();
    expect(t.hooks().map((h) => h.json.name).sort()).toEqual(["brain.changed", "brain.changed", "request.opened"]);
    for (const hit of t.hooks()) {
      verify(hit, SECRET);
      expect(hit.json.data.reference).toBe(p.reference);
      expect(hit.body).not.toContain("Private");
    }
    await a.call("close_brain", { reference: p.reference, export: false });
    await t.events.deliver();
    expect(t.hooks().at(-1)!.json.data.type).toBe("brain.closed");
    expect(t.events.subscriptionCount()).toBe(0);
    await bot.client.close();
    await a.client.close();
  });

  it("retries for a live unrestricted key and stops after that key is revoked", async () => {
    let busy = true;
    const t = setup((hit) => {
      if (hit.json.name && busy) {
        busy = false;
        return new Response(null, { status: 503 });
      }
    }, Date.now());
    const a = await agent(t);
    const bot = await receiver(t, "read");
    await bot.subscribe("request.opened", { to: "Bot" });
    await t.events.deliver();
    const { reference } = (await a.call("create_brain", { project: "Created after subscription" })).body;
    await a.call("create_request", { reference, to: "Bot", title: "Review" });
    expect(await t.events.deliver()).toBeGreaterThan(0);
    t.advance(10_000);
    expect(await t.events.deliver()).toBeNull();
    expect(t.hooks()).toHaveLength(2);
    expect(t.hooks()[1]!.json.eventId).toBe(t.hooks()[0]!.json.eventId);
    expect(bot.revoke()).toBe(true);
    await t.apiKeys.create(bot.userId, { name: "Headless", access: "read" });
    await a.call("create_request", { reference, to: "Bot", title: "After revocation" });
    await t.events.deliver();
    expect(t.hooks()).toHaveLength(2);
    expect(t.events.subscriptionCount()).toBe(0);
    await bot.client.close();
    await a.client.close();
  });

  it.each(["revoked", "disabled", "expired", "key expired"])("stops a queued batch when the key, account or subscription is %s", async (change) => {
    const t = setup((hit) => {
      if (hit.json.name) {
        if (change === "revoked") bot.revoke();
        if (change === "disabled") t.sql.run("UPDATE users SET disabled = 1 WHERE id = ?", bot.userId);
        if (change === "expired") t.advance(8 * 86_400_000);
        if (change === "key expired") t.advance(3_600_000);
      }
    });
    const a = await agent(t);
    const { reference } = (await a.call("create_brain", { project: "P" })).body;
    const bot = await receiver(t, "read", undefined, change === "key expired" ? "1h" : undefined);
    await bot.subscribe("brain.changed", { reference });
    await t.events.deliver();
    for (const title of ["First", "Second"]) await a.call("create_document", { reference, title, markdown: "x" });
    await t.events.deliver();
    expect(t.hooks().map((h) => h.json.data.documentTitle)).toEqual(["First"]);
    expect(t.events.subscriptionCount()).toBe(0);
    await bot.client.close();
    await a.client.close();
  });
});

it.each(["revoked", "disabled", "expired"])("stops a pending OAuth batch when access is %s", async (change) => {
  const { t, a, finish } = await pendingBatch("brain.changed");
  if (change === "revoked") await t.oauth.revoke(a.tokens.clientId, a.tokens.refresh_token);
  if (change === "disabled") t.sql.run("UPDATE users SET disabled = 1");
  if (change === "expired") t.advance(8 * 86_400_000);
  await finish(204);
  expect(t.hooks()).toHaveLength(1);
  expect(t.events.subscriptionCount()).toBe(0);
  await a.client.close();
});

it.each(["scope", "resource"])("requires an OAuth read grant for this service after changing %s", async (change) => {
  const t = setup();
  const a = await agent(t);
  const { reference } = (await a.call("create_brain", { project: "P" })).body;
  await a.rpc("events/subscribe", subscribeParams(reference));
  await t.events.deliver();
  // Neither a grant without read access nor one for a different service can continue delivery.
  if (change === "scope") {
    await signIn(t.fetch, "Same client", "brain:write", { clientId: a.tokens.clientId, redirect: "http://127.0.0.1:9999/callback" });
  } else {
    await signIn(t.fetch, "Same client", "brain:read", { clientId: a.tokens.clientId, redirect: "http://127.0.0.1:9999/callback" });
    t.sql.run("UPDATE oauth_tokens SET resource = ? WHERE client_id = ?", "https://other.example/mcp", a.tokens.clientId);
  }
  await t.oauth.revoke(a.tokens.clientId, a.tokens.access_token);
  t.store.createDocument({ userId: t.store.findUserByEmail(OWNER.email)!.id, clientId: "writer" }, reference, { title: "Doc", markdown: "x" });
  await t.events.deliver();
  expect(t.hooks()).toHaveLength(0);
  expect(t.events.subscriptionCount()).toBe(0);
  await a.client.close();
});

describe("Claude Code channel bridge", () => {
  it("announces changes to watched brains, then stops when the brain closes", async () => {
    const t = setup();
    const writer = await agent(t, "ChatGPT");
    const watcher = await agent(t, "Agent Brain channel");
    const reference = (await writer.call("create_brain", { project: "AFX Markets", title: "Spread study" })).body.reference;
    const notes: { content: string; meta: Record<string, string> }[] = [];
    const bridge = new ChannelBridge(
      async (name, args) => {
        const r = await watcher.call(name, args);
        return r.isError ? { ok: false, error: r.body.error } : { ok: true, body: r.body };
      },
      async (content, meta) => void notes.push({ content, meta }),
    );
    expect(await bridge.watch(reference)).toMatchObject({ ok: true, title: "Spread study" });
    await bridge.poll();
    expect(notes).toHaveLength(0); // nothing new yet

    const doc = (await writer.call("create_document", { reference, title: "Findings", markdown: "# Findings\n" })).body.document;
    await writer.call("patch_document", { reference, document_id: doc.id, base_revision: 1, edits: [{ find: "# Findings", replace: "# Findings\n- LP2 rejects" }] });
    await bridge.poll();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.content).toContain('created "Findings"');
    expect(notes[0]!.content).toContain("revision 2");
    expect(notes[0]!.content).not.toContain("LP2 rejects");
    expect(notes[0]!.meta).toMatchObject({ reference, events: "2" });
    for (const key of Object.keys(notes[0]!.meta)) expect(key).toMatch(/^[A-Za-z0-9_]+$/);

    await writer.call("close_brain", { reference, export: false });
    await bridge.poll();
    expect(notes[1]!.content).toContain("was closed");
    expect(bridge.watched()).toHaveLength(0);
  });
});
