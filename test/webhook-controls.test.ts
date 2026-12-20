import { describe, expect, it, vi } from "vitest";
import { API_KEY_CLIENT_PREFIX } from "../src/core/apikeys.js";
import { migrate } from "../src/core/schema.js";
import { WebSessionService } from "../src/core/websession.js";
import { BASE, connect, OWNER, signIn, testInstance } from "./helpers.js";

const secret = "whsec_" + btoa("x".repeat(32));
const endpoint = "https://notify.example:8443/inbox/hidden-path?ticket=hidden-query#hidden-fragment";
const reviews = (body: string) => [...body.matchAll(/name="review" value="([a-f0-9]{32})"/g)].map(m => m[1]!);

async function fixture() {
  let time = Date.UTC(2026, 11, 18, 9, 15, 30);
  const now = () => time;
  const sent: string[] = [];
  let respond: () => Promise<Response> = async () => new Response(null, { status: 204 });
  const t = testInstance({}, { now, fetch: async (_, init) => {
    const payload = JSON.parse(String(init?.body));
    if (payload.type === "verification") return Response.json({ challenge: payload.challenge });
    sent.push(payload.eventId);
    return respond();
  } });
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const otherId = t.store.upsertUser("other@example.test", "unused");
  const actor = { userId, clientId: "Editor" };
  const { reference } = t.store.createBrain(actor, { project: "Maps & routes", title: "Camp <plan>" });
  const { summary, key } = await t.apiKeys.create(userId, { name: "Field & desk", access: "read" });
  const principal = { userId, clientId: API_KEY_CLIENT_PREFIX + summary.id, canRead: true };
  const sessions = new WebSessionService(t.sql, now);
  const browser = async (id: string) => {
    const { token } = await sessions.create(id);
    const cookie = "__Host-agentbrain_session=" + token;
    return {
      get: (path = "/webhooks") => t.fetch(BASE + path, { headers: { cookie }, redirect: "manual" }),
      post: (body: string, source: Record<string, string> = { origin: BASE }) => t.fetch(BASE + "/webhooks", {
        method: "POST", redirect: "manual", headers: { cookie, ...source, "content-type": "application/x-www-form-urlencoded" }, body,
      }),
    };
  };
  const watch = (url = endpoint) => t.events.subscribe(principal, {
    name: "brain.changed", arguments: { reference }, delivery: { mode: "webhook", url, secret },
  });
  const edit = (text: string) => t.store.createDocument(actor, reference, { title: text, markdown: text });
  return { ...t, userId, actor, reference, principal, key, watch, edit, sent, now, advance: (ms: number) => { time += ms; },
    me: await browser(userId), other: await browser(otherId), reply: (fn: typeof respond) => { respond = fn; } };
}

describe("webhook controls", () => {
  it("shows the renamed API key without changing a pending delivery or its confirmation", async () => {
    const t = await fixture();
    await t.watch();
    t.edit("Survey notes");
    const before = t.sql.all("SELECT * FROM event_subscriptions");
    const review = reviews(await (await t.me.get()).text());
    expect(review).toHaveLength(1);
    const key = t.apiKeys.list(t.userId)[0]!;
    expect(t.apiKeys.rename(t.userId, key.id, key.name, "Desk & lab")).toBe(true);
    const page = await (await t.me.get()).text();
    expect(page).toContain("Desk &amp; lab");
    expect(reviews(page)).toEqual(review);
    expect(t.sql.all("SELECT * FROM event_subscriptions")).toEqual(before);
    await t.events.deliver();
    expect(t.sent).toHaveLength(1);
  });

  it("lists only this owner's subscriptions, with a host, label, scope and retry time but no callback details", async () => {
    const t = await fixture();
    const out = await t.fetch(BASE + "/webhooks?page=2", { redirect: "manual" });
    expect(out.headers.get("location")).toBe("/login?next=%2Fwebhooks");
    for (const path of ["/connections", "/keys"]) expect(await (await t.me.get(path)).text()).toContain('href="/webhooks"');
    const one = await t.watch();
    const grant = await signIn(t.fetch, "Survey <team>");
    const two = await t.events.subscribe({ userId: t.userId, clientId: grant.clientId, canRead: true }, {
      name: "request.opened", arguments: { to: "Team <B>" },
      delivery: { mode: "webhook", url: "https://example.org/hidden-request", secret },
    });
    t.reply(async () => new Response(null, { status: 503 }));
    t.edit("Secret instructions");
    const retry = await t.events.deliver();
    expect(retry).toBeGreaterThan(t.now());
    const before = t.sql.all("SELECT * FROM event_subscriptions ORDER BY id");
    const reads = vi.spyOn(t.sql, "all");
    const res = await t.me.get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const html = await res.text();
    const queries = reads.mock.calls.filter(([q]) => q.includes("event_subscriptions"));
    reads.mockRestore();
    expect(queries).toHaveLength(1);
    expect(queries[0]![0]).not.toMatch(/secrets|SELECT\s+(?:\w+\.)?\*/i);
    expect(reviews(html)).toHaveLength(2);
    for (const text of ["notify.example:8443", "example.org", "Maps &amp; routes", "Camp &lt;plan&gt;", "Field &amp; desk",
      "Survey &lt;team&gt;", "team &lt;b&gt;", "All active tasks", "Task changes", "Retry", "Expires", "UTC",
      new Date(retry!).toISOString(), one.id.slice(-8), two.id.slice(-8), "/brains/" + t.reference.split(":")[1]!.replace(".", "/")]) {
      expect(html).toContain(text);
    }
    for (const text of [one.id, two.id, "hidden-", "Secret instructions", "https://notify", t.key, t.principal.clientId,
      grant.clientId, grant.access_token, grant.refresh_token, secret, "<script", "<plan>", "<team>"]) expect(html).not.toContain(text);
    expect(t.sql.all("SELECT * FROM event_subscriptions ORDER BY id")).toEqual(before);
    const empty = await (await t.other.get()).text();
    expect(empty).toContain("No webhook subscriptions");
    expect(empty).not.toContain("notify.example");
    expect(t.sent).toHaveLength(1);
  });

  it("requires a single same-origin owner confirmation, leaves other watches and the issuing key working", async () => {
    const t = await fixture();
    const watch = await t.watch();
    const [review] = reviews(await (await t.me.get()).text());
    expect(review).toBeTruthy();
    const form = "review=" + review + "&confirm=stop";
    const keep = await t.watch("https://other.example/remaining");
    const before = t.store.getIndex(t.userId, t.reference);
    for (const body of ["", "review=" + review, form + "&confirm=stop", form + "&review=" + review, form.replace("stop", "other")]) {
      expect((await t.me.post(body)).status).toBe(400);
    }
    expect((await t.me.post(form, {})).status).toBe(403);
    expect((await t.me.post(form, { origin: "https://other.example" })).status).toBe(403);
    expect((await t.other.post(form)).status).toBe(409);
    expect(t.events.subscriptionCount()).toBe(2);
    const res = await t.me.post(form, { "sec-fetch-site": "same-origin" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/webhooks?stopped=1");
    expect((await t.me.post(form)).status).toBe(409);
    const after = await (await t.me.get("/webhooks?stopped=1")).text();
    expect(after).toContain('role="status"');
    expect(after).not.toContain(watch.id.slice(-8));
    expect(after).toContain(keep.id.slice(-8));
    const { client, call } = await connect(t.fetch, t.key);
    expect((await call("read_index", { reference: t.reference })).body).toEqual(before);
    await client.close();
    t.edit("After");
    await t.events.deliver();
    expect(t.sent).toHaveLength(1);
    expect(t.sql.all("SELECT id FROM event_subscriptions")).toEqual([{ id: keep.id }]);
  });

  it("rejects an old confirmation after same-tick renewal, cancellation and re-creation", async () => {
    const t = await fixture();
    const form = async () => "review=" + reviews(await (await t.me.get()).text())[0] + "&confirm=stop";
    const first = await t.watch();
    const old = await form();
    expect((await t.watch()).id).toBe(first.id);
    const current = await form();
    expect(current).not.toBe(old);
    expect((await t.me.post(old)).status).toBe(409);
    expect((await t.me.post(current)).status).toBe(303);
    expect((await t.watch()).id).toBe(first.id);
    expect((await t.me.post(current)).status).toBe(409);
    expect(t.events.subscriptionCount()).toBe(1);
    const latest = await form();
    t.sql.run("UPDATE event_subscriptions SET expires_at = ?", t.now() + 1);
    expect(reviews(await (await t.me.get()).text())).toHaveLength(1);
    t.advance(1);
    expect(reviews(await (await t.me.get()).text())).toEqual([]);
    expect((await t.me.post(latest)).status).toBe(409);
  });

  it("keeps a slow response from affecting a new watch after stopping the old batch", async () => {
    const t = await fixture();
    const first = await t.watch();
    const [review] = reviews(await (await t.me.get()).text());
    let send!: () => void;
    const started = new Promise<void>(resolve => { send = resolve; });
    let finish!: (response: Response) => void;
    const waiting = new Promise<Response>(resolve => { finish = resolve; });
    t.reply(() => { send(); return waiting; });
    t.edit("Started");
    t.edit("Queued");
    const running = t.events.deliver();
    await started;
    try {
      expect((await t.me.post("confirm=stop&review=" + review)).status).toBe(303);
      expect((await t.watch()).id).toBe(first.id);
    } finally {
      finish(new Response(null, { status: 410 }));
      await running;
    }
    expect(t.sent).toHaveLength(1);
    expect(t.events.subscriptionCount()).toBe(1);
    t.reply(async () => new Response(null, { status: 204 }));
    t.edit("Fresh");
    await t.events.deliver();
    expect(t.sent).toHaveLength(2);
    expect(new Set(t.sent).size).toBe(2);
  });

  it("pages subscriptions in a stable order even with equal timestamps", async () => {
    const t = await fixture();
    for (let i = 0; i < 22; i++) await t.watch("https://notify.example/hidden-path/" + i);
    const page = async (n: number) => (await t.me.get("/webhooks?page=" + n)).text();
    const first = await page(1);
    const second = await page(2);
    expect(reviews(first)).toHaveLength(20);
    expect(first).toContain('href="/webhooks?page=2"');
    expect(reviews(second)).toHaveLength(2);
    expect(second).toContain('href="/webhooks?page=1"');
    expect(first + second).not.toContain("hidden-path");
    expect(new Set([...reviews(first), ...reviews(second)]).size).toBe(22);
    expect(reviews(await page(1))).toEqual(reviews(first));
    expect(reviews(await page(0))).toEqual(reviews(first));
  });

  it("upgrades old watches without replacing them or moving delivery state", async () => {
    const t = await fixture();
    // Simulate the previous schema and an issued watch that is waiting to retry.
    await t.watch();
    t.sql.run("DROP TRIGGER webhook_review_insert");
    t.sql.run("DROP TRIGGER webhook_review_renew");
    t.sql.run("DROP INDEX webhook_review");
    t.sql.run("ALTER TABLE event_subscriptions DROP COLUMN review_id");
    t.sql.run("DELETE FROM schema_migrations WHERE version = 18");
    t.sql.run("UPDATE event_subscriptions SET attempts = 2, next_attempt_at = ?", t.now() + 5000);
    const [old] = t.sql.all("SELECT * FROM event_subscriptions");
    migrate(t.sql);
    const review = reviews(await (await t.me.get()).text());
    expect(review).toHaveLength(1);
    migrate(t.sql);
    expect(t.sql.all("SELECT * FROM event_subscriptions")).toEqual([{ ...old, review_id: review[0] }]);
    expect((await t.me.post("confirm=stop&review=" + review[0])).status).toBe(303);
    expect(t.events.subscriptionCount()).toBe(0);
  });
});
