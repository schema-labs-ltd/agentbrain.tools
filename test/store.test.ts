import { describe, expect, it, vi } from "vitest";
import { BrainError } from "../src/core/errors.js";
import { parseReference } from "../src/core/ids.js";
import { migrate } from "../src/core/schema.js";
import { BrainStore, DEFAULT_LIMITS, type Actor } from "../src/core/store.js";
import { openSqlite } from "../src/node/sqlite.js";

function setup(limits = DEFAULT_LIMITS) {
  const sql = openSqlite(":memory:");
  migrate(sql);
  const store = new BrainStore(sql, limits);
  const alice = store.upsertUser("alice@example.com", "x");
  const bob = store.upsertUser("bob@example.com", "x");
  const a1: Actor = { userId: alice, clientId: "client-a", clientName: "Agent A" };
  const a2: Actor = { userId: alice, clientId: "client-b", clientName: "Agent B" };
  const b: Actor = { userId: bob, clientId: "client-c" };
  return { sql, store, alice, bob, a1, a2, b };
}

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof BrainError) return e.code;
    throw e;
  }
  return undefined;
}

describe("references", () => {
  it("take the form agentBrain:<project token>.<task>", () => {
    const { store, a1 } = setup();
    const brain = store.createBrain(a1, { project: "AFX Markets" });
    expect(brain.reference).toMatch(/^agentBrain:[0-9a-hjkmnp-tv-z]{26}\.[0-9a-hjkmnp-tv-z]{26}$/);
    const parsed = parseReference(brain.reference)!;
    expect(parsed.projectId).toBe(brain.project.token);
    expect(brain.reference).toBe(`agentBrain:${brain.project.token}.${parsed.brainId}`);
    expect(parseReference("agentBrain:" + "I".repeat(26))).toBeUndefined();
    expect(parseReference("agentBrain:short")).toBeUndefined();
    expect(parseReference(`agentBrain:${brain.project.token}.`)).toBeUndefined();
  });

  it("share the project part across every brain in the same project", () => {
    const { store, a1 } = setup();
    const first = parseReference(store.createBrain(a1, { project: "AFX Markets" }).reference)!;
    const second = parseReference(store.createBrain(a1, { project: "afx markets" }).reference)!;
    const other = parseReference(store.createBrain(a1, { project: "Other" }).reference)!;
    expect(second.projectId).toBe(first.projectId);
    expect(second.brainId).not.toBe(first.brainId);
    expect(other.projectId).not.toBe(first.projectId);
  });

  it("reject a task paired with the wrong project, and still accept legacy single-identifier references", () => {
    const { store, a1 } = setup();
    const brain = parseReference(store.createBrain(a1, { project: "A" }).reference)!;
    const otherProject = store.openProject(a1.userId, "B", true).token;
    expect(code(() => store.getIndex(a1.userId, `agentBrain:${otherProject}.${brain.brainId}`))).toBe("not_found");
    const legacy = store.getIndex(a1.userId, `agentBrain:${brain.brainId}`);
    expect(legacy.reference).toBe(`agentBrain:${brain.projectId}.${brain.brainId}`);
  });
});

describe("projects", () => {
  it("creates by name or token without reading sibling tasks, but still lists them when opening the project", () => {
    const { sql, store, alice, a1 } = setup();
    const first = store.createBrain(a1, { project: " Field   work ", title: "Sibling", description: "Existing data" });
    const closed = store.createBrain(a1, { project: first.project.token, title: "Old task" });
    store.closeBrain(a1, closed.reference, false);
    const reads = vi.spyOn(sql, "all");
    const second = store.createBrain(a1, { project: " fIeLd   WORK ", title: "Notes" });
    const third = store.createBrain(a1, { project: first.project.token.toUpperCase(), title: "Samples" });
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    reads.mockRestore();
    expect(rows.some(row => row.title === "Sibling" || row.description === "Existing data")).toBe(false);
    for (const brain of [second, third]) {
      expect(brain.project).toEqual(first.project);
      expect(brain).toEqual(store.getIndex(alice, brain.reference));
      expect(store.getChanges(alice, brain.reference, "0").events.map(change => change.type)).toEqual(["brain.created"]);
    }
    const opened = store.openProject(alice, first.project.token, false);
    expect(opened).toMatchObject({ name: "Field work", token: first.project.token, created: false });
    expect(opened.brains.map(b => b.reference).sort()).toEqual([first.reference, second.reference, third.reference].sort());
  });

  it("rolls back the new project and task together if recording creation fails", () => {
    const { sql, store, alice, a1 } = setup();
    const prior = store.createBrain(a1, { project: "Prior" });
    sql.run(`CREATE TEMP TRIGGER interrupt_creation BEFORE INSERT ON events WHEN NEW.type = 'brain.created'
      BEGIN SELECT RAISE(ABORT, 'creation interrupted'); END`);
    for (const project of ["New project", prior.project.token]) {
      expect(() => store.createBrain(a1, { project })).toThrow("creation interrupted");
    }
    expect(store.listProjects(alice)).toEqual([{ ...prior.project, activeBrains: 1 }]);
    expect(store.listBrains(alice).map(b => b.reference)).toEqual([prior.reference]);
    expect(store.getIndex(alice, prior.reference)).toEqual(prior);
    sql.run("DROP TRIGGER interrupt_creation");
    expect(store.createBrain(a1, { project: "New project" }).project.name).toBe("New project");
  });

  it("opens just the selected project with matching counts, activity and live document sizes", () => {
    const { sql, alice, a1 } = setup();
    let now = 1_800_000_000_000;
    const store = new BrainStore(sql, DEFAULT_LIMITS, () => now++);
    const first = store.createBrain(a1, { project: "First", title: "Earlier" });
    const second = store.createBrain(a1, { project: "First", title: "Later" });
    const deleted = store.createDocument(a1, second.reference, { title: "Removed", markdown: "old" }).document;
    store.createDocument(a1, second.reference, { title: "One", markdown: "🌍" });
    store.createDocument(a1, second.reference, { title: "Two", markdown: "two" });
    store.deleteDocument(a1, second.reference, { id: deleted.id, baseRevision: 1 });
    const closed = store.createBrain(a1, { project: "First", title: "Closed" });
    store.closeBrain(a1, closed.reference, false);
    const empty = store.openProject(alice, "Empty", true);
    store.createBrain(a1, { project: "Unrelated" });
    const { projects: summary, total } = store.projectsOverview(alice, { status: "all", page: 1 });
    expect(total).toBe(3);
    const reads = vi.spyOn(sql, "all");
    const { project, brains } = store.projectWithBrains(alice, " " + first.project.token.toUpperCase() + " ");
    expect(project).toEqual(summary.find((p) => p.name === "First"));
    expect(brains).toMatchObject([
      { reference: second.reference, documents: 2, bytes: 7 },
      { reference: first.reference, documents: 0, bytes: 0 },
      { reference: closed.reference, status: "closed", documents: 0, bytes: 0 },
    ]);
    const rows = reads.mock.results.flatMap((r) => r.type === "return" ? r.value : []);
    expect(rows).toHaveLength(5); // Project identity, totals and three tasks.
    expect(rows.filter(r => "project_name" in r)).toHaveLength(3);
    expect(rows.flatMap(Object.keys)).not.toContain("body");
    reads.mockRestore();
    expect(store.projectWithBrains(alice, empty.token)).toEqual({ project: summary.find((p) => p.token === empty.token), brains: [] });
    expect(code(() => store.projectWithBrains(alice, "First"))).toBe("not_found");
  });

  it("fetches only the visible task rows before looking up document sizes", () => {
    const { sql, alice, a1, store } = setup();
    const tasks = Array.from({ length: 50 }, (_, i) => store.createBrain(a1, { project: "Maps", title: "Map " + i }));
    const { project, reference } = tasks[0]!;
    store.createDocument(a1, reference, { title: "Legend", markdown: "📍" });
    store.closeBrain(a1, tasks[49]!.reference, false);
    const reads = vi.spyOn(sql, "all");
    const listing = store.projectWithBrains(alice, project.token);
    const rows = reads.mock.results.flatMap(r => r.type === "return" ? r.value : []);
    const [query, ...args] = reads.mock.calls.find(([q]) => q.includes("JOIN documents"))!;
    reads.mockRestore();
    expect(listing.project).toMatchObject({ activeBrains: 49, closedBrains: 1 });
    expect(listing.brains).toHaveLength(20);
    expect(listing.brains[0]).toMatchObject({ reference, documents: 1, bytes: 4 });
    expect(rows.filter(r => "project_name" in r)).toHaveLength(20);
    const plan = sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...args).map(r => r.detail).join("\n");
    expect(plan).toMatch(/MATERIALIZE selected[\s\S]+brains_active_project[\s\S]+SCAN selected[\s\S]+SEARCH d USING/);
  });

  it("reuses the existing project token when the same name is used again", () => {
    const { store, alice, a1 } = setup();
    const first = store.openProject(alice, "AFX Markets", true);
    const again = store.openProject(alice, "  afx   markets ", true);
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.token).toBe(first.token);
    const brain = store.createBrain(a1, { project: "AFX MARKETS" });
    expect(brain.project.token).toBe(first.token);
    expect(store.listProjects(alice)).toHaveLength(1);
  });

  it("keeps same-named projects of different users separate", () => {
    const { store, alice, bob } = setup();
    const a = store.openProject(alice, "Shared Name", true);
    const b = store.openProject(bob, "Shared Name", true);
    expect(a.token).not.toBe(b.token);
  });

  it("does not create a project without permission to write", () => {
    const { store, alice } = setup();
    expect(code(() => store.openProject(alice, "Nope", false))).toBe("not_found");
  });
});

describe("access", () => {
  it("refuses another user's brain with a clear forbidden error", () => {
    const { store, a1, bob, b } = setup();
    const brain = store.createBrain(a1, { project: "Secret" });
    expect(code(() => store.getIndex(bob, brain.reference))).toBe("forbidden");
    expect(code(() => store.createDocument(b, brain.reference, { title: "x", markdown: "y" }))).toBe("forbidden");
    expect(code(() => store.closeBrain(b, brain.reference, false))).toBe("forbidden");
    expect(code(() => store.readDocuments(bob, brain.reference, ["x"]))).toBe("forbidden");
    let message = "";
    try {
      store.getIndex(bob, brain.reference);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/belongs to another Agent Brain account/);
    expect(store.listBrains(bob)).toHaveLength(0);
    // Nothing of the other account is changed or revealed.
    expect(store.getIndex(a1.userId, brain.reference).documents).toHaveLength(0);
  });

  it("refuses another user's project token, and still reports missing things as not found", () => {
    const { store, a1, bob, b } = setup();
    const brain = store.createBrain(a1, { project: "Secret" });
    const token = brain.project.token;
    expect(code(() => store.listBrainsForProject(bob, token))).toBe("forbidden");
    expect(code(() => store.createBrain(b, { project: token }))).toBe("forbidden");
    expect(code(() => store.projectWithBrains(bob, token))).toBe("forbidden");
    expect(store.listProjects(bob)).toHaveLength(0);
    // Unknown references, tokens and names are still not found.
    const fake = brain.reference.replace(/.$/, (c) => (c === "a" ? "b" : "a"));
    expect(code(() => store.getIndex(bob, fake))).toBe("not_found");
    expect(code(() => store.listBrainsForProject(bob, "Nope"))).toBe("not_found");
    // A reference re-pointed at another project is not found, not forbidden.
    const mine = store.createBrain(b, { project: "Mine" });
    const repointed = `agentBrain:${mine.project.token}.${brain.reference.split(".")[1]}`;
    expect(code(() => store.getIndex(bob, repointed))).toBe("not_found");
  });

  it("opens a project by its token as well as its name", () => {
    const { store, a1 } = setup();
    const brain = store.createBrain(a1, { project: "Named" });
    const again = store.createBrain(a1, { project: brain.project.token });
    expect(again.project).toEqual(brain.project);
    expect(store.listProjects(a1.userId)).toHaveLength(1);
  });
});

describe("task indexes", () => {
  it("reads only summaries and derives usage from the same live rows", () => {
    const { sql, alice, a1, a2 } = setup();
    const store = new BrainStore(sql, DEFAULT_LIMITS, () => 1234);
    const { reference, usage } = store.createBrain(a1, { project: "Example", title: "Notes" });
    expect(usage).toMatchObject({ documents: 0, bytes: 0, images: 0, imageBytes: 0 });
    const add = (title: string) => store.createDocument(a1, reference, { title, markdown: "🍏\0" }).document;
    const first = add("First");
    const deleted = add("Deleted");
    const second = add("Second");
    store.deleteDocument(a1, reference, { id: deleted.id, baseRevision: 1 });
    const ask = (title: string) => store.createRequest(a1, reference, { title, to: "Agent B", details: "Private notes" }).request;
    const open = ask("Open");
    const done = ask("Done");
    const pending = ask("Pending");
    store.updateRequest(a2, reference, { id: done.id, baseRevision: 1, status: "done" });
    const accepted = store.updateRequest(a2, reference, { id: pending.id, baseRevision: 1, status: "accepted", result: "On it" });

    const reads = vi.spyOn(sql, "all");
    const index = store.getIndex(alice, reference);
    expect(index.documents).toEqual([first, second]);
    expect(index.requests).toEqual([open, accepted.request].map(({ details, ...summary }) => summary));
    expect(index.cursor).toBe(accepted.cursor);
    expect(index.usage).toEqual({ ...usage, documents: 2, bytes: 10 });
    const columns = reads.mock.results.flatMap((r) => r.type === "return" ? r.value.flatMap(Object.keys) : []);
    expect(columns).not.toContain("body");
    expect(columns).not.toContain("details");
    expect(reads.mock.calls.length).toBeLessThanOrEqual(4); // Task, documents, images and requests.
    reads.mockRestore();
    expect(store.readDocuments(alice, reference, [first.id]).documents[0]?.markdown).toBe("🍏\0");
    expect(store.readRequests(alice, reference, [open.id]).requests).toEqual([open]);
  });
});

describe("selected item reads", () => {
  it("looks up a full selection with one authorised task read and one batched query", () => {
    const { sql, store, a1, alice } = setup();
    const { reference } = store.createBrain(a1, { project: "Collection" });
    const docs = [], requests = [];
    for (let n = 0; n < 50; n++) {
      docs.push(store.createDocument(a1, reference, { title: "Note " + n, markdown: "Text " + n }).document.id);
      requests.push(store.createRequest(a1, reference, { title: "Action " + n, to: "B", details: "Details " + n }).request.id);
    }
    docs.reverse();
    requests.reverse();
    const reads = vi.spyOn(sql, "all");
    expect(store.readDocuments(alice, reference, docs).documents.map(d => d.id)).toEqual(docs);
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockClear();
    expect(store.readRequests(alice, reference, requests).requests.map(r => r.id)).toEqual(requests);
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockRestore();
  });

  it("retains duplicate, whitespace and missing ID behaviour without loading unselected rows", () => {
    const { sql, store, a1, alice, bob } = setup();
    const { reference } = store.createBrain(a1, { project: "A" });
    const other = store.createBrain(a1, { project: "B" }).reference;
    const doc = (ref: string) => store.createDocument(a1, ref, { title: "Notes", markdown: "🌍\0body" }).document.id;
    const request = (ref: string) => store.createRequest(a1, ref, { to: "Agent", title: "Task", details: "Details" }).request.id;
    const keep = doc(reference), deleted = doc(reference), foreign = doc(other);
    const completed = request(reference), outside = request(other);
    doc(reference);
    request(reference);
    store.deleteDocument(a1, reference, { id: deleted, baseRevision: 1 });
    const done = store.updateRequest(a1, reference, { id: completed, baseRevision: 1, status: "done", result: "OK" }).request;
    expect(store.readDocuments(alice, reference, [])).toEqual({ documents: [], missing: [] });
    expect(store.readRequests(alice, reference, [])).toEqual({ requests: [], missing: [] });
    const reads = vi.spyOn(sql, "all");
    const missing = [" " + keep, deleted, foreign, "absent", keep + "\0"];
    const docs = store.readDocuments(alice, reference, [keep, ...missing, deleted, keep]);
    expect(docs).toMatchObject({ documents: [{ id: keep, markdown: "🌍\0body" }], missing });
    const requests = store.readRequests(alice, reference, [" " + completed, outside, " lost ", completed, outside]);
    expect(requests).toEqual({ requests: [done, done], missing: [outside, " lost ", outside] });
    expect(reads.mock.results.flatMap((r) => r.type === "return" ? r.value : [])).toHaveLength(4);
    reads.mockRestore();
    expect(code(() => store.readRequests(bob, reference, [completed, outside]))).toBe("forbidden");
    expect(code(() => store.readDocuments(bob, reference, []))).toBe("forbidden");
    store.closeBrain(a1, reference, false);
    expect(code(() => store.readDocuments(alice, reference, [keep]))).toBe("brain_closed");
    expect(code(() => store.readRequests(alice, reference, []))).toBe("brain_closed");
  });
});

describe("documents", () => {
  it("rejects stale writes and returns the current version", () => {
    const { store, a1, a2 } = setup();
    const ref = store.createBrain(a1, { project: "P" }).reference;
    const created = store.createDocument(a1, ref, { title: "Findings", markdown: "# Findings\n" });
    const id = created.document.id;
    const fromA = store.replaceDocument(a1, ref, { id, baseRevision: 1, markdown: "# Findings\n- A found X\n" });
    expect(fromA.document.revision).toBe(2);
    try {
      store.replaceDocument(a2, ref, { id, baseRevision: 1, markdown: "# Findings\n- B found Y\n" });
      expect.fail("expected conflict");
    } catch (e) {
      const err = e as BrainError;
      expect(err.code).toBe("conflict");
      const current = err.details.current as { revision: number; markdown: string; updatedBy: { clientName: string } };
      expect(current.revision).toBe(2);
      expect(current.markdown).toContain("A found X");
      expect(current.updatedBy.clientName).toBe("Agent A");
    }
    // B reapplies its change on top of A's.
    const fromB = store.patchDocument(a2, ref, { id, baseRevision: 2, edits: [{ find: "- A found X\n", replace: "- A found X\n- B found Y\n" }] });
    expect(fromB.document.revision).toBe(3);
    const [doc] = store.readDocuments(a1.userId, ref, [id]).documents;
    expect(doc!.markdown).toBe("# Findings\n- A found X\n- B found Y\n");
  });

  it("requires patch text to match exactly once", () => {
    const { store, a1 } = setup();
    const ref = store.createBrain(a1, { project: "P" }).reference;
    const id = store.createDocument(a1, ref, { title: "D", markdown: "a a b" }).document.id;
    expect(code(() => store.patchDocument(a1, ref, { id, baseRevision: 1, edits: [{ find: "a", replace: "c" }] }))).toBe("invalid_request");
    expect(code(() => store.patchDocument(a1, ref, { id, baseRevision: 1, edits: [{ find: "z", replace: "c" }] }))).toBe("invalid_request");
    expect(store.patchDocument(a1, ref, { id, baseRevision: 1, edits: [{ find: "b", replace: "c" }] }).document.revision).toBe(2);
  });

  it("revision-checks renames and deletes, keeps IDs on rename and never reuses deleted IDs", () => {
    const { store, a1, a2 } = setup();
    const ref = store.createBrain(a1, { project: "P" }).reference;
    const id = store.createDocument(a1, ref, { title: "Notes", markdown: "n" }).document.id;
    store.replaceDocument(a2, ref, { id, baseRevision: 1, markdown: "n2" });
    expect(code(() => store.deleteDocument(a1, ref, { id, baseRevision: 1 }))).toBe("conflict");
    expect(code(() => store.renameDocument(a1, ref, { id, baseRevision: 1, title: "Findings" }))).toBe("conflict");
    const renamed = store.renameDocument(a1, ref, { id, baseRevision: 2, title: "Findings", description: "Evidence" });
    expect(renamed.document).toMatchObject({ id, title: "Findings", description: "Evidence", revision: 3 });
    store.deleteDocument(a1, ref, { id, baseRevision: 3 });
    expect(store.getIndex(a1.userId, ref).documents).toHaveLength(0);
    expect(store.readDocuments(a1.userId, ref, [id]).missing).toEqual([id]);
    expect(code(() => store.replaceDocument(a1, ref, { id, baseRevision: 4, markdown: "x" }))).toBe("not_found");
  });

  it("keeps a bounded revision history", () => {
    const { store, a1 } = setup({ ...DEFAULT_LIMITS, revisionsPerDocument: 3 });
    const ref = store.createBrain(a1, { project: "P" }).reference;
    const id = store.createDocument(a1, ref, { title: "D", markdown: "1" }).document.id;
    for (let r = 1; r <= 5; r++) store.replaceDocument(a1, ref, { id, baseRevision: r, markdown: String(r + 1), summary: `rev ${r + 1}` });
    const history = store.documentHistory(a1.userId, ref, id);
    expect(history.revisions.map((r) => r.revision)).toEqual([6, 5, 4]);
    expect(store.readRevision(a1.userId, ref, id, 5).markdown).toBe("5");
    expect(code(() => store.readRevision(a1.userId, ref, id, 2))).toBe("not_found");
  });
});

describe("limits", () => {
  const small = { ...DEFAULT_LIMITS, documentBytes: 100, brainDocuments: 5, brainBytes: 300 };

  it("warns at 80% and rejects past the hard limit without changing anything", () => {
    const { store, a1 } = setup(small);
    const ref = store.createBrain(a1, { project: "P" }).reference;
    const big = store.createDocument(a1, ref, { title: "D", markdown: "x".repeat(85) });
    expect(big.warnings.join(" ")).toContain("85 of 100 bytes");
    try {
      store.replaceDocument(a1, ref, { id: big.document.id, baseRevision: 1, markdown: "x".repeat(101) });
      expect.fail("expected limit error");
    } catch (e) {
      expect((e as BrainError).code).toBe("limit_exceeded");
      expect((e as BrainError).details).toMatchObject({ limit: "documentBytes", maximum: 100, attempted: 101 });
    }
    expect(store.getIndex(a1.userId, ref).documents[0]!.revision).toBe(1);
  });

  it("enforces document count and total size per brain", () => {
    const { store, a1 } = setup(small);
    const ref = store.createBrain(a1, { project: "P" }).reference;
    for (let i = 0; i < 3; i++) store.createDocument(a1, ref, { title: `D${i}`, markdown: "x".repeat(90) });
    expect(code(() => store.createDocument(a1, ref, { title: "too big", markdown: "x".repeat(40) }))).toBe("limit_exceeded");
    store.createDocument(a1, ref, { title: "D3", markdown: "" });
    store.createDocument(a1, ref, { title: "D4", markdown: "" });
    expect(code(() => store.createDocument(a1, ref, { title: "D5", markdown: "" }))).toBe("limit_exceeded");
  });
});

describe("idempotency", () => {
  it("uses indexed lookups for both expiry and task cleanup on populated databases", () => {
    const { sql, store, a1 } = setup();
    const { reference } = store.createBrain(a1, { project: "Selected" });
    sql.run(`WITH RECURSIVE ns(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ns WHERE n < 500)
      INSERT INTO idempotency (user_id, key, request_hash, brain_id, response, created_at)
      SELECT 'other', 'key-' || n, 'hash', 'task-' || n, '{}', ? FROM ns`, Date.now());
    const writes = vi.spyOn(sql, "run");
    store.idempotent(a1.userId, "key", "hash", reference, () => ({ ok: true }));
    store.closeBrain(a1, reference, false);
    const cleanups = writes.mock.calls.filter(([query]) => query.startsWith("DELETE FROM idempotency"));
    writes.mockRestore();
    expect(cleanups).toHaveLength(2);
    for (const [query, ...params] of cleanups) {
      const plan = sql.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...params);
      expect(plan.map(row => row.detail).join(" "), query).toMatch(/SEARCH idempotency USING .*INDEX/);
    }
    expect(sql.all("SELECT COUNT(*) AS n FROM idempotency WHERE user_id = 'other'")).toEqual([{ n: 500 }]);
  });

  it("keeps live retries isolated across failed and successful closures", () => {
    const { sql, store, a1, b } = setup();
    const first = store.createBrain(a1, { project: "A" }).reference;
    const second = store.createBrain(a1, { project: "B" }).reference;
    store.idempotent(a1.userId, "same", "h", first, () => ({ task: "first" }));
    store.idempotent(a1.userId, "other", "h", second, () => ({ task: "second" }));
    store.idempotent(b.userId, "same", "h", undefined, () => ({ task: "independent" }));
    sql.run(`CREATE TEMP TRIGGER prevent_close BEFORE UPDATE OF status ON brains WHEN NEW.status = 'closed'
      BEGIN SELECT RAISE(ABORT, 'failed close'); END`);
    expect(() => store.closeBrain(a1, first, false)).toThrow("failed close");
    expect(store.replay(a1.userId, "same", "h")).toEqual({ task: "first", replayed: true });
    sql.run("DROP TRIGGER prevent_close");
    store.closeBrain(a1, first, false);
    expect(store.replay(a1.userId, "same", "h")).toBeUndefined();
    expect(store.replay(a1.userId, "other", "h")).toEqual({ task: "second", replayed: true });
    expect(store.replay(b.userId, "same", "h")).toEqual({ task: "independent", replayed: true });
  });

  it("uses the same 24-hour boundary for an early lookup and the transactional check", () => {
    const { sql, a1, b } = setup();
    let now = 1_800_000_000_000;
    const store = new BrainStore(sql, DEFAULT_LIMITS, () => now++);
    const original = store.idempotent(a1.userId, "upload", "first", undefined, () => ({ id: "a" }));
    const savedAt = sql.all<{ created_at: number }>("SELECT created_at FROM idempotency")[0]!.created_at;
    const boundary = savedAt + 24 * 60 * 60 * 1000;
    const retry = () => store.idempotent(a1.userId, "upload", "first", undefined, () => ({ id: "b" }));
    expect(store.replay(b.userId, "upload", "first")).toBeUndefined();
    now = boundary;
    expect(store.replay(a1.userId, "upload", "first")).toEqual({ ...original, replayed: true });
    now = boundary;
    expect(retry()).toEqual({ ...original, replayed: true });
    expect(sql.all("SELECT 1 FROM idempotency")).toHaveLength(1);
    now = boundary + 1;
    expect(store.replay(a1.userId, "upload", "first")).toBeUndefined();
    expect(retry()).toEqual({ id: "b" });
  });

  it("replays a retried mutation instead of repeating it", () => {
    const { store, a1 } = setup();
    const ref = store.createBrain(a1, { project: "P" }).reference;
    const make = () => store.createDocument(a1, ref, { title: "D", markdown: "x" });
    const first = store.idempotent(a1.userId, "key-1", "hash-a", ref, make);
    const retry = store.idempotent(a1.userId, "key-1", "hash-a", ref, make) as typeof first & { replayed?: boolean };
    expect(retry.document.id).toBe(first.document.id);
    expect(retry.replayed).toBe(true);
    expect(store.getIndex(a1.userId, ref).documents).toHaveLength(1);
    expect(code(() => store.idempotent(a1.userId, "key-1", "hash-b", ref, make))).toBe("idempotency_mismatch");
  });

  it("does not create duplicate brains on retry", () => {
    const { store, a1 } = setup();
    const make = () => store.createBrain(a1, { project: "P" });
    const first = store.idempotent(a1.userId, "brain-key", "h", undefined, make);
    const again = store.idempotent(a1.userId, "brain-key", "h", undefined, make);
    expect(again.reference).toBe(first.reference);
    expect(store.listBrains(a1.userId)).toHaveLength(1);
  });
});

describe("changes", () => {
  it("lists events after a cursor and asks for a resync when the cursor is too old", () => {
    const { store, a1, a2 } = setup({ ...DEFAULT_LIMITS, eventsPerBrain: 5 });
    const brain = store.createBrain(a1, { project: "P" });
    const cursor = brain.cursor;
    const id = store.createDocument(a2, brain.reference, { title: "D", markdown: "1" }).document.id;
    const changes = store.getChanges(a1.userId, brain.reference, cursor);
    expect(changes.events).toHaveLength(1);
    expect(changes.events[0]).toMatchObject({ type: "document.created", documentId: id, revision: 1, client: "client-b", clientName: "Agent B" });
    expect(changes.events[0]).not.toHaveProperty("markdown");
    for (let r = 1; r <= 8; r++) store.replaceDocument(a1, brain.reference, { id, baseRevision: r, markdown: String(r) });
    const stale = store.getChanges(a1.userId, brain.reference, changes.cursor);
    expect(stale.resyncRequired).toBe(true);
    const latest = store.getChanges(a1.userId, brain.reference, stale.cursor);
    expect(latest.events).toHaveLength(0);
    expect(code(() => store.getChanges(a1.userId, brain.reference, "999"))).toBe("invalid_request");
  });

  it("pages through events", () => {
    const { store, a1 } = setup();
    const brain = store.createBrain(a1, { project: "P" });
    for (let i = 0; i < 5; i++) store.createDocument(a1, brain.reference, { title: `D${i}`, markdown: "" });
    const page1 = store.getChanges(a1.userId, brain.reference, "0", 3);
    expect(page1.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(page1.hasMore).toBe(true);
    const page2 = store.getChanges(a1.userId, brain.reference, page1.cursor, 3);
    expect(page2.events.map((e) => e.seq)).toEqual([4, 5, 6]);
    expect(page2.hasMore).toBe(false);
  });
});

describe("closing", () => {
  it("preserves the entire task if someone wrote after the saved copy", () => {
    const { sql, store, a1, a2, b } = setup();
    const { reference } = store.createBrain(a1, { project: "Orchard" });
    const doc = store.createDocument(a1, reference, { title: "Findings", markdown: "Draft" });
    const saved = store.archiveSnapshot(a1.userId, reference).snapshot;
    store.replaceDocument(a2, reference, { id: doc.document.id, baseRevision: 1, markdown: "After review" });
    const data = Uint8Array.from([71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 0, 0, 0]);
    const image = store.createImage(a2, reference, { title: "New plot", data });
    const task = store.createRequest(a2, reference, { title: "Check totals", to: "Reviewer" });
    const current = store.getIndex(a1.userId, reference);
    const events = store.getChanges(a1.userId, reference, saved.finalCursor);
    expect(code(() => store.closeBrain(b, reference, true, saved.finalCursor))).toBe("forbidden");
    const writes = () => sql.all("SELECT total_changes() AS changes");
    const before = writes();
    for (const cursor of [saved.finalCursor, image.cursor, String(Number(current.cursor) + 1)]) {
      expect(code(() => store.closeBrain(a1, reference, false, cursor))).toBe("conflict");
    }
    for (const cursor of ["", " ", "-1", "0" + current.cursor, current.cursor + " ", "1.0", "1e1", "9".repeat(80)]) {
      expect(code(() => store.closeBrain(a1, reference, true, cursor))).toBe("invalid_request");
    }
    expect(writes()).toEqual(before);
    expect(store.getIndex(a1.userId, reference)).toEqual(current);
    expect(store.getChanges(a1.userId, reference, saved.finalCursor)).toEqual(events);
    expect(store.readRevision(a1.userId, reference, doc.document.id, 1).markdown).toBe("Draft");
    const newer = store.archiveSnapshot(a1.userId, reference);
    expect(newer.files[0]).toEqual(data);
    expect(newer.snapshot.requests[0]).toEqual(task.request);
    const closed = store.closeBrain(a1, reference, true, newer.snapshot.finalCursor);
    expect(closed.export).toMatchObject({ finalCursor: current.cursor, documents: [{ markdown: "After review" }] });
    expect(store.closeBrain(a1, reference, true, current.cursor)).toMatchObject({
      alreadyClosed: true, closedAt: closed.closedAt, export: null,
    });
  });

  it("can discard an unchanged version, even with a short event history", () => {
    const { store, a1, a2 } = setup({ ...DEFAULT_LIMITS, eventsPerBrain: 1 });
    const brain = store.createBrain(a1, { project: "P" });
    store.updateBrain(a2, brain.reference, { title: "Revised" });
    const changed = store.getIndex(a1.userId, brain.reference);
    expect(code(() => store.closeBrain(a1, brain.reference, false, brain.cursor))).toBe("conflict");
    expect(store.closeBrain(a1, brain.reference, false, changed.cursor)).toMatchObject({ alreadyClosed: false, export: null });
  });

  it("closes with an export, deletes content and rejects further use", () => {
    const { sql, store, a1 } = setup();
    const brain = store.createBrain(a1, { project: "P", title: "Task" });
    const sibling = store.createBrain(a1, { project: "P" });
    store.createDocument(a1, brain.reference, { title: "Overview", markdown: "# Overview" });
    store.idempotent(a1.userId, "k", "h", brain.reference, () => store.createDocument(a1, brain.reference, { title: "Decisions", markdown: "d" }));
    const closed = store.closeBrain(a1, brain.reference, true);
    expect(closed.export?.documents.map((d) => d.title)).toEqual(["Overview", "Decisions"]);
    expect(closed.export?.documents[0]!.markdown).toBe("# Overview");
    expect(closed.export?.project.name).toBe("P");
    const id = parseReference(brain.reference)!.brainId;
    for (const table of ["documents", "revisions", "events", "idempotency"]) {
      expect(sql.all(`SELECT * FROM ${table} WHERE brain_id = ?`, id)).toHaveLength(0);
    }
    expect(code(() => store.getIndex(a1.userId, brain.reference))).toBe("brain_closed");
    expect(code(() => store.createDocument(a1, brain.reference, { title: "x", markdown: "" }))).toBe("brain_closed");
    const again = store.closeBrain(a1, brain.reference, true);
    expect(again).toMatchObject({ status: "closed", alreadyClosed: true, export: null, closedAt: closed.closedAt });
    expect(store.getIndex(a1.userId, sibling.reference).status).toBe("active");
  });

  it("closes without an export", () => {
    const { store, a1 } = setup();
    const brain = store.createBrain(a1, { project: "P" });
    expect(store.closeBrain(a1, brain.reference, false).export).toBeNull();
  });
});
