/** Check real signed HTTP delivery while the Node timer and startup sweep are the only workers. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Webhook } from "standardwebhooks";
import { z } from "zod";
import { runDockerCheck } from "./ci-reports.js";
import { docker, owner, project, target } from "./compose.js";
import { connect, temporaryKey, temporarySignIn, withCleanup } from "./test-client.js";

const image = process.argv[2] ?? "agentbrain:ci";
const { compose, name, start } = project({
  command: ["node", "--input-type=module", "--eval", readFileSync("scripts/events-receiver.mjs", "utf8")],
  environment: { NODE_ENV: "test", EVENTS_ALLOW_INSECURE_CALLBACKS: "1" },
});
const secret = "whsec_" + randomBytes(32).toString("base64");
const verifier = new Webhook(secret);
const privateText = "These document contents must never reach the receiver.";

type Hit = { body: string; headers: Record<string, string>; status: number; boot: string; uptime: number };
type Event = { eventId?: string; type?: string; name?: string; data?: { reference: string; type: string; documentTitle?: string } };

function deliveries(id: string) {
  const lines = docker(["exec", id, "cat", "/data/test-deliveries.jsonl"]);
  return lines.split("\n").filter(Boolean).map((line) => {
    const { body, headers, status, boot, uptime }: Hit = JSON.parse(line);
    const event = verifier.verify(body, headers) as Event;
    assert(!body.includes(privateText), "Webhook leaked document contents.");
    if (event.type !== "verification") {
      assert.equal(event.name, "brain.changed");
      assert(event.eventId && event.eventId === headers["webhook-id"]);
    }
    return { event, status, boot, uptime, sub: headers["x-mcp-subscription-id"] };
  });
}

// No MCP traffic while waiting. A request would itself trigger delivery and hide a broken timer.
async function waitFor(id: string, label: string, done: (hits: ReturnType<typeof deliveries>) => boolean) {
  const deadline = Date.now() + 20_000;
  do {
    const hits = deliveries(id);
    if (done(hits)) return hits;
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}

async function checkEvents(id: string) {
  await withCleanup(async (defer) => {
    const grant = await temporarySignIn(target, "Docker events", owner, defer);
    const { client, call } = await connect(target, grant.access_token);
    defer(() => client.close());
    async function brain(title: string) {
      const created = await call("create_brain", { project: name, title });
      assert(!created.isError);
      const reference: string = created.body.reference;
      let closed = false;
      const close = async () => {
        if (closed) return;
        const result = await call("close_brain", { reference, export: true });
        assert.equal(result.body.export?.reference, reference);
        closed = true;
      };
      defer(close);
      return { reference, close, project: created.body.project.token as string };
    }
    async function document(reference: string, title: string) {
      const created = await call("create_document", { reference, title, markdown: privateText });
      assert(!created.isError);
    }
    function subscribe(reference: string, url = "https://receiver.example.test/callback", subscriber = client) {
      const params = { name: "brain.changed", arguments: { reference }, cursor: "1", delivery: { mode: "webhook", url, secret } };
      return subscriber.request({ method: "events/subscribe", params } as never, z.object({ id: z.string() }));
    }

    // Replay two queued changes. The second must wait until the first is acknowledged.
    const active = await brain("Active");
    await document(active.reference, "Busy");
    await document(active.reference, "Following");
    await assert.rejects(subscribe(active.reference, "http://127.0.0.1:8788/callback"), { code: -32602 });
    await assert.rejects(subscribe(active.reference, "https://receiver.example.test/other"), { code: -32602 });
    const sub = await subscribe(active.reference);
    const ordered = await waitFor(id, "timer retry and next change", (hits) => hits.length >= 4);
    assert.deepEqual(ordered.map((h) => [h.status, h.event.type ?? h.event.data?.documentTitle]), [
      [200, "verification"], [500, "Busy"], [204, "Busy"], [204, "Following"],
    ]);
    assert(ordered.every((h) => h.sub === sub.id && h.boot === ordered[0]!.boot));
    assert.equal(ordered[1]!.event.eventId, ordered[2]!.event.eventId);
    assert.notEqual(ordered[2]!.event.eventId, ordered[3]!.event.eventId);
    assert(ordered[2]!.uptime - ordered[1]!.uptime >= 1.9, "Retry did not respect backoff.");
    assert(ordered.slice(1).every((h) => h.event.data?.reference === active.reference && h.event.data.type === "document.created"));

    // The receiver returns 500 on every attempt for Pending until the process changes.
    await document(active.reference, "Pending");
    const pending = await waitFor(id, "pending event", (hits) => hits.length > ordered.length);
    const first = pending[ordered.length]!;
    assert.equal(first.event.data?.documentTitle, "Pending");
    assert.equal(first.boot, ordered[0]!.boot);
    assert.equal(first.status, 500);
    compose(["restart", "--timeout", "10"]);
    assert.equal(start(image), id);
    const resumed = await waitFor(id, "startup delivery", (hits) => hits.some((h) => h.boot !== first.boot));
    const recovered = resumed.at(-1)!;
    assert.equal(recovered.status, 204);
    assert.notEqual(recovered.boot, first.boot);
    assert(recovered.uptime < 30, "Delivery waited for the one-minute safety sweep.");
    assert(resumed.slice(ordered.length).every((h) => h.event.eventId === first.event.eventId && h.sub === sub.id));
    assert(resumed.slice(ordered.length, -1).every((h) => h.boot === first.boot && h.status === 500));

    const ended = await brain("Unsubscribed");
    const gone = await subscribe(ended.reference);
    await document(ended.reference, "Gone");
    await waitFor(id, "410 response", (hits) => hits.some((h) => h.sub === gone.id && h.status === 410));
    await document(ended.reference, "Ignored");
    await ended.close();
    await active.close();
    const final = await waitFor(id, "final closure", (hits) => hits.some((h) => h.sub === sub.id && h.event.data?.type === "brain.closed"));
    assert.deepEqual(final.slice(resumed.length).map((h) => [h.sub, h.event.data?.type, h.status]), [
      [gone.id, "document.created", 410], [sub.id, "brain.closed", 204],
    ]);
    assert.equal(final.at(-1)!.event.data?.reference, active.reference);

    // A second subscription gives a positive completion signal after revoking the key.
    const watched = await brain("Headless notifications");
    const api = await temporaryKey(target, owner, defer, { name: "Receiver", access: "read", projects: watched.project });
    const bot = await connect(target, api.key);
    defer(() => bot.client.close());
    const keySub = await subscribe(watched.reference, undefined, bot.client);
    const oauthSub = await subscribe(watched.reference);
    await document(watched.reference, "Key active");
    await waitFor(id, "project key delivery", (hits) => hits.some((h) => h.sub === keySub.id && h.event.data?.documentTitle === "Key active"));
    await api.revoke();
    await document(watched.reference, "Key revoked");
    await waitFor(id, "OAuth delivery after key revocation", (hits) => hits.some((h) => h.sub === oauthSub.id && h.event.data?.documentTitle === "Key revoked"));
    await watched.close();
    const done = await waitFor(id, "OAuth closure", (hits) => hits.some((h) => h.sub === oauthSub.id && h.event.data?.type === "brain.closed"));
    assert.deepEqual(done.filter((h) => h.sub === keySub.id).map((h) => h.event.data?.documentTitle), ["Key active"]);
  });
}

await runDockerCheck("docker-events", compose, async () => {
  await checkEvents(start(image));
  console.log("Signed webhook challenge, ordered timer retry, startup delivery, 410 and final closure passed.");
  console.log("Project-limited API key delivery and revocation alongside OAuth passed.");
});
