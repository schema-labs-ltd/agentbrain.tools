import { describe, expect, it } from "vitest";
import { runSmoke } from "../scripts/smoke.js";
import { BASE, OWNER, testInstance } from "./helpers.js";

const project = "Agent Brain smoke test";
const title = "Smoke test (API key)";

async function fixture() {
  const instance = testInstance();
  await instance.fetch(BASE + "/healthz");
  const userId = instance.store.findUserByEmail(OWNER.email)!.id;
  const actor = { userId, clientId: "fixture" };
  const brain = instance.store.createBrain(actor, { project, title });
  const { key } = await instance.apiKeys.create(userId, { name: "smoke", access: "write", projects: [brain.project.token] });
  const index = () => instance.store.getIndex(userId, brain.reference);
  return { ...instance, actor, index, reference: brain.reference, apiKey: key };
}

describe("two-agent smoke test", () => {
  it("leaves pre-existing data and the caller's API key untouched", async () => {
    const t = await fixture();
    t.store.createDocument(t.actor, t.reference, { title: "Keep", markdown: "Existing work" });
    const data = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    t.store.createImage(t.actor, t.reference, { title: "Keep", data });
    const before = t.index();
    await expect(runSmoke({ base: BASE, fetch: t.fetch }, { apiKey: t.apiKey })).rejects.toThrow(/not empty/);
    expect(t.index()).toEqual(before);
    expect(await t.apiKeys.verify(t.apiKey)).toBeDefined();
  });

  it("refuses ambiguous names before writing", async () => {
    const t = await fixture();
    t.store.createBrain(t.actor, { project, title });
    const before = t.index();
    await expect(runSmoke({ base: BASE, fetch: t.fetch }, { apiKey: t.apiKey })).rejects.toThrow(/multiple/i);
    expect(t.index()).toEqual(before);
  });

  it("can create its reusable brain when the test project does not exist yet", async () => {
    const t = testInstance();
    await t.fetch(BASE + "/healthz");
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const { key } = await t.apiKeys.create(userId, { name: "smoke", access: "write" });
    await runSmoke({ base: BASE, fetch: t.fetch }, { apiKey: key });
    const brains = t.store.listBrainsForProject(userId, project);
    expect(brains).toHaveLength(1);
    expect(t.store.getIndex(userId, brains[0]!.reference)).toMatchObject({ title, documents: [], images: [] });
  });

  it("can run again with the same project-scoped key and leaves no test content", async () => {
    const t = await fixture();
    for (let i = 0; i < 2; i++) {
      await runSmoke({ base: BASE, fetch: t.fetch }, { apiKey: t.apiKey });
      expect(t.index()).toMatchObject({ documents: [], images: [] });
      expect(t.store.listBrains(t.actor.userId)).toHaveLength(1);
    }
  });

  it("reports the failed check and cleanup conflict, without deleting another agent's work", async () => {
    const t = await fixture();
    const fetch: typeof t.fetch = async (input, init) => {
      if (String(input).includes("/images/download/")) {
        const doc = t.index().documents[0]!;
        t.store.replaceDocument(t.actor, t.reference, { id: doc.id, baseRevision: doc.revision, markdown: "An edit to preserve" });
        t.store.createDocument(t.actor, t.reference, { title: "Another document", markdown: "Keep" });
        return new Response(null, { status: 503 });
      }
      return t.fetch(input, init);
    };
    const failure = await runSmoke({ base: BASE, fetch }, { apiKey: t.apiKey }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AggregateError);
    const messages = (failure as AggregateError).errors.map((e: Error) => e.message);
    expect(messages[0]).toMatch(/download/i);
    expect(messages).toContainEqual(expect.stringMatching(/delete_document.*conflict/));
    expect(t.index().images).toEqual([]);
    expect(t.index().documents).toHaveLength(2);
    const edited = t.index().documents.find((doc) => doc.title === "Findings")!;
    expect(t.store.readRevision(t.actor.userId, t.reference, edited.id, edited.revision).markdown).toBe("An edit to preserve");
  });

  it.each(["success", "second sign-in", "download"])("closes temporary brains and revokes OAuth grants on %s", async (stage) => {
    const t = testInstance();
    let registrations = 0;
    const fetch: typeof t.fetch = async (input, init) => {
      if (String(input).endsWith("/register") && ++registrations === 2 && stage === "second sign-in") return new Response(null, { status: 503 });
      if (String(input).includes("/images/download/") && stage === "download") return new Response(null, { status: 503 });
      return t.fetch(input, init);
    };
    const result = runSmoke({ base: BASE, fetch }, OWNER);
    if (stage === "success") await result;
    else await expect(result).rejects.toThrow(stage === "download" ? /download/i : /register/i);
    expect(t.sql.all("SELECT * FROM oauth_tokens")).toHaveLength(stage === "second sign-in" ? 2 : 4);
    expect(t.sql.all("SELECT * FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
    expect(t.sql.all("SELECT * FROM brains WHERE status = 'active'")).toEqual([]);
    expect(t.sql.all("SELECT * FROM brains WHERE status = 'closed'")).toHaveLength(stage === "second sign-in" ? 0 : 1);
  });

  it("continues revoking both grants if one revocation request fails", async () => {
    const t = testInstance();
    let attempts = 0;
    const fetch: typeof t.fetch = async (input, init) => {
      if (String(input).endsWith("/revoke") && ++attempts === 1) return new Response(null, { status: 503 });
      return t.fetch(input, init);
    };
    await expect(runSmoke({ base: BASE, fetch }, OWNER)).rejects.toThrow(/Revoking.*503/);
    expect(attempts).toBe(4);
    expect(t.sql.all("SELECT * FROM oauth_tokens WHERE revoked = 0")).toEqual([]);
  });
});
