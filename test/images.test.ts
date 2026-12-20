import { describe, expect, it, vi } from "vitest";
import { BrainError } from "../src/core/errors.js";
import { base64ToBytes, bytesToBase64, detectImage } from "../src/core/images.js";
import { escapeHtml, imageReference, renderMarkdown } from "../src/core/markdown.js";
import { migrate } from "../src/core/schema.js";
import { imagePage } from "../src/core/site.js";
import { BrainStore, DEFAULT_LIMITS, IMAGE_LINK_TTL_MS, type Actor } from "../src/core/store.js";
import { openSqlite } from "../src/node/sqlite.js";
import { BASE, connect, OWNER, signIn, testInstance } from "./helpers.js";

// A real 1×1 PNG.
const PNG_1X1 = base64ToBytes("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")!;

/** A PNG-shaped buffer of a given size and dimensions. Only the header matters for detection. */
function png(bytes: number, width = 640, height = 480): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(bytes);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  // Make each MiB distinct so repeating or reordering chunks changes the bytes.
  for (let i = 24; i < bytes; i++) b[i] = (i * 31 + (i >>> 20)) & 0xff;
  return b;
}

function setup(limits = DEFAULT_LIMITS, now = () => Date.now()) {
  const sql = openSqlite(":memory:");
  migrate(sql);
  const store = new BrainStore(sql, limits, now);
  const alice = store.upsertUser("alice@example.com", "x");
  const bob = store.upsertUser("bob@example.com", "x");
  const a1: Actor = { userId: alice, clientId: "client-a", clientName: "Agent A" };
  const b: Actor = { userId: bob, clientId: "client-b" };
  const ref = store.createBrain(a1, { project: "Images" }).reference;
  return { sql, store, alice, a1, b, ref };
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

describe("image formats", () => {
  it("detects PNG, JPEG, GIF and WebP with dimensions", () => {
    expect(detectImage(PNG_1X1)).toEqual({ mimeType: "image/png", width: 1, height: 1 });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 200, 1, 44, 3, 0, 0, 0, 0]);
    expect(detectImage(jpeg)).toEqual({ mimeType: "image/jpeg", width: 300, height: 200 });
    const gif = new Uint8Array([...new TextEncoder().encode("GIF89a"), 10, 0, 20, 0, 0, 0]);
    expect(detectImage(gif)).toEqual({ mimeType: "image/gif", width: 10, height: 20 });
    const webp = new Uint8Array(30);
    webp.set(new TextEncoder().encode("RIFF"), 0);
    webp.set(new TextEncoder().encode("WEBPVP8X"), 8);
    webp.set([99, 0, 0, 49, 0, 0], 24);
    expect(detectImage(webp)).toEqual({ mimeType: "image/webp", width: 100, height: 50 });
  });

  it("rejects SVG and other files", () => {
    expect(detectImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull();
    expect(detectImage(new TextEncoder().encode("hello"))).toBeNull();
    expect(detectImage(new Uint8Array())).toBeNull();
  });

  it("round-trips base64, including URL-safe and data: URLs", () => {
    const data = png(70_000);
    const b64 = bytesToBase64(data);
    expect(base64ToBytes(b64)).toEqual(data);
    expect(base64ToBytes(`data:image/png;base64,${b64}`)).toEqual(data);
    expect(base64ToBytes(b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""))).toEqual(data);
    expect(base64ToBytes("not base64!")).toBeNull();
  });

  it.each([0, 1, 2, 3, 1_200_001])("encodes exactly the %i bytes in a view without its neighbours", (length) => {
    const bytes = new Uint8Array(length + 32).fill(0xff);
    const view = bytes.subarray(17, 17 + length);
    for (let i = 0; i < view.length; i++) view[i] = i % 256;
    const encoded = bytesToBase64(view);
    const expected = Buffer.from(view);
    expect(encoded === expected.toString("base64")).toBe(true);
    expect(expected.equals(base64ToBytes(encoded)!)).toBe(true);
  });
});

describe("image store", () => {
  it("stores, lists, reads, updates and deletes an image across chunks", () => {
    const { store, a1, ref } = setup();
    const data = png(2_500_000, 1920, 1080); // three chunks
    const created = store.createImage(a1, ref, { title: "Checkout mock-up", description: "New layout", data });
    const image = created.image as { id: string; revision: number; mimeType: string; width: number; height: number; bytes: number };
    expect(image).toMatchObject({ mimeType: "image/png", width: 1920, height: 1080, bytes: 2_500_000, revision: 1 });

    const index = store.getIndex(a1.userId, ref);
    expect(index.images.map((i) => i.id)).toEqual([image.id]);
    expect(index.usage).toMatchObject({ images: 1, imageBytes: 2_500_000, limits: { imageBytes: DEFAULT_LIMITS.imageBytes } });
    expect(index.usage.bytes).toBe(0); // document byte budget is separate

    const read = store.readImage(a1.userId, ref, image.id);
    // Compare all 2.5 million bytes without a deep equality walk per element.
    expect(Buffer.compare(read.data, data)).toBe(0);
    expect(read.image.updatedBy).toEqual({ client: "client-a", clientName: "Agent A" });

    expect(code(() => store.updateImage(a1, ref, { id: image.id, baseRevision: 2, title: "x" }))).toBe("conflict");
    const updated = store.updateImage(a1, ref, { id: image.id, baseRevision: 1, description: "Approved layout" });
    expect(updated.image).toMatchObject({ revision: 2, title: "Checkout mock-up", description: "Approved layout" });

    expect(code(() => store.deleteImage(a1, ref, { id: image.id, baseRevision: 1 }))).toBe("conflict");
    store.deleteImage(a1, ref, { id: image.id, baseRevision: 2 });
    expect(code(() => store.readImage(a1.userId, ref, image.id))).toBe("not_found");
    expect(store.getIndex(a1.userId, ref).images).toEqual([]);

    const changes = store.getChanges(a1.userId, ref, "0").events.filter((e) => e.type.startsWith("image."));
    expect(changes.map((e) => [e.type, e.imageId, e.documentId])).toEqual([
      ["image.created", image.id, null],
      ["image.updated", image.id, null],
      ["image.deleted", image.id, null],
    ]);
  });

  it("rolls back an interrupted multi-chunk upload and lets the same link retry once", () => {
    const { store, sql, a1, ref } = setup();
    const data = png(1024 * 1024 + 1);
    store.createUploadLink(a1, ref, "retry", { title: "Diagram" });
    const before = store.getIndex(a1.userId, ref);
    sql.run(`CREATE TEMP TRIGGER interrupt_upload BEFORE INSERT ON image_chunks
      WHEN NEW.idx = 1 BEGIN SELECT RAISE(ABORT, 'interrupted upload'); END`);

    expect(() => store.uploadWithLink("retry", data)).toThrow("interrupted upload");
    expect(sql.all("SELECT idx FROM image_chunks")).toEqual([]);
    expect(store.getIndex(a1.userId, ref)).toEqual(before);

    sql.run("DROP TRIGGER interrupt_upload");
    const { image } = store.uploadWithLink("retry", data);
    expect(Buffer.compare(store.readImage(a1.userId, ref, image.id).data, data)).toBe(0);
    expect(code(() => store.uploadWithLink("retry", data))).toBe("not_found");
    expect(store.getIndex(a1.userId, ref).images).toHaveLength(1);
  });

  it("rejects unsupported files and enforces limits without storing anything", () => {
    const limits = { ...DEFAULT_LIMITS, brainImages: 2, brainImageBytes: 3000 };
    const { store, sql, a1, ref } = setup(limits);
    const svg = new TextEncoder().encode("<svg/>");
    expect(code(() => store.createImage(a1, ref, { title: "svg", data: svg }))).toBe("unsupported_image");
    expect(code(() => store.createImage(a1, ref, { title: "big", data: png(DEFAULT_LIMITS.imageBytes + 1) }))).toBe("limit_exceeded");
    store.createImage(a1, ref, { title: "one", data: png(1000) });
    expect(code(() => store.createImage(a1, ref, { title: "two", data: png(2500) }))).toBe("limit_exceeded"); // total bytes
    store.createImage(a1, ref, { title: "two", data: png(1000) });
    expect(code(() => store.createImage(a1, ref, { title: "three", data: png(100) }))).toBe("limit_exceeded"); // count
    expect(sql.all(`SELECT COUNT(*) AS n FROM images`)[0]).toEqual({ n: 2 });
    expect(sql.all(`SELECT COUNT(*) AS n FROM image_chunks`)[0]).toEqual({ n: 2 });
  });

  it("hides images from other users and deletes them on close", () => {
    const { store, sql, a1, b, ref } = setup();
    const id = (store.createImage(a1, ref, { title: "x", data: PNG_1X1 }).image as { id: string }).id;
    expect(code(() => store.readImage(b.userId, ref, id))).toBe("forbidden");
    const closed = store.closeBrain(a1, ref, true);
    expect(closed.export!.images).toEqual([expect.objectContaining({ id, title: "x", mimeType: "image/png" })]);
    expect(sql.all(`SELECT COUNT(*) AS n FROM image_chunks`)[0]).toEqual({ n: 0 });
    expect(sql.all(`SELECT COUNT(*) AS n FROM images`)[0]).toEqual({ n: 0 });
  });

  it("uses an upload link once, keeps it after a rejected file, and expires it", () => {
    let now = 1_000_000;
    const { store, a1, ref } = setup(DEFAULT_LIMITS, () => now);
    store.createUploadLink(a1, ref, "hash-1", { title: "Diagram" });
    expect(code(() => store.uploadWithLink("hash-1", new TextEncoder().encode("<svg/>")))).toBe("unsupported_image");
    const result = store.uploadWithLink("hash-1", PNG_1X1);
    expect(result.reference).toBe(ref);
    expect(result.image).toMatchObject({ title: "Diagram", width: 1, height: 1 });
    expect(code(() => store.uploadWithLink("hash-1", PNG_1X1))).toBe("not_found");

    store.createUploadLink(a1, ref, "hash-2", { title: "Late" });
    now += IMAGE_LINK_TTL_MS + 1;
    expect(code(() => store.uploadWithLink("hash-2", PNG_1X1))).toBe("not_found");
  });
});

describe("API key image links", () => {
  async function fixture() {
    let clock = Date.parse("2026-06-01T12:00:00Z");
    const t = testInstance({}, { now: () => clock });
    await t.ready();
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const actor = { userId, clientId: "fixture" };
    const { reference, project } = t.store.createBrain(actor, { project: "Sketches" });
    const { image } = t.store.createImage(actor, reference, { title: "Pixel", data: PNG_1X1 });
    if ("deleted" in image) throw new Error("Expected a live image for the transfer checks.");
    const links = async (lifetime?: string) => {
      const { key, summary } = await t.apiKeys.create(userId, { name: "Artist", access: "write", projects: [project.token], lifetime });
      const { client, call } = await connect(t.fetch, key);
      const download = await call("read_image", { reference, image_id: image.id, as: "url" });
      const upload = await call("create_image_upload", { reference, title: "Draft" });
      await client.close();
      return { download: download.body, upload: upload.body, id: summary.id };
    };
    const put = (url: string) => t.fetch(url, { method: "PUT", body: PNG_1X1 });
    return { ...t, userId, image, reference, links, put, advance: (ms: number) => (clock += ms) };
  }

  it("caps both links at the remaining key lifetime and checks the cutoff at upload", async () => {
    const t = await fixture();
    const { key } = await t.apiKeys.create(t.userId, { name: "Temporary", access: "write", lifetime: "1h" });
    const { call, client } = await connect(t.fetch, key);
    t.advance(3_599_000);
    const reference = t.reference;
    const upload = (await call("create_image_upload", { reference, title: "Draft" })).body;
    const download = (await call("read_image", { reference, image_id: t.image.id, as: "url" })).body;
    expect(download.expiresAt).toBe("2026-06-01T13:00:00.000Z");
    expect(upload.expiresAt).toBe(download.expiresAt);
    expect((await t.fetch(download.downloadUrl)).status).toBe(200);
    t.advance(1000);
    expect((await t.fetch(download.downloadUrl)).status).toBe(404);
    expect((await t.put(upload.uploadUrl)).status).toBe(404);
    expect(t.store.getIndex(t.userId, reference).images).toEqual([t.image]);
    expect((await t.fetch(t.image.url)).status).toBe(200);
    await client.close();
  });

  it("retires private links for just the revoked key and refuses a late creation", async () => {
    const t = await fixture();
    const ended = await t.links("1h");
    const other = await t.links();
    expect(ended.upload.expiresAt).toBe("2026-06-01T12:15:00.000Z");
    expect(t.apiKeys.revoke(t.userId, ended.id)).toBe(true);
    expect((await t.put(ended.upload.uploadUrl)).status).toBe(404);
    expect((await t.fetch(ended.download.downloadUrl)).status).toBe(404);
    const actor = { userId: t.userId, clientId: "apikey:" + ended.id };
    expect(code(() => t.store.createUploadLink(actor, t.reference, "late", { title: "Late" }))).toBe("forbidden");
    expect(code(() => t.store.createDownloadLink(actor, t.reference, t.image.id, "later"))).toBe("forbidden");
    expect((await t.fetch(t.image.url)).status).toBe(200);
    expect((await t.fetch(other.download.downloadUrl)).status).toBe(200);
    expect((await t.put(other.upload.uploadUrl)).status).toBe(201);
    expect((await t.put(other.upload.uploadUrl)).status).toBe(404);
  });

  it("preserves the scope of a read-only key while allowing image downloads", async () => {
    const t = await fixture();
    const token = t.store.getIndex(t.userId, t.reference).project.token;
    const { summary } = await t.apiKeys.create(t.userId, { name: "Viewer", access: "read", projects: [token] });
    const actor = { userId: t.userId, clientId: "apikey:" + summary.id };
    expect(code(() => t.store.createUploadLink(actor, t.reference, "upload", { title: "Test" }))).toBe("forbidden");
    t.store.createDownloadLink(actor, t.reference, t.image.id, "download");
    expect(t.store.downloadWithLink("download").image).toEqual(t.image);
    const owner = { userId: t.userId, clientId: "fixture" };
    const other = t.store.createBrain(owner, { project: "Private" }).reference;
    const image = t.store.createImage(owner, other, { title: "Hidden", data: PNG_1X1 }).image;
    expect(code(() => t.store.createDownloadLink(actor, other, image.id, "hidden"))).toBe("forbidden");
    expect(t.sql.all("SELECT kind FROM image_links")).toEqual([{ kind: "download" }]);
  });
});

describe("images over MCP and HTTP", () => {
  async function agent(fetchDeps?: Parameters<typeof testInstance>[1]) {
    const t = testInstance({}, fetchDeps);
    const { access_token } = await signIn(t.fetch, "Agent A");
    const { client, call } = await connect(t.fetch, access_token);
    const ref = (await call("create_brain", { project: "Images" })).body.reference as string;
    return { t, client, call, ref };
  }

  it("skips idempotency for an ordinary upload and keeps keyed replay and conflict checks", async () => {
    const { t, client, call, ref } = await agent();
    const idempotent = vi.spyOn(t.store, "idempotent");
    const input = { reference: ref, title: "Diagram", data_base64: bytesToBase64(PNG_1X1) };
    try {
      const ordinary = await call("upload_image", input);
      expect(ordinary.isError).toBe(false);
      expect(idempotent).not.toHaveBeenCalled();
      const keyed = { ...input, idempotency_key: "diagram-upload" };
      const created = await call("upload_image", keyed);
      expect(created.isError).toBe(false);
      expect(created.body.image.id).not.toBe(ordinary.body.image.id);
      const retry = await call("upload_image", keyed);
      expect(retry.body).toMatchObject({ replayed: true, image: created.body.image });
      const changed = await call("upload_image", { ...keyed, data_base64: bytesToBase64(png(1000)) });
      expect(changed.body.error.code).toBe("idempotency_mismatch");
      expect(idempotent).toHaveBeenCalledTimes(3);
      expect((await call("read_index", { reference: ref })).body.images).toHaveLength(2);
    } finally {
      idempotent.mockRestore();
      await client.close();
    }
  });

  it("uploads inline base64 and returns the picture from read_image", async () => {
    const { client, call, ref } = await agent();
    const up = await call("upload_image", { reference: ref, title: "Pixel", description: "A single pixel", data_base64: bytesToBase64(PNG_1X1) });
    expect(up.isError).toBe(false);
    const id = up.body.image.id as string;

    const index = await call("read_index", { reference: ref });
    expect(index.body.images).toEqual([expect.objectContaining({ id, title: "Pixel", mimeType: "image/png", width: 1, height: 1 })]);

    const result = (await client.callTool({ name: "read_image", arguments: { reference: ref, image_id: id } })) as {
      content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
    };
    const picture = result.content.find((c) => c.type === "image") as { data: string; mimeType: string };
    expect(picture.mimeType).toBe("image/png");
    expect(base64ToBytes(picture.data)).toEqual(PNG_1X1);

    const both = await call("upload_image", { reference: ref, title: "x" });
    expect(both.isError).toBe(true);
    const svg = await call("upload_image", { reference: ref, title: "x", data_base64: bytesToBase64(new TextEncoder().encode("<svg/>")) });
    expect(svg.body.error.code).toBe("unsupported_image");
  });

  it("uploads through a one-time link and downloads through a short-lived link", async () => {
    const { t, call, ref } = await agent();
    const link = await call("create_image_upload", { reference: ref, title: "Architecture", description: "Request flow" });
    expect(link.body.uploadUrl).toMatch(new RegExp(`^${BASE}/images/upload/`));

    const put = await t.fetch(link.body.uploadUrl, { method: "PUT", body: PNG_1X1 });
    expect(put.status).toBe(201);
    const uploaded = (await put.json()) as { image: { id: string; title: string }; reference: string };
    expect(uploaded).toMatchObject({ reference: ref, image: { title: "Architecture" } });
    expect((await t.fetch(link.body.uploadUrl, { method: "PUT", body: PNG_1X1 })).status).toBe(404);

    const tooBig = await call("create_image_upload", { reference: ref, title: "Big" });
    const big = await t.fetch(tooBig.body.uploadUrl, { method: "PUT", body: png(DEFAULT_LIMITS.imageBytes + 10) });
    expect(big.status).toBe(413);

    const dl = await call("read_image", { reference: ref, image_id: uploaded.image.id, as: "url" });
    const res = await t.fetch(dl.body.downloadUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG_1X1);
    expect((await t.fetch(`${BASE}/images/download/not-a-token`)).status).toBe(404);
  });

  it("replays a completed URL upload without going back to a one-use file link", async () => {
    const files = vi.fn().mockResolvedValueOnce(new Response(PNG_1X1)).mockImplementation(async () => new Response(null, { status: 410 }));
    const { t, call, client, ref } = await agent({ fetch: files });
    const request = { reference: ref, title: "First visit", source_url: "https://files.example/one-use", idempotency_key: "visit" };
    try {
      const first = await call("upload_image", request);
      expect(first.isError).toBe(false);
      const retry = await call("upload_image", request);
      expect(retry.body).toEqual({ ...first.body, replayed: true });
      expect(files).toHaveBeenCalledTimes(1);
      const index = (await call("read_index", { reference: ref })).body;
      expect(index.images).toHaveLength(1);
      expect(index.cursor).toBe(first.body.cursor);
      expect(JSON.stringify(t.sql.all("SELECT * FROM idempotency"))).not.toContain("files.example");
      await call("close_brain", { reference: ref, export: false });
      expect((await call("upload_image", request)).body.error.code).toBe("brain_closed");
      expect(files).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });

  it("rejects changed URL uploads before downloading a different file or reusing the key in another task", async () => {
    const files = vi.fn(async () => new Response(PNG_1X1));
    const { call, client, ref } = await agent({ fetch: files });
    try {
      const second = (await call("create_brain", { project: "Other" })).body;
      const request = { reference: ref, title: "Survey", source_url: "https://files.example/survey", idempotency_key: "scope" };
      expect((await call("upload_image", request)).isError).toBe(false);
      for (const changed of [{ title: "Another" }, { source_url: "https://files.example/new" }, { reference: second.reference }]) {
        const retry = await call("upload_image", { ...request, ...changed });
        expect(retry.body.error.code).toBe("idempotency_mismatch");
      }
      expect(files).toHaveBeenCalledTimes(1);
      expect((await call("read_index", { reference: second.reference })).body.images).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("retries a failed URL upload and downloads anew once its saved response expires", async () => {
    const now = 1_800_000_000_000;
    let calls = 0;
    const { t, call, client, ref } = await agent({
      now: () => now,
      fetch: async () => ++calls === 1 ? new Response(null, { status: 503 }) : new Response(PNG_1X1),
    });
    const input = { reference: ref, title: "Field map", source_url: "https://files.example/map", idempotency_key: "map" };
    try {
      expect((await call("upload_image", input)).body.error.code).toBe("invalid_request");
      expect(t.sql.all("SELECT * FROM idempotency")).toHaveLength(0);
      const saved = await call("upload_image", input);
      expect(saved.isError).toBe(false);
      // Age only the retry record. Keep the test agent's access token valid.
      t.sql.run("UPDATE idempotency SET created_at = ? WHERE key = 'map'", now - 24 * 60 * 60 * 1000 - 1);
      const fresh = await call("upload_image", input);
      expect(fresh.body.image.id).not.toBe(saved.body.image.id);
      expect(calls).toBe(3);
      expect((await call("upload_image", input)).body).toEqual({ ...fresh.body, replayed: true });
      expect(calls).toBe(3);
      const unkeyed = { reference: ref, title: input.title, source_url: input.source_url };
      expect((await call("upload_image", unkeyed)).isError).toBe(false);
      expect((await call("upload_image", unkeyed)).isError).toBe(false);
      expect(calls).toBe(5);
    } finally {
      await client.close();
    }
  });

  it.each([200, 410])("rechecks a competing URL upload when the slower fetch returns %i", async (status) => {
    let fetched!: () => void;
    const started = new Promise<void>((resolve) => { fetched = resolve; });
    let finish!: (res: Response) => void;
    const slow = new Promise<Response>((resolve) => { finish = resolve; });
    let calls = 0;
    const { call, client, ref } = await agent({ fetch: async () => {
      if (++calls > 1) return new Response(PNG_1X1);
      fetched();
      return slow;
    } });
    const input = { reference: ref, title: "Tree", source_url: "https://files.example/tree", idempotency_key: "tree" };
    try {
      const pending = call("upload_image", input);
      await started;
      const saved = await call("upload_image", input);
      expect(saved.isError).toBe(false);
      finish(new Response(status === 200 ? png(100) : null, { status }));
      expect((await pending).body).toEqual({ ...saved.body, replayed: true });
      const index = (await call("read_index", { reference: ref })).body;
      expect(index.images).toHaveLength(1);
      expect(index.cursor).toBe(saved.body.cursor);
    } finally {
      finish(new Response(null, { status: 500 }));
      await client.close();
    }
  });

  it("downloads from a public https source_url and refuses private hosts", async () => {
    const fetched: string[] = [];
    const { call, ref } = await agent({
      fetch: async (url) => {
        fetched.push(url);
        if (url === "https://files.example/redirect") return new Response(null, { status: 302, headers: { location: "https://cdn.example/pixel.png" } });
        if (url === "https://cdn.example/pixel.png") return new Response(PNG_1X1, { headers: { "content-type": "image/png" } });
        return new Response("nope", { status: 404 });
      },
    });
    const ok = await call("upload_image", { reference: ref, title: "Remote", source_url: "https://files.example/redirect" });
    expect(ok.isError).toBe(false);
    expect(ok.body.image).toMatchObject({ mimeType: "image/png" });
    expect(fetched).toContain("https://cdn.example/pixel.png");

    for (const url of ["http://cdn.example/pixel.png", "https://127.0.0.1/x.png", "https://localhost/x.png"]) {
      const bad = await call("upload_image", { reference: ref, title: "Bad", source_url: url });
      expect(bad.body.error.code).toBe("invalid_request");
    }
  });

  it("shows images on the website only to the signed-in owner", async () => {
    const { t, call, ref } = await agent();
    const id = (await call("upload_image", { reference: ref, title: "Pixel", data_base64: bytesToBase64(PNG_1X1) })).body.image.id as string;
    await call("create_document", { reference: ref, title: "Overview", markdown: `See ![the pixel](image:${id}).` });
    const [project, brain] = ref.slice("agentBrain:".length).split(".");
    const raw = `${BASE}/brains/${project}/${brain}/images/${id}/raw`;

    const anonymous = await t.fetch(raw, { redirect: "manual" });
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("content-type") ?? "").not.toContain("image");

    const login = await t.fetch(`${BASE}/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
      body: new URLSearchParams({ email: OWNER.email, password: OWNER.password, next: "/" }).toString(),
      redirect: "manual",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const brainPage = await (await t.fetch(`${BASE}/brains/${project}/${brain}`, { headers: { cookie } })).text();
    expect(brainPage).toContain(`/images/${id}/raw`);
    const docId = (await call("read_index", { reference: ref })).body.documents[0].id;
    const docPage = await (await t.fetch(`${BASE}/brains/${project}/${brain}/documents/${docId}`, { headers: { cookie } })).text();
    expect(docPage).toContain(`<img src="/brains/${project}/${brain}/images/${id}/raw" alt="the pixel"`);
    const imagePage = await t.fetch(`${BASE}/brains/${project}/${brain}/images/${id}`, { headers: { cookie } });
    expect(imagePage.status).toBe(200);
    const bytes = await t.fetch(raw, { headers: { cookie } });
    expect(bytes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await bytes.arrayBuffer())).toEqual(PNG_1X1);
  });
});

describe("public image links", () => {
  it("replaces just one public URL, keeping the ID, private transfer and existing Markdown intact", async () => {
    const t = testInstance();
    const { access_token } = await signIn(t.fetch, "Owner");
    const { call, client } = await connect(t.fetch, access_token);
    const { reference } = (await call("create_brain", { project: "Survey" })).body;
    const upload = { reference, title: "Pixel", description: "Test print", data_base64: bytesToBase64(PNG_1X1), idempotency_key: "pixel" };
    const { image } = (await call("upload_image", upload)).body;
    const sibling = (await call("upload_image", { ...upload, title: "Other", idempotency_key: "other" })).body.image;
    const markdown = imageReference(image.id, image.title);
    const { document, cursor } = (await call("create_document", { reference, title: "Report", markdown })).body;
    const target = { reference, image_id: image.id };
    const transfer = (await call("read_image", { ...target, as: "url" })).body.downloadUrl;
    const args = { ...target, base_revision: 1, idempotency_key: "replace-1" };
    const changed = await call("rotate_image_url", args);
    expect(changed.isError).toBe(false);
    const { url, updatedAt } = changed.body.image;
    expect(changed.body.image).toEqual({ ...image, revision: 2, url, updatedAt });
    expect(url).not.toBe(image.url);
    expect(url).toMatch(new RegExp(`^${BASE}/i/[0-9a-z]{26}\\.png$`));
    expect((await t.fetch(image.url)).status).toBe(404);
    const response = await t.fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG_1X1);
    expect(new Uint8Array(await (await t.fetch(transfer)).arrayBuffer())).toEqual(PNG_1X1);
    expect((await t.fetch(sibling.url)).status).toBe(200);
    const index = (await call("read_index", { reference })).body;
    expect(index).toMatchObject({ images: [changed.body.image, sibling], cursor: changed.body.cursor });
    expect((await call("read_documents", { reference, document_ids: [document.id] })).body.documents[0]).toMatchObject({ markdown, revision: 1 });
    expect((await call("read_image", { ...target, as: "url" })).body.image.url).toBe(url);
    const events = (await call("get_changes", { reference, cursor })).body.events;
    expect(events).toMatchObject([{ type: "image.updated", imageId: image.id, revision: 2 }]);
    expect(JSON.stringify(events)).not.toContain("/i/");
    expect((await call("rotate_image_url", args)).body).toEqual({ ...changed.body, replayed: true });
    expect((await call("rotate_image_url", { ...args, image_id: sibling.id })).body.error.code).toBe("idempotency_mismatch");
    expect((await call("read_index", { reference })).body).toEqual(index);
    const stale = await call("rotate_image_url", { ...target, base_revision: 1 });
    expect(stale.body.error).toMatchObject({ code: "conflict", current: { url, revision: 2 }, message: expect.stringMatching(/review/i) });
    const next = await call("rotate_image_url", { ...target, base_revision: 2 });
    expect(next.body.image.url).not.toBe(url);
    expect(next.body.image.url).not.toBe(image.url);
    // Retry receipts stay historical. Neither a retry nor an ordinary edit can reactivate the old address.
    expect((await call("upload_image", upload)).body.replayed).toBe(true);
    expect((await call("rotate_image_url", args)).body.replayed).toBe(true);
    const edit = await call("update_image", { ...target, base_revision: 3, title: "Final" });
    expect(edit.body.image).toMatchObject({ revision: 4, url: next.body.image.url });
    expect((await t.fetch(url)).status).toBe(404);
    expect((await t.fetch(image.url)).status).toBe(404);
    const close = (await call("close_brain", { reference, export: true })).body;
    expect(close.export.images[0]).toMatchObject({ url: next.body.image.url, id: image.id });
    expect((await t.fetch(next.body.image.url)).status).toBe(404);
    expect((await call("rotate_image_url", args)).body.error.code).toBe("brain_closed");
    await client.close();
  });

  it("checks the writer and project on every call including a replay and rejects competing changes", async () => {
    const t = testInstance();
    await t.ready();
    const userId = t.store.findUserByEmail(OWNER.email)!.id;
    const actor = { userId, clientId: "fixture" };
    const { reference, project } = t.store.createBrain(actor, { project: "Art" });
    const other = t.store.createBrain(actor, { project: "Other" });
    const { image } = t.store.createImage(actor, reference, { title: "Pixel", data: PNG_1X1 });
    const grant = async (name: string, access: "read" | "write", token: string) => {
      const { key } = await t.apiKeys.create(userId, { name, access, projects: [token] });
      return connect(t.fetch, key);
    };
    const a = await grant("A", "write", project.token);
    const b = await grant("B", "write", project.token);
    const reader = await grant("R", "read", project.token);
    const limited = await grant("L", "write", other.project.token);
    const args = { reference, image_id: image.id, base_revision: 1 };
    const edits = await Promise.all([a, b].map(({ call }, i) => call("rotate_image_url", { ...args, idempotency_key: "change-" + i })));
    expect(edits.filter(r => r.isError)).toHaveLength(1);
    expect(edits.find(r => r.isError)?.body.error.code).toBe("conflict");
    const winner = edits.findIndex(r => !r.isError);
    const url = edits[winner]!.body.image.url;
    for (const { call } of [reader, limited]) {
      await expect(call("rotate_image_url", { ...args, idempotency_key: "change-" + winner })).rejects.toMatchObject({ code: 403 });
      await expect(call("rotate_image_url", { ...args, base_revision: 2 })).rejects.toMatchObject({ code: 403 });
    }
    expect((await t.fetch(url)).status).toBe(200);
    await a.call("delete_image", { ...args, base_revision: 2 });
    expect((await b.call("rotate_image_url", { ...args, base_revision: 3 })).body.error.code).toBe("not_found");
    expect((await t.fetch(url)).status).toBe(404);
    await Promise.all([a, b, reader, limited].map(connection => connection.client.close()));
  });

  it("checks ownership and keeps the original token on rollback, without moving image chunks", () => {
    const { sql, store, a1, b, ref } = setup();
    const { image } = store.createImage(a1, ref, { title: "Chart", data: png(2_500_000) });
    const input = { id: image.id, baseRevision: 1 };
    const before = store.getIndex(a1.userId, ref);
    const other = store.createBrain(a1, { project: "Sibling" });
    expect(code(() => store.rotateImageUrl(b, ref, input))).toBe("forbidden");
    expect(code(() => store.rotateImageUrl(a1, other.reference, input))).toBe("not_found");
    sql.run(`CREATE TEMP TRIGGER stop_rotation BEFORE INSERT ON events WHEN NEW.type = 'image.updated'
      BEGIN SELECT RAISE(ABORT, 'event failed'); END`);
    expect(() => store.rotateImageUrl(a1, ref, input)).toThrow("event failed");
    expect(store.getIndex(a1.userId, ref)).toEqual(before);
    sql.run("DROP TRIGGER stop_rotation");
    const reads = vi.spyOn(sql, "all");
    const writes = vi.spyOn(sql, "run");
    const result = store.rotateImageUrl(a1, ref, input);
    const statements = [...reads.mock.calls, ...writes.mock.calls].map(([query]) => query);
    reads.mockRestore();
    writes.mockRestore();
    expect(statements.join("\n")).not.toContain("image_chunks");
    expect(result.image).toMatchObject({ revision: 2, bytes: 2_500_000 });
    expect(Buffer.from(store.readImage(a1.userId, ref, image.id).data).equals(png(2_500_000))).toBe(true);
  });

  it("serves each image at its own unguessable public URL until it is deleted", async () => {
    const t = testInstance();
    const { access_token } = await signIn(t.fetch, "Agent A");
    const { call } = await connect(t.fetch, access_token);
    const ref = (await call("create_brain", { project: "Images" })).body.reference as string;
    const up = await call("upload_image", { reference: ref, title: "Pixel", data_base64: bytesToBase64(PNG_1X1) });
    const image = up.body.image as { id: string; url: string; revision: number };
    expect(image.url).toMatch(new RegExp(`^${BASE}/i/[0-9a-z]{26}\\.png$`));
    const [project, brain] = ref.slice("agentBrain:".length).split(".");
    for (const id of [project!, brain!, image.id]) expect(image.url).not.toContain(id);

    // No cookie, no token: anyone with the link can view it.
    const res = await t.fetch(image.url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG_1X1);

    // The same URL is reported everywhere the agent sees the image.
    expect((await call("read_index", { reference: ref })).body.images[0].url).toBe(image.url);
    const link = await call("create_image_upload", { reference: ref, title: "Second" });
    const put = (await (await t.fetch(link.body.uploadUrl, { method: "PUT", body: PNG_1X1 })).json()) as { image: { url: string } };
    expect(put.image.url).toMatch(/\/i\/[0-9a-z]{26}\.png$/);
    expect(put.image.url).not.toBe(image.url);

    expect((await t.fetch(`${BASE}/i/0000000000000000000000000a.png`)).status).toBe(404);
    expect((await t.fetch(`${BASE}/i/not-a-token`)).status).toBe(404);
    await call("delete_image", { reference: ref, image_id: image.id, base_revision: image.revision });
    expect((await t.fetch(image.url)).status).toBe(404);
    await call("close_brain", { reference: ref, export: false });
    expect((await t.fetch(put.image.url)).status).toBe(404);
  });

  it("gives images stored before the migration a public link", () => {
    const sql = openSqlite(":memory:");
    migrate(sql);
    const store = new BrainStore(sql, DEFAULT_LIMITS, Date.now, "https://brain.test");
    const user = store.upsertUser("a@example.com", "x");
    const actor: Actor = { userId: user, clientId: "c" };
    const ref = store.createBrain(actor, { project: "P" }).reference;
    const id = (store.createImage(actor, ref, { title: "Old", data: PNG_1X1 }).image as { id: string }).id;
    // Simulate a row from before the column existed, then re-run the backfill statement.
    sql.run(`UPDATE images SET public_token = NULL`);
    sql.run(`UPDATE images SET public_token = lower(hex(randomblob(16))) WHERE public_token IS NULL`);
    const url = store.getIndex(user, ref).images.find((i) => i.id === id)!.url;
    expect(url).toMatch(/^https:\/\/brain\.test\/i\/[0-9a-f]{32}\.png$/);
    expect(store.publicImage(url.split("/i/")[1]!.replace(".png", "")).data).toEqual(PNG_1X1);
  });
});

describe("markdown image references", () => {
  it("renders the copyable example as a single picture even when the title contains Markdown", () => {
    const { store, a1, ref } = setup();
    const imageBase = "/brains/p/b/images";
    const names = [
      "Draft [v2", "Field ] notes", "North \\", "View [evening]", "C:\\[Users]\\fern", "Lake\\\\camp",
      "Line\n\r\nnotes", "Orchard `[East]` 🍏", "Map ](https://example.invalid/map.png) ![Trail", "Plain title",
      'Text </textarea> "Map & track" <field>', "山 [trail] ’24", "Board\tand\u2028batten",
      "\\".repeat(200), "]".repeat(200), "[".repeat(200),
    ];
    for (const title of names) {
      const { image } = store.createImage(a1, ref, { title, data: PNG_1X1 });
      const brain = store.getIndex(a1.userId, ref);
      const picture = brain.images.find((item) => item.id === image.id)!;
      expect(picture.title).toBe(title);
      const page = imagePage(OWNER, brain, picture);
      const code = imageReference(image.id, title);
      expect(page).toContain(`id="image-markdown">${escapeHtml(code)}</textarea>`);
      expect(code).not.toMatch(/[\r\n\t\u2028\u2029]/);
      if (title === "Plain title") expect(code).toBe(`![Plain title](image:${image.id})`);
      const html = renderMarkdown(code, { imageBase });
      const url = `${imageBase}/${image.id}`;
      const alt = escapeHtml(title.replace(/[\r\n\t\u2028\u2029]+/g, " "));
      expect(html.trim(), title).toBe(`<p><a class="brain-image" href="${url}"><img src="${url}/raw" alt="${alt}" loading="lazy"></a></p>`);
    }
  });

  it("renders image:<id> from the brain and nothing without a base", () => {
    const html = renderMarkdown("![diagram](image:0123456789abcdef)", { imageBase: "/brains/p/b/images" });
    expect(html).toContain('<a class="brain-image" href="/brains/p/b/images/0123456789abcdef"><img src="/brains/p/b/images/0123456789abcdef/raw" alt="diagram"');
    expect(renderMarkdown("![diagram](image:0123456789abcdef)")).not.toContain("<img");
    expect(renderMarkdown("![x](image:../../etc)", { imageBase: "/b" })).not.toContain("<img");
    const path = renderMarkdown('![C:\\prints\\A & B](image:0123456789ABCDEF "Print")', { imageBase: "/b" });
    expect(path).toContain('src="/b/0123456789abcdef/raw" alt="C:\\prints\\A &amp; B" title="Print"');
  });
});
