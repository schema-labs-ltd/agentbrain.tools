/** Exercise the real HTTP clients on either side of a database upgrade. */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { newOpaqueId } from "../src/core/ids.js";
import { runDockerCheck } from "./ci-reports.js";
import { owner, project, target } from "./compose.js";
import { connect, temporaryKey, temporarySignIn, testPicture, withCleanup, type Owner, type Target } from "./test-client.js";

export async function checkUpgrade(server: Target, credentials: Owner, replaceServer: () => void) {
  const { base, fetch } = server;
  const publishedNotes = async (previous: boolean) => {
    const res = await fetch(base + "/whats-new", { redirect: "manual" });
    // A local upgrade can start from an image that predates the page.
    if (previous && res.status === 404) return new Set<string>();
    assert.equal(res.status, 200, "Could not check What’s new.");
    const html = await res.text();
    const ids = new Set<string>();
    for (const match of html.matchAll(/<article\b[^>]*?\sid="([a-z0-9-]+)"/g)) {
      const id = match[1]!;
      if (!previous) assert(!ids.has(id), `Duplicate release target /whats-new#${id}`);
      assert(html.includes(`href="/whats-new#${id}"`), `Missing release link /whats-new#${id}`);
      ids.add(id);
    }
    assert(ids.size > 0, "Expected public release notes.");
    return ids;
  };
  const form = async (path: string, fields: Record<string, string>, status: number, cookie = "") => {
    const res = await fetch(base + path, {
      method: "POST", headers: { origin: base, cookie }, body: new URLSearchParams(fields), redirect: "manual",
    });
    assert.equal(res.status, status, `${path} returned ${res.status}`);
    return res;
  };

  await withCleanup(async (defer) => {
    const grant = await temporarySignIn(server, "Upgrade test", credentials, defer);
    const agent = await connect(server, grant.access_token);
    defer(() => agent.client.close());
    const { cookie, key } = await temporaryKey(server, credentials, defer, { name: "Upgrade check", access: "write" });
    const second = await connect(server, key);
    defer(() => second.client.close());

    const name = `Upgrade ${process.env.GITHUB_RUN_ID ?? "local"}-${newOpaqueId()}`;
    const brain = await agent.call("create_brain", { project: name, title: "Upgrade" });
    const reference: string = brain.body.reference;
    assert(reference, "Could not create the test brain.");
    let closed = false;
    defer(async () => {
      if (!closed) await agent.call("close_brain", { reference, export: true });
    });
    const create = { reference, title: "Notes", markdown: "First ✓", idempotency_key: newOpaqueId() };
    const doc = await second.call("create_document", create);
    const document_id = doc.body.document.id;
    const edit = await agent.call("replace_document", { reference, document_id, base_revision: 1, markdown: "Two **before**" });
    assert.equal(edit.body.document.revision, 2);
    const picture = testPicture();
    const link = await agent.call("create_image_upload", { reference, title: "Two chunks" });
    const uploaded = await fetch(link.body.uploadUrl, { method: "PUT", body: picture });
    assert.equal(uploaded.status, 201);
    const { image } = await uploaded.json() as { image: { id: string; url: string } };
    const assignment = { reference, title: "Check the notes", to: "Reviewer", details: "Compare **both versions** ✓", deliver_to: "Notes" };
    const prepareRequest = async (): Promise<string> => {
      const made = await agent.call("create_request", assignment);
      const id = made.body.request?.id;
      assert(typeof id === "string" && id && made.body.request.revision === 1, "Could not create an upgrade request.");
      const accepted = await second.call("update_request", { reference, request_id: id, base_revision: 1, status: "accepted" });
      assert(accepted.body.request?.revision === 2 && accepted.body.request.status === "accepted", "Could not accept the upgrade request.");
      return id;
    };
    // A manual upgrade can start on an image from before requests. The new image must support them.
    const supportsRequests = (await agent.client.listTools()).tools.some((tool) => tool.name === "create_request");
    const priorRequest = supportsRequests ? await prepareRequest() : undefined;
    const { cursor } = (await agent.call("read_index", { reference })).body;
    const path = "/brains/" + reference.slice("agentBrain:".length).replace(".", "/") + "/documents/" + document_id;
    const page = async () => {
      const res = await fetch(base + path, { headers: { cookie }, redirect: "manual" });
      assert.equal(res.status, 200, "Website session was lost.");
      return res.text();
    };
    assert((await page()).includes("Two <strong>before</strong>"));

    const before = await publishedNotes(true);
    replaceServer();
    const after = await publishedNotes(false);
    for (const id of before) assert(after.has(id), `Lost published link /whats-new#${id}`);
    // The date alone cannot order several releases on one day. Sets preserve page order.
    let reachedPublished = false;
    for (const id of after) {
      if (before.has(id)) reachedPublished = true;
      else assert(!reachedPublished, `Put /whats-new#${id} before the previously published updates.`);
    }

    // A retry must return the original response, even though the document has since been edited.
    const retry = await second.call("create_document", create);
    assert(!retry.isError && isDeepStrictEqual(retry.body, { ...doc.body, replayed: true }), "The saved document retry was lost or changed.");
    const index = (await agent.call("read_index", { reference })).body;
    assert.equal(index.cursor, cursor);
    assert.equal(index.documents.length, 1);
    assert.equal(index.images[0]?.id, image.id);
    const read = await second.call("read_documents", { reference, document_ids: [document_id] });
    assert.equal(read.body.documents[0]?.markdown, "Two **before**");
    const history = await agent.call("document_history", { reference, document_id, revision: 1 });
    assert.equal(history.body.markdown, "First ✓", "The older revision was lost.");
    assert((await page()).includes("Two <strong>before</strong>"));
    const download = await fetch(image.url);
    assert(download.ok && Buffer.from(await download.arrayBuffer()).equals(picture), "Image bytes changed during upgrade.");

    const updated = await agent.call("replace_document", { reference, document_id, base_revision: 2, markdown: "Three **after**" });
    assert.equal(updated.body.document.revision, 3);
    assert((await page()).includes("Three <strong>after</strong>"));
    const changes = await second.call("get_changes", { reference, cursor });
    assert.equal(changes.body.events.length, 1);
    assert.equal(changes.body.events[0].revision, 3);

    const request_id = priorRequest ?? await prepareRequest();
    const readBack = await agent.call("read_requests", { reference, request_ids: [request_id] });
    const saved = readBack.body.requests?.[0];
    assert(saved?.id === request_id && saved.reference === reference && saved.status === "accepted" && saved.revision === 2 &&
      saved.to === assignment.to && saved.title === assignment.title && saved.details === assignment.details && saved.deliverTo === assignment.deliver_to,
      "The saved request was lost or changed.");
    const report = "Both versions checked ✓";
    const completed = await second.call("update_request", { reference, request_id, base_revision: 2, status: "done", result: report });
    assert(completed.body.request?.revision === 3 && completed.body.request.status === "done", "Could not complete the saved request.");
    const result = await agent.call("close_brain", { reference, export: true });
    closed = !result.isError;
    assert.equal(result.body.export.documents[0].markdown, "Three **after**");
    assert.equal(result.body.export.images[0].id, image.id);
    const exported = result.body.export.requests;
    assert(exported?.length === 1 && exported[0].id === request_id && exported[0].revision === 3 &&
      exported[0].status === "done" && exported[0].result === report && exported[0].details === assignment.details,
      "The completed request was lost from the export.");
    assert.equal((await fetch(image.url)).status, 404);

    const tokenResponse = await form("/token", {
      grant_type: "refresh_token", refresh_token: grant.refresh_token, client_id: grant.clientId, resource: base + "/mcp",
    }, 200);
    const rotated = await tokenResponse.json() as { access_token: string; refresh_token: string };
    assert(rotated.refresh_token && rotated.refresh_token !== grant.refresh_token, "Expected a rotated refresh token.");
    for (const token of [rotated.access_token, rotated.refresh_token]) {
      defer(async () => { await form("/revoke", { token, client_id: grant.clientId }, 200); });
    }
    const fresh = await connect(server, rotated.access_token);
    defer(() => fresh.client.close());
    const gone = await fresh.call("read_index", { reference });
    assert.equal(gone.body.error?.code, "brain_closed");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { compose, start } = project();
  await runDockerCheck("upgrade", compose, async () => {
    const first = start(process.argv[2] ?? "agentbrain:base");
    await checkUpgrade(target, owner, () => {
      assert.notEqual(start(process.argv[3] ?? "agentbrain:ci", true), first);
    });
    console.log("Upgrade passed: OAuth, API key, browser session, revisions, images, requests, saved retries, changes and export.");
  });
}
