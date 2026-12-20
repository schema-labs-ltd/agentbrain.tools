import { describe, expect, it, vi } from "vitest";
import { connect, OWNER, signIn, testInstance } from "./helpers.js";

async function setup() {
  const t = testInstance();
  await t.ready();
  const userId = t.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "author", clientName: "Team" };
  const { reference, project } = t.store.createBrain(actor, { project: "Tides" });
  const add = (title: string, details = "Instructions", ref = reference) =>
    t.store.createRequest(actor, ref, { title, details, to: "Editor", deliverTo: "Notebook" }).request;
  const { key } = await t.apiKeys.create(userId, { name: "Reader", access: "read", projects: [project.token] });
  const { client, call } = await connect(t.fetch, key);
  const read = (request_ids: string[], known_revisions?: { request_id: string; revision: number }[]) =>
    call("read_requests", { reference, request_ids, known_revisions });
  return { ...t, userId, actor, reference, add, read, client };
}

const known = (request_id: string, revision = 1) => ({ request_id, revision });

describe("refreshing a selection of requests", () => {
  it("preserves repetitions, distinguishes missing IDs and gives the current task title even after a rename", async () => {
    const { store, userId, actor, reference, add, read } = await setup();
    const first = add("Plan"), shared = add("Coast"), future = add("Log", "🌊\0Text"), other = add("Handover");
    const another = store.createBrain(actor, { project: "Tides" });
    const outside = add("Unrelated", "Hidden", another.reference);
    const done = store.updateRequest(actor, reference, { id: first.id, baseRevision: 1, status: "done", result: "Checked" }).request;
    const ids = [first.id, " " + shared.id, outside.id, future.id, first.id, " absent ", other.id, shared.id, outside.id];
    const missing = [outside.id, " absent ", outside.id];
    const baseline = { requests: [done, shared, future, done, other, shared], missing };
    expect((await read(ids)).body).toEqual(baseline);
    expect((await read(ids, [])).body).toEqual({ ...baseline, unchanged: [], brainTitle: null });
    const brainTitle = "Chart review";
    const before = store.updateBrain(actor, reference, { title: brainTitle });
    const hints = [known(first.id), known(shared.id + " "), known(future.id, 5), known(outside.id), known("absent")];
    expect((await read(ids, hints)).body).toEqual({
      requests: [done, future, done, other].map(r => ({ ...r, brainTitle })), missing, unchanged: [shared.id, shared.id], brainTitle,
    });
    expect((await read([first.id], [known(first.id, 2)])).body).toEqual({
      requests: [], unchanged: [first.id], missing: [], brainTitle,
    });
    expect(store.getIndex(userId, reference)).toEqual(before);
    const reopened = store.updateRequest(actor, reference, { id: first.id, baseRevision: 2, status: "open" }).request;
    const latest = await read([first.id], [known(first.id, 2)]);
    expect(latest.body).toEqual({ requests: [reopened], unchanged: [], missing: [], brainTitle });
    expect(latest.body.requests[0].result).toBeNull();
  });

  it("skips unchanged details and results in a single bounded SQLite selection", async () => {
    const { store, actor, userId, reference, sql, add, read } = await setup();
    const ids = Array.from({ length: 50 }, (_, i) => {
      const { id } = add("Review " + i, "Cached details " + "x".repeat(16000));
      store.updateRequest(actor, reference, { id, baseRevision: 1, status: "done", result: "Cached result " + "y".repeat(3900) });
      return id;
    });
    const fresh = ids[11]!;
    const latest = store.updateRequest(actor, reference, { id: fresh, baseRevision: 2, details: "Read again", result: "Updated" }).request;
    const before = store.getIndex(userId, reference);
    const reads = vi.spyOn(sql, "all");
    const { body } = await read(ids, ids.map(id => known(id, 2)));
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    const statements = reads.mock.calls.filter(([q]) => /FROM requests\b/.test(q));
    reads.mockRestore();
    expect(statements).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/Cached details|Cached result/);
    expect(body).toEqual({ requests: [latest], unchanged: ids.filter(id => id !== fresh), missing: [], brainTitle: null });
    expect(store.getIndex(userId, reference)).toEqual(before);
  });

  it("rejects unrelated, malformed and ambiguous hints even with whitespace", async () => {
    const { reference, client, add, read } = await setup();
    const { id } = add("Check");
    for (const hints of [[known(id), known(id)], [known(id), known(id + " ", 2)], [known("other")]]) {
      expect((await read([id], hints)).body.error?.code).toBe("invalid_request");
    }
    for (const known_revisions of [[{ request_id: id }], [{ revision: 1 }], Array(51).fill(known(id)),
      ...[0, -1, 1.5, "1", null, 2 ** 53].map(revision => [{ request_id: id, revision }])]) {
      const result = await client.callTool({ name: "read_requests", arguments: { reference, request_ids: [id], known_revisions } });
      expect(result.isError).toBe(true);
    }
  });

  it("checks the grant, owner and active task even when all copies match", async () => {
    const { store, reference, actor, apiKeys, fetch, add, read } = await setup();
    const { id } = add("Review");
    const input = { reference, request_ids: [id], known_revisions: [known(id)] };
    const other = store.createBrain(actor, { project: "Other" });
    const { token } = other.project;
    const limited = await apiKeys.create(actor.userId, { name: "Elsewhere", access: "read", projects: [token] });
    await expect((await connect(fetch, limited.key)).call("read_requests", input)).rejects.toMatchObject({ code: 403 });
    const userId = store.upsertUser("another@example.test", "unused");
    const { key } = await apiKeys.create(userId, { name: "Other owner", access: "read" });
    const writer = await signIn(fetch, "Writer", "brain:write");
    for (const [secret, code] of [[key, "forbidden"], [writer.access_token, "insufficient_scope"]] as const) {
      const { call } = await connect(fetch, secret);
      const { body } = await call("read_requests", input);
      expect(body.error.code).toBe(code);
      expect(body).not.toHaveProperty("unchanged");
    }
    store.closeBrain(actor, reference, false);
    expect((await read([id], [known(id)])).body.error.code).toBe("brain_closed");
  });
});
