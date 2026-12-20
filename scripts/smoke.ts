/**
 * End-to-end writes against an isolated server, or a dedicated API key project.
 * See docs/self-hosting.md for credentials, cleanup and the read-only canary.
 */
import { pathToFileURL } from "node:url";
import { newOpaqueId } from "../src/core/ids.js";
import { connect, liveTarget, temporarySignIn, withCleanup, type Defer, type Owner, type Target } from "./test-client.js";

const PROJECT = "Agent Brain smoke test";
const KEY_BRAIN_TITLE = "Smoke test (API key)";
const MERGED_TEXT = "# Findings\n- from A\n- from B\n";
type Call = Awaited<ReturnType<typeof connect>>["call"];
type Credentials = Owner | { apiKey: string };

async function required(call: Call, tool: string, args: Record<string, unknown>) {
  const result = await call(tool, args);
  if (result.isError) throw new Error(`${tool} failed: ${result.body.error?.code ?? "unexpected response"}`);
  return result.body;
}

async function ensureEmpty(call: Call, reference: string) {
  const index = await required(call, "read_index", { reference });
  if (index.documents.length || index.images.length || index.requests.length) {
    throw new Error("Smoke test brain is not empty. Inspect it before retrying. Existing records will not be cleared.");
  }
}

async function reusableBrain(call: Call): Promise<string> {
  const listed = await call("list_brains", { project: PROJECT });
  if (listed.isError && listed.body.error?.code !== "not_found") throw new Error("Cannot list the smoke test project.");
  const matches = listed.isError ? [] : listed.body.brains.filter((b: { title: string | null }) => b.title === KEY_BRAIN_TITLE);
  if (matches.length > 1) throw new Error("Multiple smoke test brains share the same title.");
  const brain = matches[0] ?? await required(call, "create_brain", { project: PROJECT, title: KEY_BRAIN_TITLE });
  await ensureEmpty(call, brain.reference);
  return brain.reference;
}

async function agent(target: Target, credentials: Credentials, name: string, defer: Defer) {
  const token = "apiKey" in credentials ? credentials.apiKey : (await temporarySignIn(target, name, credentials, defer)).access_token;
  const agent = await connect(target, token, name);
  defer(() => agent.client.close());
  return agent.call;
}

export async function runSmoke(target: Target, credentials: Credentials, log: (message: string) => void = () => {}) {
  const { base, fetch } = target;
  function check(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
    log(`ok - ${message}`);
  }

  const unauth = await fetch(base + "/mcp", { method: "POST", body: "{}" });
  check(unauth.status === 401 && unauth.headers.get("www-authenticate")?.includes("resource_metadata"), "unauthenticated MCP request is challenged");

  await withCleanup(async (defer) => {
    const a = await agent(target, credentials, "Smoke agent A", defer);
    const b = await agent(target, credentials, "Smoke agent B", defer);
    const reusable = "apiKey" in credentials;
    const project = `${PROJECT} ${process.env.GITHUB_RUN_ID ?? "local"}-${newOpaqueId()}`;
    const ref: string = reusable ? await reusableBrain(a) : (await required(a, "create_brain", { project, title: "Smoke test" })).reference;
    check(typeof ref === "string", "agent A has a test brain");

    let publicUrl: string | undefined;
    let complete = false;
    defer(async () => {
      if (reusable) {
        await ensureEmpty(b, ref);
        log("ok - the reusable brain is left empty");
      } else {
        const closed = await required(a, "close_brain", { reference: ref, export: true });
        check(closed.export?.reference === ref, "brain closed with an export");
        if (complete) {
          check(closed.export.documents.length === 1 && closed.export.documents[0].markdown === MERGED_TEXT, "the export contains both edits");
          check(closed.export.images.length === 2, "the export lists the images");
        }
        const gone = await b("read_index", { reference: ref });
        check(gone.body.error?.code === "brain_closed", "closed brain no longer serves content");
      }
      if (publicUrl) check((await fetch(publicUrl)).status === 404, "the deleted image's public URL stops working");
    });

    // Only delete IDs returned to this run, at the exact revision this run wrote.
    // A concurrent edit must produce a cleanup conflict, never a blind deletion.
    const trackImage = (image: { id: string; revision: number }) => {
      if (reusable) defer(async () => {
        await required(a, "delete_image", { reference: ref, image_id: image.id, base_revision: image.revision });
      });
    };
    const { document } = await required(a, "create_document", { reference: ref, title: "Findings", markdown: "# Findings\n" });
    const id = document.id;
    let revision = document.revision;
    if (reusable) defer(async () => {
      await required(a, "delete_document", { reference: ref, document_id: id, base_revision: revision });
    });
    const index = await required(b, "read_index", { reference: ref });
    check(index.documents[0]?.id === id, "agent B reads the index through the reference");
    const edit = await required(a, "replace_document", { reference: ref, document_id: id, base_revision: 1, markdown: "# Findings\n- from A\n" });
    revision = edit.document.revision;
    const stale = await b("replace_document", { reference: ref, document_id: id, base_revision: 1, markdown: "# Findings\n- from B\n" });
    check(stale.isError && stale.body.error.code === "conflict", "agent B's stale write is rejected");
    const merged = await required(b, "patch_document", {
      reference: ref, document_id: id, base_revision: 2, edits: [{ find: "- from A\n", replace: "- from A\n- from B\n" }],
    });
    revision = merged.document.revision;
    const read = await required(a, "read_documents", { reference: ref, document_ids: [id] });
    check(revision === 3 && read.documents[0].markdown === MERGED_TEXT, "both contributions are preserved");

    // Images: a multi-chunk upload through a one-time link, read back by the other agent.
    const picture = new Uint8Array(1_500_000);
    picture.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0, 0, 0, 0, 200]);
    for (let i = 24; i < picture.length; i++) picture[i] = (i * 31 + (i >>> 20)) & 0xff;
    const upload = await required(a, "create_image_upload", { reference: ref, title: "Smoke picture", description: "Synthetic PNG header with filler" });
    const put = await fetch(upload.uploadUrl, { method: "PUT", body: picture });
    if (put.status !== 201) throw new Error(`Upload failed: HTTP ${put.status}`);
    const uploaded = (await put.json()) as { image: { id: string; revision: number; width: number; height: number } };
    trackImage(uploaded.image);
    check(uploaded.image.width === 256 && uploaded.image.height === 200, "agent A uploads an image through a one-time link");
    const link = await required(b, "read_image", { reference: ref, image_id: uploaded.image.id, as: "url" });
    const download = await fetch(link.downloadUrl);
    check(download.ok && Buffer.from(await download.arrayBuffer()).equals(picture), "agent B downloads the identical image");
    const tiny = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const inline = await required(b, "upload_image", { reference: ref, title: "Pixel", data_base64: tiny });
    trackImage(inline.image);
    check(inline.image.mimeType === "image/png", "agent B uploads a small image inline");
    publicUrl = inline.image.url;
    const pub = await fetch(inline.image.url);
    check(pub.status === 200 && pub.headers.get("content-type") === "image/png", "the image's public URL works without signing in");
    const listed = await required(a, "read_index", { reference: ref });
    check(listed.images.length === 2, "the index lists both images");

    if (reusable) {
      // The scope check precedes lookup. Never aim a destructive probe at an existing brain.
      const unused = `agentBrain:${newOpaqueId()}.${newOpaqueId()}`;
      const refused = await a("close_brain", { reference: unused, export: true }).then(
        (r) => (r.isError ? JSON.stringify(r.body) : ""),
        (e: unknown) => String(e),
      );
      check(refused.includes("forbidden") && refused.includes("brain:close"), "an API key cannot close a brain");
    }
    complete = true;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { AGENTBRAIN_URL, AGENTBRAIN_API_KEY: apiKey, OWNER_EMAIL: email, OWNER_PASSWORD: password } = process.env;
  const base = (AGENTBRAIN_URL ?? "http://localhost:8787").replace(/\/+$/, "");
  const credentials = apiKey ? { apiKey } : email && password ? { email, password } : undefined;
  if (!credentials) throw new Error("Set AGENTBRAIN_API_KEY, or OWNER_EMAIL and OWNER_PASSWORD.");
  await runSmoke(liveTarget(base), credentials, console.log);
  console.log("Smoke test passed.");
}
