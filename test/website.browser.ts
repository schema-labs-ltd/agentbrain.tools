import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { strFromU8, unzipSync } from "fflate";
import { expect, type Locator, type Page } from "@playwright/test";
import { temporarySignIn, withCleanup } from "../scripts/test-client.js";
import { changeTypes, releaseNotes } from "../src/core/whats-new.js";
import { openDatabase } from "../src/node/sqlite.js";
import { withBrowserServer } from "./browser-server.js";
import { checkPage, signIn, test } from "./browser-fixture.js";
import { OWNER } from "./helpers.js";

// A 1200 × 240 one-bit PNG. Its natural width exceeds both page layouts.
const TEST_PRINT = "iVBORw0KGgoAAAANSUhEUgAABLAAAADwAQAAAAA4TaAdAAAAtklEQVR42u3asQ0AMAgDsPz/NBVPIIrMlNEKa1J96duUgoWFhYWFhYWFhYWFhYWFhYWFhYWFhXWSpTIsLCwsLCwsLCwsLCwsLCwsLCwsLCysuaQoLCwsLCwsLCwsLCwsLCwsLCwsLCwsLHt5LCwsLCwsLCwsLCwsLCwsLCwsLCwsLHt5/8PCwsLCwsLCwsLCwsLCwsLCwsLCwsKyl8fCwsLCwsLCwsLCwsLCwsLCwsLCwsL6gvUAyJANyy6dsXQAAAAASUVORK5CYII=";

const columns = Array.from({ length: 14 }, (_, i) => "Plot " + (i + 1));
const notes = [
  "## Autumn fieldwork",
  "The first samples are ready for the next round of measurements.",
  "| " + columns.join(" | ") + " |\n| " + columns.map(() => "---").join(" | ") + " |\n| " + columns.map((_, i) => (i + 10) + " kg").join(" | ") + " |",
  "```ts\nconst sample = '" + "orchard/".repeat(30) + "';\n```",
  "<script>untrusted</script>",
  "[Unsafe link](javascript:void) [Data link](data:text/plain,hello) ![Remote image](http://example.invalid/sample.png)",
].join("\n\n");

test.describe("Project tasks without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("finds projects with active work and pages through them by keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const first = (await call("create_brain", { project: "North coast", title: "Spring survey" })).body;
    for (let i = 1; i <= 20; i++) await call("create_brain", { project: "Harbour " + i, title: "Survey" });
    const old = (await call("create_brain", { project: "Canal survey", title: "Old project" })).body;
    await call("close_brain", { reference: old.reference, export: false });
    await call("open_project", { name: "Autumn & winter" });
    await page.goto(base + "/login");
    await signIn(page);
    const tabs = page.getByRole("navigation", { name: "Project status" });
    const pager = page.getByRole("navigation", { name: "Project pages" });
    const items = page.locator(".list .item");
    await expect(items).toHaveCount(20);
    await expect(pager.first()).toContainText("1–20 of 23");
    await tabs.getByRole("link", { name: "No active tasks" }).press("Enter");
    await expect(page).toHaveURL(base + "/?status=inactive");
    await expect(items).toHaveCount(2);
    await expect(items.filter({ hasText: "Canal survey" })).toContainText("1 closed");
    await expect(items.filter({ hasText: "Autumn & winter" })).toContainText("0 active tasks");
    await expect(pager).toHaveCount(0);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("inactive-projects.png") });
    await tabs.getByRole("link", { name: "With active tasks" }).press("Enter");
    await expect(page).toHaveURL(base + "/?status=active");
    await expect(pager.first()).toContainText("1–20 of 21");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("active-projects.png") });
    await pager.last().getByRole("link", { name: "Next" }).press("Enter");
    await expect(page).toHaveURL(base + "/?status=active&page=2");
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText("North coast");
    await checkPage(page);
    await pager.first().getByRole("link", { name: "Previous" }).press("Enter");
    await page.goBack();
    await items.getByRole("link").press("Enter");
    await expect(page).toHaveURL(base + "/projects/" + first.project.token);
    await expect(page.getByText("Spring survey")).toBeVisible();
  });

  test("filters and pages through a project by keyboard", async ({ page, site }, info) => {
    const project = "Coastal surveys";
    const { reference, project: { token } } = (await site.call("create_brain", { project, title: "Old survey" })).body;
    await site.call("close_brain", { reference, export: false });
    for (let n = 1; n <= 21; n++) {
      await site.call("create_brain", { project, title: "Survey station " + n, description: "Compare wind and tide observations." });
    }
    const url = site.base + "/projects/" + token;
    await page.goto(url + "?status=active&page=2");
    await signIn(page);
    const tabs = page.getByRole("navigation", { name: "Task status" });
    const pages = page.getByRole("navigation", { name: "Task pages" });
    const items = page.locator(".list .item");
    await expect(page).toHaveURL(url + "?status=active&page=2");
    await expect(tabs.getByRole("link", { name: "Active" })).toHaveAttribute("aria-current", "page");
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText("Survey station");
    await checkPage(page);
    await pages.first().getByRole("link", { name: "Previous" }).press("Enter");
    await expect(page).toHaveURL(url + "?status=active");
    await expect(items).toHaveCount(20);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("project-tasks.png") });
    await pages.last().getByRole("link", { name: "Next" }).press("Enter");
    await expect(page).toHaveURL(url + "?status=active&page=2");
    await tabs.getByRole("link", { name: "Closed" }).press("Enter");
    await expect(page).toHaveURL(url + "?status=closed");
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText(reference.slice(-8));
    await expect(pages).toHaveCount(0);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("closed-tasks.png") });
    await items.getByRole("link").press("Enter");
    await expect(page.getByText(/This task was closed/)).toBeVisible();
    await page.goBack();
    await tabs.getByRole("link", { name: "All" }).press("Enter");
    await expect(page).toHaveURL(url);
    await expect(pages.first()).toContainText("1–20 of 22");
    await expect(page.getByRole("searchbox")).toHaveAccessibleName("Search this project");
  });
});

async function copyLink(page: Page, name: string) {
  const field = page.getByRole("textbox", { name, exact: true });
  await page.keyboard.press("Tab");
  await expect(field).toBeFocused();
  await expect(field).not.toBeEditable();
  await field.press("ControlOrMeta+a");
  const value = await field.evaluate((e: HTMLTextAreaElement) => e.value.slice(e.selectionStart, e.selectionEnd));
  expect(value).toBe(await field.inputValue());
  return value;
}

test.describe("Document navigation without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("revalidates a document and shows an agent edit on reload", async ({ page, site }) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", { project: "Survey", title: "Field notes" })).body;
    const { document } = (await call("create_document", { reference, title: "Reading sheet", markdown: notes })).body;
    const url = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/") + "/documents/" + document.id;
    await page.goto(base + "/login");
    await signIn(page);
    const pageResponse = await page.goto(url);
    const etag = await pageResponse!.headerValue("etag");
    expect(etag).toBeTruthy();
    const recheck = () => page.request.get(url, { headers: { "If-None-Match": etag! } });
    const unchanged = await recheck();
    expect(unchanged.status()).toBe(304);
    expect(await unchanged.body()).toHaveLength(0);
    await page.reload();
    await expect(page.getByRole("article")).toContainText("Autumn fieldwork");
    await call("replace_document", { reference, document_id: document.id, base_revision: 1, markdown: "Winter readings" });
    const changed = await recheck();
    expect(changed.status()).toBe(200);
    expect(changed.headers().etag).not.toBe(etag);
    await page.reload();
    await expect(page.getByRole("article")).toHaveText("Winter readings");
    await checkPage(page);
  });

  test("copies document links and follows the latest text or a saved section by keyboard", async ({ page, site }, info) => {
    const { call, base } = site;
    const { reference } = (await call("create_brain", { project: "Expedition", title: "Tide survey" })).body;
    const title = 'Landings [A] & <B> *north* 🌊';
    const { document } = (await call("create_document", {
      reference, title, markdown: "## Departure\n\nHigh tide at 11:15.",
    })).body;
    const doc = { reference, document_id: document.id };
    await call("rename_document", { ...doc, title: "Harbour plan", base_revision: 1 });
    await call("replace_document", { ...doc, markdown: "Meet at 12:30.", base_revision: 2 });
    const docs = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/") + "/documents/";
    const url = docs + document.id;
    await page.goto(url);
    await signIn(page);
    await page.getByRole("link", { name: "Revision 1", exact: true }).press("Enter");
    await page.getByText("Link to this document", { exact: true }).press("Enter");
    const latest = await copyLink(page, "Latest version");
    const pinned = await copyLink(page, "Revision 1 only");
    expect(latest).toBe(`[Harbour plan](document:${document.id})`);
    expect(pinned).toContain(`](document:${document.id}?revision=1)`);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("document-links.png"), fullPage: true });
    const { document: summary, cursor } = (await call("create_document", {
      reference, title: "Handover", markdown: latest + "\n\n" + pinned.replace(/\)$/, "#h-departure)"),
    })).body;
    await page.goto(docs + summary.id);
    const article = page.getByRole("article");
    await article.getByRole("link", { name: "Harbour plan", exact: true }).press("Enter");
    await expect(page).toHaveURL(url);
    await expect(article).toHaveText("Meet at 12:30.");
    await page.goBack();
    await article.getByRole("link", { name: title + ", revision 1", exact: true }).press("Enter");
    await expect(page).toHaveURL(url + "?revision=1#h-departure");
    await expect(page.locator("#h-departure")).toBeFocused();
    await expect(article).toContainText("High tide at 11:15.");
    await checkPage(page);
    expect((await call("read_index", { reference })).body.cursor).toBe(cursor);
  });

  test("follows section links within a saved revision by keyboard", async ({ page, site }, info) => {
    const { reference } = (await site.call("create_brain", { project: "Expedition", title: "Fieldwork" })).body;
    const markdown = [
      "[See the route](#route-notes)", "# Survey plan", "## Route **notes**",
      "### Salt &amp; pepper, caf&eacute; and `&amp;`",
      "Meet at the harbour gate and take the path towards the lighthouse.",
      "## Findings", "Check the tide tables before setting off.".repeat(35),
      "### Findings-1", "Follow the coastal path.", "## Findings", "The west trail is open.",
      "## " + "Unbroken".repeat(25), "Keep the gate closed.\n\n".repeat(24),
    ].join("\n\n");
    const { document } = (await site.call("create_document", { reference, title: "Harbour survey", markdown })).body;
    const { cursor } = (await site.call("replace_document", {
      reference, document_id: document.id, base_revision: 1, markdown: "## Final notes\n\nSaved.",
    })).body;
    const url = site.base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/") + "/documents/" + document.id;
    await page.goto(url);
    await signIn(page);
    await expect(page.getByRole("heading", { name: "Final notes", exact: true })).toBeVisible();
    await expect(page.locator("#sections")).toHaveCount(0);
    await page.getByRole("link", { name: "Revision 1", exact: true }).press("Enter");
    const revision = url + "?revision=1";
    await expect(page).toHaveURL(revision);
    const summary = page.locator("#sections");
    await summary.press("Enter");
    const nav = page.getByRole("navigation", { name: "Document sections" });
    await expect(nav.getByRole("link")).toHaveCount(7);
    const label = "Salt & pepper, café and &amp;";
    await expect(nav.getByRole("link", { name: label, exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: label, exact: true })).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(nav.getByRole("link", { name: "Survey plan" })).toBeFocused();
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("sections.png") });
    const repeated = nav.getByRole("link", { name: "Findings 2 of 2", exact: true });
    await repeated.press("Enter");
    const location = revision + "#h-findings-2";
    const target = page.locator("#h-findings-2");
    const visible = async () => {
      await expect(page).toHaveURL(location);
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
      const box = await target.boundingBox();
      const top = await page.locator("header.top").boundingBox();
      expect(box!.y).toBeGreaterThanOrEqual(top!.y + top!.height);
      await checkPage(page);
    };
    await visible();
    await page.screenshot({ path: info.outputPath("section-target.png") });
    await page.keyboard.press("Tab");
    await expect(target.getByRole("link", { name: "Link to Findings (2 of 2)", exact: true })).toBeFocused();
    await page.getByRole("link", { name: "Back to sections" }).press("Enter");
    await expect(summary).toBeFocused();
    await page.getByRole("link", { name: "See the route" }).press("Enter");
    await expect(page.locator("#h-route-notes")).toBeFocused();
    await page.goto(url);
    await page.goto(location);
    await visible();
    expect((await site.call("read_index", { reference })).body.cursor).toBe(cursor);
  });
});

test.describe("Markdown downloads without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("downloads the reviewed document history and stops if the list changes", async ({ page, site }, info) => {
    const { reference } = (await site.call("create_brain", { project: "Map survey", title: "Winter walk" })).body;
    const first = "# Lunch\r\nMeet at the café. 🥐\r\n";
    const last = "# Lunch\nMeet at the station instead.";
    const { document } = (await site.call("create_document", { reference, title: "Walk notes", markdown: first })).body;
    const doc = { reference, document_id: document.id };
    const base = site.base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/") + "/documents/" + document.id;
    await page.goto(base);
    await signIn(page);
    const save = page.getByRole("button", { name: "Download history ZIP" });
    await expect(save).toHaveCount(0);
    const updated = await site.call("replace_document", { ...doc, base_revision: 1, markdown: last, change_summary: "Move the meeting point" });
    await page.reload();
    await page.getByRole("link", { name: "Revision 1", exact: true }).press("Enter");
    await expect(page).toHaveURL(base + "?revision=1");
    await expect(page.getByRole("article")).toContainText("café");
    await expect(save).toHaveAccessibleDescription("Save revisions 1 to 2 with their change summaries. Images stay linked.");
    await save.focus();
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("history-zip.png"), fullPage: true });
    const pending = page.waitForEvent("download");
    await page.keyboard.press("Enter");
    const file = await pending;
    expect(file.suggestedFilename()).toBe("agentbrain-" + document.id + "-r1-r2.zip");
    const contents = unzipSync(await readFile(await file.path()));
    await file.delete();
    expect(Buffer.from(contents["r1.md"]!)).toEqual(Buffer.from(first));
    expect(Buffer.from(contents["r2.md"]!)).toEqual(Buffer.from(last));
    expect(strFromU8(contents["index.txt"]!)).toContain("Move the meeting point");
    expect((await site.call("read_index", { reference })).body.cursor).toBe(updated.body.cursor);
    await site.call("replace_document", { ...doc, base_revision: 2, markdown: "Newer notes" });
    await save.press("Enter");
    await expect(page.getByRole("heading", { name: "History changed" })).toBeVisible();
    await expect(page.locator("main")).not.toContainText("Newer notes");
    await checkPage(page);
    await page.getByRole("link", { name: "Review history" }).press("Enter");
    await expect(page).toHaveURL(base + "#history");
    await expect(page.getByRole("heading", { name: "History", exact: true })).toBeFocused();
    await expect(save).toHaveAccessibleDescription(/revisions 1 to 3/);
  });

  test("saves the displayed revision by keyboard while another client edits", async ({ page, site }, info) => {
    const { reference } = (await site.call("create_brain", { project: "Expedition", title: "Northern route" })).body;
    const draft = "# Departure\r\n\r\nCafé at 08:00 🗺️  \r\nBring a map.\r\n";
    const current = "## New meeting point\n\nFerry landing";
    const { document } = (await site.call("create_document", { reference, title: "Route notes", markdown: draft })).body;
    const base = site.base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/") + "/documents/" + document.id;
    await page.goto(base);
    await signIn(page);
    const save = page.getByRole("button", { name: "Download Markdown" });
    const verify = async (revision: number, text: string) => {
      await checkPage(page);
      await expect(save).toHaveAccessibleDescription(new RegExp("Save revision " + revision + " "));
      const pending = page.waitForEvent("download");
      await save.press("Enter");
      const file = await pending;
      expect(file.suggestedFilename()).toBe("agentbrain-" + document.id + "-r" + revision + ".md");
      expect(await readFile(await file.path())).toEqual(Buffer.from(text));
      await file.delete();
    };
    await expect(page.getByRole("article")).toContainText("Bring a map");
    const updated = await site.call("replace_document", { reference, document_id: document.id, base_revision: 1, markdown: current });
    expect(updated.body.document.revision).toBe(2);
    await verify(1, draft);
    await expect(page).toHaveURL(base);
    await page.reload();
    await verify(2, current);
    await page.getByRole("link", { name: "Revision 1", exact: true }).press("Enter");
    await expect(page.getByText(/You are viewing an older revision/)).toBeVisible();
    await verify(1, draft);
    await page.screenshot({ path: info.outputPath("save-revision.png"), fullPage: true });
    expect((await site.call("read_index", { reference })).body.cursor).toBe(updated.body.cursor);
  });
});

test("sign in, browse revisions, read wide Markdown and sign out", async ({ page, site }, info) => {
  const { base, call } = site;
  const html: Record<string, string>[] = [];
  page.on("response", (res) => {
    if (res.headers()["content-type"]?.startsWith("text/html")) html.push(res.headers());
  });
  const project = "Orchard survey";
  const brain = (await call("create_brain", { project, title: "Measure fruit yields", description: "Compare the autumn harvest across fourteen plots." })).body;
  const { reference } = brain;
  const created = await call("create_document", { reference, title: "Field notes", markdown: "First draft" });
  const document_id = created.body.document.id;
  const edit = await call("replace_document", { reference, document_id, base_revision: 1, markdown: notes });
  expect(edit.body.document.revision).toBe(2);
  const projectUrl = base + "/projects/" + brain.project.token;
  await page.goto(projectUrl);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await checkPage(page);
  await signIn(page);
  await expect(page).toHaveURL(projectUrl);
  const cookies = await page.context().cookies();
  expect(cookies.map(({ name, httpOnly, sameSite, secure, path }) => ({ name, httpOnly, sameSite, secure, path }))).toContainEqual({
    name: "__Host-agentbrain_session", httpOnly: true, sameSite: "Lax", secure: true, path: "/",
  });
  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await checkPage(page);
  await page.getByRole("link", { name: /Orchard survey/ }).click();
  await expect(page).toHaveURL(projectUrl);
  await checkPage(page);
  await page.getByRole("link", { name: /Measure fruit yields/ }).click();
  await expect(page.locator("code.ref")).toHaveText(reference);
  await checkPage(page);
  await page.screenshot({ path: info.outputPath("task.png"), fullPage: true });
  const button = page.getByRole("button", { name: "Download ZIP" });
  await expect(button).toHaveAccessibleDescription(/The task stays open/);
  const download = page.waitForEvent("download");
  await button.press("Enter");
  const file = await download;
  expect(file.suggestedFilename()).toBe(`agentbrain-${reference.split(".")[1]}-${edit.body.cursor}.zip`);
  const entries = unzipSync(await readFile(await file.path()));
  const manifest = JSON.parse(strFromU8(entries["manifest.json"]!));
  expect(manifest).toMatchObject({ reference, cursor: edit.body.cursor, documents: [{ id: document_id, revision: 2 }] });
  expect(strFromU8(entries[manifest.documents[0].path]!)).toBe(notes);
  await expect(page.locator("code.ref")).toHaveText(reference);
  await page.getByRole("link", { name: /Field notes.*Revision 2/ }).click();
  const article = page.getByRole("article");
  await expect(article).toContainText("<script>untrusted</script>");
  await expect(article).toContainText("Unsafe link");
  await expect(article).toContainText("Data link");
  await expect(article.locator('a[href^="javascript:" i], a[href^="data:" i], img[src^="http:" i]')).toHaveCount(0);
  await checkPage(page);
  for (const selector of [".table-wrap", "pre"]) {
    const scrollable = await article.locator(selector).evaluate((element) => {
      element.scrollLeft = 10;
      const moved = element.scrollLeft > 0;
      element.scrollLeft = 0;
      return moved;
    });
    expect(scrollable, selector).toBe(true);
  }
  await page.screenshot({ path: info.outputPath("document.png"), fullPage: true });
  await page.getByText("Markdown source", { exact: true }).click();
  await expect(page.locator("details.source pre")).toContainText("## Autumn fieldwork");
  await checkPage(page);
  await page.getByRole("link", { name: "Revision 1", exact: true }).click();
  await expect(article).toHaveText("First draft");
  await checkPage(page);
  await page.getByRole("link", { name: /See the latest/ }).click();
  await expect(article).toContainText("Autumn fieldwork");

  const closed = await call("close_brain", { reference, export: true });
  expect(closed.body.export.documents[0].markdown).toBe(notes);
  await page.reload();
  await expect(page.getByText(/This task was closed/)).toBeVisible();
  await expect(page.locator("body")).not.toContainText("Autumn fieldwork");
  await checkPage(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(base + "/login");
  expect((await page.context().cookies()).map((c) => c.name)).not.toContain("__Host-agentbrain_session");
  await page.goto(projectUrl);
  await expect(page.getByLabel("Email")).toBeVisible();

  expect(html.length).toBeGreaterThanOrEqual(8);
  for (const headers of html) {
    expect(headers["content-security-policy"]).toContain("default-src 'none'");
    expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(headers["content-security-policy"]).toContain("form-action 'self'");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["referrer-policy"]).toBe("same-origin");
  }
});

test.describe("Images without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("extracts the offline reader and follows local sections, pictures and results by keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", {
      project: "Coastal survey", title: "Winter tide log", description: "Compare the field notes and the final reading.",
    })).body;
    const task = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/");
    const { image } = (await call("upload_image", { reference, title: "Survey line", description: "Measured transect", data_base64: TEST_PRINT })).body;
    const { request } = (await call("create_request", { reference, title: "Check distances", to: "Field team", details: "Compare high water." })).body;
    const { document } = (await call("create_document", {
      reference, title: "Measurements",
      markdown: [
        "# North bank", "A morning survey along the coast.", "## Readings", "First pass", "## Readings",
        "![Transect](image:" + image.id + ")", "![Remote](https://outside.example.invalid/chart.png)",
        "Point | Height\n---|---:\nNorth | 1.4 m\nSouth | 1.1 m",
        "[Check the decision](request:" + request.id + "#result)",
      ].join("\n\n"),
    })).body;
    const target = "[Second reading](document:" + document.id + "?revision=1#h-readings-1)";
    await call("create_document", { reference, title: "Handover", markdown: target + "\n\n[Example](https://example.invalid/)" });
    await call("update_request", { reference, request_id: request.id, base_revision: 1, status: "done", result: "Use **1.4 m**. " + target });
    await page.goto(task);
    await signIn(page);
    const reader = page.getByRole("checkbox", { name: "Include offline reader" });
    await expect(reader).not.toBeChecked();
    await reader.press("Space");
    await expect(reader).toBeChecked();
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("include-reader.png") });
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download ZIP" }).press("Enter");
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/-reader\.zip$/);
    const files = unzipSync(await readFile(await file.path()));
    const root = info.outputPath("copy");
    for (const [path, bytes] of Object.entries(files)) {
      expect(path).toMatch(/^(?:(?:reader|images|documents|requests)\/)?[a-z0-9-]+\.[a-z]+$/);
      const to = join(root, path);
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, bytes);
    }
    const webRequests: string[] = [];
    const index = pathToFileURL(join(root, "index.html")).href;
    await page.context().setOffline(true);
    try {
      page.on("request", req => { if (/^https?:/.test(req.url())) webRequests.push(req.resourceType()); });
      await page.goto(index);
      await expect(page.locator("main")).toHaveCSS("max-width", "840px");
      await expect(page.getByRole("heading", { name: "Winter tide log" })).toBeVisible();
      await checkPage(page);
      await page.screenshot({ path: info.outputPath("offline-index.png"), fullPage: true });
      await page.getByRole("link", { name: /Handover/ }).press("Enter");
      await expect(page.getByRole("link", { name: "Example" })).toHaveCount(0);
      await page.getByRole("link", { name: "Second reading" }).press("Enter");
      await expect(page.locator("#h-readings-1")).toBeFocused();
      const local = page.getByRole("img", { name: "Transect" });
      await local.scrollIntoViewIfNeeded();
      await expect(local).toHaveJSProperty("naturalWidth", 1200);
      await expect(page.getByText("External image blocked", { exact: false })).toBeVisible();
      await checkPage(page);
      await page.screenshot({ path: info.outputPath("offline-document.png"), fullPage: true });
      await page.getByRole("link", { name: "Check the decision" }).press("Enter");
      await expect(page.locator("#result")).toBeFocused();
      await expect(page.locator("article strong")).toHaveText("1.4 m");
      await checkPage(page);
      await page.getByRole("link", { name: "Back to task" }).press("Enter");
      await expect(page).toHaveURL(index);
      await expect(page.getByRole("img", { name: "Measured transect" })).toHaveJSProperty("naturalWidth", 1200);
      expect(webRequests).toEqual([]);
    } finally {
      await page.context().setOffline(false);
    }
  });

  test("blocks external images on this browser and keeps task pictures visible by keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", { project: "Survey", title: "Estuary" })).body;
    const task = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/");
    const data_base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const { image } = (await call("upload_image", { reference, title: "Saved chart", data_base64 })).body;
    const external = "https://outside.example.test/shore.png";
    const markdown = `![Beach & dunes](${external})\n\n![Local chart](image:${image.id})`;
    const { document } = (await call("create_document", { reference, title: "Beach report", markdown })).body;
    const { request } = (await call("create_request", { reference, title: "Review", to: "Editor", details: markdown })).body;
    await call("update_request", { reference, request_id: request.id, base_revision: 1, status: "done", result: markdown });
    let loads = 0;
    await page.route(external, async route => {
      loads++;
      await route.fulfill({ contentType: "image/png", body: Buffer.from(data_base64, "base64") });
    });
    const doc = task + "/documents/" + document.id;
    await page.goto(doc);
    await signIn(page);
    const remote = page.getByRole("img", { name: "Beach & dunes" });
    await expect(remote).toHaveJSProperty("naturalWidth", 1);
    expect(loads).toBe(1);
    await page.goto(base + "/");
    await page.getByRole("link", { name: "External images", exact: true }).press("Enter");
    await page.getByRole("button", { name: "Block external images" }).press("Enter");
    await expect(page.getByRole("heading", { name: "Blocked in this browser" })).toBeVisible();
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("image-settings.png") });
    for (const path of [doc, task, task + "/requests/" + request.id]) {
      await page.goto(path);
      const local = page.getByRole("img", { name: "Local chart" }).first();
      await local.scrollIntoViewIfNeeded();
      await expect(local).toHaveJSProperty("naturalWidth", 1);
      await expect(page.getByText("External image blocked", { exact: false }).first()).toBeVisible();
      await expect(page.locator('img[src^="https://"]')).toHaveCount(0);
      await checkPage(page);
      expect(loads).toBe(1);
      if (path === doc) await page.screenshot({ path: info.outputPath("blocked-image.png") });
    }
    await page.goto(base + "/image-settings");
    await page.getByRole("button", { name: "Allow external images" }).press("Enter");
    await expect(page.getByRole("heading", { name: "Allowed in this browser" })).toBeVisible();
    await page.goto(doc);
    await expect(remote).toHaveJSProperty("naturalWidth", 1);
    expect(loads).toBe(2);
  });

  test("copies the image reference into a document and follows the picture", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", { project: "Survey", title: "Test prints" })).body;
    const task = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/");
    const title = 'Sample [2 & "A" <west> 🌱 \\';
    const description = "Black and white print test";
    const data_base64 = TEST_PRINT;
    const { image } = (await call("upload_image", { reference, title, description, data_base64 })).body;
    const detail = task + "/images/" + image.id;
    const raw = detail + "/raw";
    const anonymous = await page.request.get(raw, { maxRedirects: 0 });
    expect(anonymous.status()).toBe(303);
    expect(anonymous.headers()["location"]).toMatch(/^\/login\?/);
    await page.goto(task);
    await signIn(page);
    const thumb = page.locator(".gallery").getByRole("img", { name: description });
    await thumb.scrollIntoViewIfNeeded();
    await expect(thumb).toHaveJSProperty("naturalWidth", 1200);
    await checkPage(page);
    await page.locator(".gallery").getByRole("link").press("Enter");
    await expect(page).toHaveURL(detail);
    const picture = page.getByRole("img", { name: description });
    await expect(picture).toHaveJSProperty("naturalHeight", 240);
    const example = page.getByRole("textbox", { name: "Markdown for a document on this task" });
    await expect(example).not.toBeEditable();
    await example.press("ControlOrMeta+a");
    const markdown = await example.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd));
    expect(markdown).toBe(await example.inputValue());
    expect(markdown).toContain(`](image:${image.id})`);
    expect(markdown).not.toContain(image.url);
    await expect(page.locator("code.ref")).toHaveText(image.url);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("image-reference.png"), fullPage: true });

    const save = page.getByRole("button", { name: "Download original" });
    await expect(save).toHaveAccessibleDescription(/Save the PNG file/);
    const requests: string[] = [];
    page.on("request", request => requests.push(request.url()));
    const pending = page.waitForEvent("download");
    await save.press("Enter");
    const file = await pending;
    expect(file.suggestedFilename()).toBe("Sample-2-A-west.png");
    expect(await readFile(await file.path())).toEqual(Buffer.from(data_base64, "base64"));
    await file.delete();
    expect(requests).toContain(detail + "/download");
    expect(requests).not.toContain(image.url);
    await expect(page).toHaveURL(detail);

    await call("create_document", { reference, title: "Print guide", markdown });
    await page.getByRole("link", { name: "Test prints" }).press("Enter");
    await page.getByRole("link", { name: /Print guide.*Revision 1/ }).press("Enter");
    const article = page.getByRole("article");
    const inline = article.getByRole("img");
    await expect(inline).toHaveAttribute("alt", title);
    await expect(inline).toHaveJSProperty("src", raw);
    await expect(inline).toHaveJSProperty("naturalWidth", 1200);
    await expect(article.locator("west")).toHaveCount(0);
    await checkPage(page);
    await article.getByRole("link").press("Enter");
    await expect(page).toHaveURL(detail);
    await expect(example).toHaveValue(markdown);

    const rotated = (await call("rotate_image_url", { reference, image_id: image.id, base_revision: image.revision })).body.image;
    await page.reload();
    await expect(page.locator("code.ref")).toHaveText(rotated.url);
    await expect(page.getByText(/ask your agent to replace the public link/)).toBeVisible();
    await expect(example).toHaveValue(markdown);
    await expect(picture).toHaveJSProperty("naturalWidth", 1200);
    expect((await page.request.get(image.url)).status()).toBe(404);
    expect((await page.request.get(rotated.url)).status()).toBe(200);
    await checkPage(page);
    await page.getByRole("link", { name: "Test prints" }).press("Enter");
    await page.getByRole("link", { name: /Print guide.*Revision 1/ }).press("Enter");
    await expect(inline).toHaveJSProperty("naturalWidth", 1200);
    await expect(inline).toHaveJSProperty("src", raw);

    // A saved link to the private file can outlive the open task.
    const closed = await call("close_brain", { reference, export: true });
    expect(closed.body.export.reference).toBe(reference);
    const gone = await page.goto(raw);
    expect(gone?.status()).toBe(410);
    await expect(page.getByRole("heading", { name: "Task closed" })).toBeVisible();
    await expect(page.getByRole("img")).toHaveCount(0);
    await checkPage(page);
  });
});

test.describe("API keys without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("keeps a temporary read-only key restricted when correcting the name", async ({ page, site }) => {
    const { base, call } = site;
    await call("create_brain", { project: "Orchard" });
    await call("create_brain", { project: "Weather" });
    await page.goto(base + "/keys");
    await signIn(page);
    const name = page.getByRole("textbox", { name: "Name" });
    const lifetime = page.getByRole("combobox", { name: "Key lifetime" });
    const reader = page.getByRole("radio", { name: "Read-only" });
    const orchard = page.getByRole("checkbox", { name: "Orchard" });
    const submit = page.getByRole("button", { name: "Create key" });
    await name.fill("   ");
    await lifetime.press("ArrowDown");
    await reader.press("Space");
    await orchard.press("Space");
    await submit.press("Enter");
    await expect(page.getByRole("alert")).toContainText("Give the key a name");
    await expect(name).toHaveValue("   ");
    await expect(lifetime).toHaveValue("1h");
    await expect(reader).toBeChecked();
    await expect(orchard).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "Weather" })).not.toBeChecked();
    await checkPage(page);

    // Submit the real form but keep the 201 response secret out of the page and reports.
    let status = 0;
    await page.route(base + "/keys", async route => {
      const result = await route.fetch({ maxRedirects: 0 });
      status = result.status();
      await result.dispose();
      await route.fulfill({ status: 303, headers: { location: base + "/keys" } });
    }, { times: 1 });
    await name.fill("Field survey");
    await submit.press("Enter");
    const row = page.getByRole("listitem").filter({ hasText: "Field survey" });
    await expect(row).toContainText("Read-only");
    await expect(row).toContainText("Only Orchard");
    await expect(row).not.toContainText("Weather");
    await expect(row).toContainText(/Expires .*UTC/);
    expect(status).toBe(201);
    await expect(page.locator("#new-key")).toHaveCount(0);
    await expect(name).toHaveValue("");
    await expect(lifetime).toHaveValue("never");
    await expect(orchard).not.toBeChecked();
    await checkPage(page);
  });

  async function weatherKeys(page: Page, base: string, token: string) {
    // Share the signed-in cookie, but keep the one-time secret off the page and out of screenshots.
    const create = async (limits: Record<string, string>) => {
      const response = await page.request.post(base + "/keys", {
        headers: { origin: base }, form: { name: "Weather station", ...limits }, maxRedirects: 0,
      });
      const key = /id="new-key">([^<]+)<\/code>/.exec(await response.text())?.[1];
      await response.dispose();
      if (!key) throw new Error("Missing one-time test key.");
      return key;
    };
    const status = async (key: string) => {
      const response = await page.request.post(base + "/mcp", {
        headers: { authorization: "Bearer " + key, accept: "application/json, text/event-stream" },
        data: { jsonrpc: "2.0", id: 1, method: "tools/list" }, maxRedirects: 0,
      });
      const result = response.status();
      await response.dispose();
      return result;
    };
    const limited = await create({ access: "read", projects: token, lifetime: "1h" });
    const all = await create({ access: "write" });
    return { limited, all, status };
  }

  test("cancels and saves a new API key name from the keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const { project } = (await call("create_brain", { project: "Orchard survey" })).body;
    await page.goto(base + "/login");
    await signIn(page);
    const { limited, all, status } = await weatherKeys(page, base, project.token);
    await page.getByRole("link", { name: "API keys", exact: true }).press("Enter");
    const row = page.getByRole("listitem").filter({ hasText: "Only Orchard survey" });
    const other = page.getByRole("listitem").filter({ hasText: "All projects" });
    const rename = row.getByRole("link", { name: "Rename Weather station " + limited.slice(0, 10) + "…" });
    const name = page.getByRole("textbox", { name: "New name" });
    let posts = 0;
    page.on("request", r => { if (r.method() === "POST" && r.url().endsWith("/rename")) posts++; });
    await rename.press("Enter");
    await expect(name).toHaveValue("Weather station");
    await name.fill("Do not keep");
    await page.getByRole("link", { name: "Cancel" }).press("Enter");
    await expect(row).toBeFocused();
    expect(posts).toBe(0);
    await rename.press("Enter");
    await expect(name).toHaveValue("Weather station");
    await expect(page.locator("form.panel")).toContainText("Read-only");
    await expect(page.locator("form.panel")).toContainText("Only Orchard survey");
    await name.fill("Orchard temperature & rain");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("key-rename.png") });
    await name.press("Tab");
    await expect(page.getByRole("button", { name: "Save name" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(row).toBeFocused();
    await expect(row.getByRole("status")).toContainText("Name saved");
    await expect(row).toContainText("Orchard temperature & rain");
    await expect(row).toContainText(/Expires .*UTC/);
    await expect(other).toContainText("Weather station");
    expect(page.url()).not.toMatch(/Orchard|Weather|abk_/);
    expect(/abk_[A-Za-z0-9_-]{43}/.test(await page.content())).toBe(false);
    expect(posts).toBe(1);
    expect(await status(limited)).toBe(200);
    expect(await status(all)).toBe(200);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("key-renamed.png") });
  });

  test("confirms revoking one API key from the keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const { project, reference } = (await call("create_brain", { project: "Orchard survey", title: "Read the weather" })).body;
    await page.goto(base + "/login");
    await signIn(page);
    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();

    const { limited, all, status } = await weatherKeys(page, base, project.token);
    let posts = 0;
    page.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith("/revoke")) posts++; });
    await page.getByRole("link", { name: "API keys", exact: true }).press("Enter");
    const row = page.getByRole("listitem").filter({ hasText: "Only Orchard survey" });
    const other = page.getByRole("listitem").filter({ hasText: "All projects" });
    const lifetime = page.getByRole("combobox", { name: "Key lifetime" });
    await expect(lifetime).toHaveValue("never");
    await lifetime.press("ArrowDown");
    await expect(lifetime).toHaveValue("1h");
    await expect(row).toContainText(/Expires .*UTC/);
    await expect(other).toContainText("No expiry");
    const label = row.locator("summary");
    const confirm = row.getByRole("button", { name: "Revoke this key" });
    await expect(label).toHaveAccessibleName("Revoke… Weather station " + limited.slice(0, 10) + "…");
    await expect(confirm).toBeHidden();
    await checkPage(page);
    await label.press("Enter");
    await expect(confirm).toHaveAccessibleDescription(/Weather station .*event subscriptions/);
    await expect(label).toHaveAccessibleName(/^Cancel /);
    await expect(other.locator("details[open]")).toHaveCount(0);
    await checkPage(page);
    expect(/abk_[A-Za-z0-9_-]{43}/.test(await page.content())).toBe(false);
    await page.evaluate(() => window.scrollTo(0, 0)); // Keep the sticky header above the form in the full-page image.
    await page.screenshot({ path: info.outputPath("key-confirmation.png"), fullPage: true });
    await label.press("Enter");
    await expect(confirm).toBeHidden();
    expect(posts).toBe(0);
    expect(await status(limited)).toBe(200);
    expect(await status(all)).toBe(200);
    await other.locator("summary").press("Enter");
    await label.press("Enter");
    await expect(other.locator("details[open]")).toHaveCount(0);
    await page.keyboard.press("Tab");
    await expect(confirm).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("status")).toContainText("revoked");
    expect(posts).toBe(1);
    await expect(row).toHaveCount(0);
    await expect(other).toBeVisible();
    expect(await status(limited)).toBe(401);
    expect(await status(all)).toBe(200);
    expect((await call("read_index", { reference })).body.reference).toBe(reference);
    await checkPage(page);
  });
});

test.describe("Browser sessions without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("ends the other browser session after keyboard confirmation", async ({ page, browser, site }, info) => {
    const { base, call } = site;
    const other = await browser.newContext({ ignoreHTTPSErrors: true, javaScriptEnabled: false });
    try {
      const second = await other.newPage();
      for (const view of [second, page]) {
        await view.goto(base + "/login");
        await signIn(view);
        await expect(view.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
      }
      await page.getByRole("link", { name: "Browser sessions" }).press("Enter");
      await expect(page).toHaveURL(base + "/sessions");
      await expect(page.getByRole("heading", { name: "1 other active session" })).toBeVisible();
      await expect(page.locator("time")).toHaveCount(2);
      const review = page.locator("summary");
      const confirm = page.getByRole("button", { name: "End other sessions" });
      await expect(confirm).toBeHidden();
      await review.press("Enter");
      await expect(confirm).toBeVisible();
      await review.press("Enter");
      await expect(confirm).toBeHidden();
      await second.goto(base + "/connections");
      await expect(second.getByRole("heading", { name: "Connected agents" })).toBeVisible();
      await review.press("Enter");
      await page.keyboard.press("Tab");
      await expect(confirm).toBeFocused();
      await checkPage(page);
      await page.screenshot({ path: info.outputPath("sessions.png"), fullPage: true });
      await page.keyboard.press("Enter");
      await expect(page.getByRole("status")).toContainText("This browser is still signed in");
      await expect(page.getByRole("heading", { name: "No other active sessions" })).toBeVisible();
      await expect(review).toHaveCount(0);
      await checkPage(page);
      await second.reload();
      await expect(second).toHaveURL(/\/login\?next=%2Fconnections/);
      await page.getByRole("link", { name: "connected agents", exact: true }).press("Enter");
      await expect(page.getByRole("heading", { name: "Connected agents" })).toBeVisible();
      expect((await call("list_projects")).isError).toBe(false);
      await signIn(second);
      await expect(second.getByRole("heading", { name: "Connected agents" })).toBeVisible();
      await page.goto(base + "/sessions");
      await expect(review).toBeVisible();
    } finally {
      await other.close();
    }
  });
});

test.describe("Webhook subscriptions without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("reviews and stops a webhook by keyboard without disconnecting the agent", async ({ page }, info) => {
    await withBrowserServer(OWNER, async (target, restart, databaseFile) => withCleanup(async (defer) => {
      const grant = await temporarySignIn(target, "Field assistant", OWNER, defer);
      // Use a queued fixture in the disposable database. It never reaches a network receiver.
      const db = openDatabase(databaseFile);
      try {
        const now = Date.now();
        db.prepare(`INSERT INTO event_subscriptions
          (id, user_id, client_id, name, args, brain_id, url, secrets, delivered_seq, attempts, next_attempt_at, expires_at, created_at, updated_at)
          SELECT 'sub_053a1f27', id, ?, 'request.opened', '{"to":"reviewer"}', '', 'https://notify.example/hidden-path',
          '[]', 0, 1, ?, ?, ?, ? FROM users WHERE email = ?`)
          .run(grant.clientId, now + 3_600_000, now + 86_400_000, now, now, OWNER.email);
      } finally {
        db.close();
      }
      await page.goto(target.base + "/login");
      await signIn(page);
      await page.getByRole("link", { name: "Connected agents" }).press("Enter");
      await page.getByRole("link", { name: "Webhook subscriptions" }).press("Enter");
      await expect(page).toHaveURL(target.base + "/webhooks");
      await expect(page.getByRole("heading", { name: "New requests for reviewer" })).toBeVisible();
      await expect(page.locator(".webhook .host:visible")).toHaveText("notify.example");
      await expect(page.locator("body")).not.toContainText("hidden-path");
      await expect(page.getByText(/Retry due/)).toBeVisible();
      await checkPage(page);
      const review = page.locator("summary");
      const stop = page.getByRole("button", { name: "Stop this subscription" });
      await review.press("Enter");
      await expect(stop).toBeVisible();
      await review.press("Enter");
      await expect(stop).toBeHidden();
      await page.reload();
      await review.press("Enter");
      await page.keyboard.press("Tab");
      await expect(stop).toBeFocused();
      await checkPage(page);
      await page.screenshot({ path: info.outputPath("webhooks.png"), fullPage: true });
      await page.keyboard.press("Enter");
      await expect(page.getByRole("status")).toContainText("Subscription stopped");
      await expect(review).toHaveCount(0);
      await restart();
      await page.goto(target.base + "/webhooks");
      await expect(page.getByText(/No webhook subscriptions/)).toBeVisible();
      await page.getByRole("link", { name: "API keys" }).first().press("Enter");
      await page.getByRole("link", { name: "Webhook subscriptions" }).press("Enter");
      await expect(page.getByText(/No webhook subscriptions/)).toBeVisible();
      await page.goto(target.base + "/connections");
      await expect(page.getByRole("heading", { name: "Field assistant" })).toBeVisible();
    }));
  });
});

test("reviews and disconnects an agent sign-in from the keyboard", async ({ page }, info) => {
  await withBrowserServer(OWNER, async (target) => withCleanup(async (defer) => {
    const first = await temporarySignIn(target, "Lab notebook", OWNER, defer);
    const second = await temporarySignIn(target, "Field assistant", OWNER, defer);
    await page.goto(target.base + "/login");
    await signIn(page);
    await page.getByRole("link", { name: "Connected agents" }).press("Enter");
    await expect(page).toHaveURL(target.base + "/connections");
    await checkPage(page);
    const row = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Lab notebook" }) });
    await expect(row).toContainText("Close tasks and permanently delete their content");
    await expect(row.getByRole("button", { name: "Disconnect this sign-in" })).toBeHidden();
    await row.locator("summary").press("Enter");
    await expect(row).toContainText("fresh consent");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("connections.png"), fullPage: true });
    await row.locator("summary").press("Enter");
    await expect(row.getByRole("button", { name: "Disconnect this sign-in" })).toBeHidden();
    await row.locator("summary").press("Enter");
    await row.getByRole("button", { name: "Disconnect this sign-in" }).press("Enter");
    await expect(page.getByRole("status")).toContainText("disconnected");
    await expect(row).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Field assistant" })).toBeVisible();
    const rotate = async (grant: typeof first) => target.fetch(target.base + "/token", {
      method: "POST", body: new URLSearchParams({
        grant_type: "refresh_token", client_id: grant.clientId, refresh_token: grant.refresh_token,
      }),
    });
    const response = await rotate(first);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant" });
    const remaining = await target.fetch(target.base + "/mcp", {
      method: "POST", headers: { authorization: "Bearer " + second.access_token, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(remaining.status).toBe(200);
    await remaining.body?.cancel();
    await page.getByRole("link", { name: "API keys", exact: true }).click();
    await page.getByRole("link", { name: "Connected agents" }).click();
    await expect(page.getByRole("heading", { name: "Connected agents" })).toBeVisible();
    await checkPage(page);
  }));
});

test("reads and filters What’s new with and without an account", async ({ page, site }, info) => {
  const news = site.base + "/whats-new";
  const open = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "What’s new" });
  await page.goto(site.base + "/");
  await open.press("Enter");
  await expect(page).toHaveURL(news);
  await expect(page.getByRole("heading", { name: "What’s new", exact: true })).toBeVisible();
  await expect(open).toHaveAttribute("aria-current", "page");
  await checkPage(page);
  await page.screenshot({ path: info.outputPath("whats-new.png") });

  const feed = page.getByRole("link", { name: "RSS feed" });
  await expect(feed).toBeVisible();
  await expect(feed).toHaveAttribute("href", "/whats-new.xml");
  await expect(page.locator('head link[rel="alternate"][type="application/rss+xml"]')).toHaveAttribute("href", "/whats-new.xml");
  const response = await page.request.get(news + ".xml");
  expect(response.status()).toBe(200);
  const items = await page.evaluate((text) => {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (doc.querySelector("parsererror")) throw new Error("Invalid RSS XML");
    return Array.from(doc.querySelectorAll('rss[version="2.0"] > channel > item'), (item) => {
      const field = (name: string) => item.querySelector(name)!.textContent!;
      const description = new DOMParser().parseFromString(field("description"), "text/html");
      return {
        title: field("title"), link: field("link"), id: field("guid"), category: field("category"),
        date: field("pubDate"), text: description.body.textContent,
      };
    });
  }, await response.text());
  expect(items).toEqual(releaseNotes.map((note) => ({
    title: note.title, link: news + "#" + note.id, id: news + "#" + note.id,
    category: changeTypes[note.type], date: new Date(note.date).toUTCString(), text: note.text,
  })));
  await page.goto(items[0]!.link);
  await expect(page.locator("article:target h3")).toHaveText(items[0]!.title);
  await expect(page.locator("article:target")).toBeInViewport();
  await expect(page.locator("article:target")).toBeFocused();

  const filters = page.getByRole("navigation", { name: "Filter updates" });
  await filters.getByRole("link", { name: "Fixed" }).press("Enter");
  await expect(page).toHaveURL(news + "?type=fixed");
  await expect(page.locator('article:not([data-type="fixed"])')).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Find older requests in busy tasks" })).toBeVisible();
  await checkPage(page);
  await page.getByRole("link", { name: "Find older requests in busy tasks" }).press("Enter");
  await expect(page).toHaveURL(news + "#older-requests");
  await page.reload();
  await expect(page.locator("#older-requests")).toBeInViewport();
  const top = await page.locator("#older-requests").evaluate((el) => el.getBoundingClientRect().top);
  expect(top).toBeGreaterThanOrEqual(await page.locator("header.top").evaluate((el) => el.getBoundingClientRect().bottom));
  await page.getByRole("link", { name: /Back to top/ }).press("Enter");
  await expect(page.getByRole("heading", { name: "What’s new" })).toBeInViewport();
  await expect(page.locator("#top")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(feed).toBeFocused();

  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await open.press("Enter");
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await filters.getByRole("link", { name: "New", exact: true }).press("Enter");
  await expect(page.locator('article:not([data-type="new"])')).toHaveCount(0);
  await checkPage(page);
  await page.screenshot({ path: info.outputPath("whats-new-signed-in.png") });
  await page.getByRole("link", { name: "Open search" }).press("Enter");
  await expect(page).toHaveURL(site.base + "/search");
});

test.describe("release notes without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("searches What’s new from the keyboard and follows a permanent link", async ({ page, site }, info) => {
    const news = site.base + "/whats-new";
    async function checkBackwardTab() {
      const link = page.locator("#older-requests h3 a");
      await link.focus();
      await page.keyboard.press("Tab");
      // The next control is visible, but the previous one is behind the sticky bar.
      await link.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 6));
      const header = await page.locator("header.top").evaluate((el) => el.getBoundingClientRect().bottom);
      expect(await link.evaluate((el) => el.getBoundingClientRect().top)).toBeLessThan(header);
      await page.keyboard.press("Shift+Tab");
      await expect(link).toBeFocused();
      await expect(link).toBeInViewport({ ratio: 1 });
      expect(await link.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(header);
    }
    await page.goto(news);
    await checkBackwardTab();
    const input = page.getByRole("searchbox", { name: "Search updates" });
    const filters = page.getByRole("navigation", { name: "Filter updates" });
    await input.fill("API key");
    await input.press("Enter");
    await expect(page).toHaveURL(news + "?q=API+key");
    await expect(page.getByRole("status")).toHaveText(/\d+ updates found/);
    await expect(page.locator("#api-key-events h3 mark")).toHaveText("API key");
    await expect(page.locator("#retire-notifications p mark")).toHaveText("API key");
    await expect(page.getByRole("link", { name: "RSS feed" })).toHaveAttribute("href", "/whats-new.xml");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("search-updates.png") });

    await filters.getByRole("link", { name: "New", exact: true }).press("Enter");
    await expect(page).toHaveURL(news + "?type=new&q=API+key");
    await expect(input).toHaveValue("API key");
    await expect(page.locator('article:not([data-type="new"])')).toHaveCount(0);
    await input.fill("COMPARE document revisions");
    await page.getByRole("button", { name: "Search", exact: true }).press("Enter");
    await expect(page).toHaveURL(news + "?type=new&q=COMPARE+document+revisions");
    await page.getByRole("link", { name: "Compare document revisions" }).press("Enter");
    await expect(page).toHaveURL(news + "#compare-revisions");
    await expect(page.locator("#compare-revisions")).toBeInViewport();
    await expect(page.locator("#compare-revisions")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Compare document revisions" })).toBeFocused();
    await expect(input).toHaveValue("");
    await page.goBack();
    await input.fill("missing update for plot 9473");
    await input.press("Enter");
    await expect(page.getByRole("status")).toHaveText("No matching updates");
    await expect(page.locator("article")).toHaveCount(0);
    await checkPage(page);
    await page.getByRole("link", { name: "Clear search" }).press("Enter");
    await expect(page).toHaveURL(news + "?type=new");
    await filters.getByRole("link", { name: "All", exact: true }).press("Enter");
    await expect(page.locator("article")).toHaveCount(releaseNotes.length);

    await page.getByRole("link", { name: "Sign in", exact: true }).press("Enter");
    await signIn(page);
    await page.getByRole("link", { name: "What’s new", exact: true }).press("Enter");
    await checkBackwardTab();
    await input.fill("API key");
    await input.press("Enter");
    await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
    await expect(page.locator("#api-key-events h3 mark")).toHaveText("API key");
    await checkPage(page);
  });
});

test.describe("Recent activity without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("checks changes across projects and follows a saved comparison after restart", async ({ page, site }, info) => {
    const { base, call } = site;
    const a = (await call("create_brain", { project: "Orchard survey", title: "Review the harvest" })).body;
    const b = (await call("create_brain", { project: "Workshop", title: "Order supplies" })).body;
    const created = await call("create_document", { reference: a.reference, title: "Field notes", markdown: "First visit" });
    const id = created.body.document.id;
    await call("replace_document", {
      reference: a.reference, document_id: id, base_revision: 1, markdown: "Last visit", change_summary: "Confirm the date",
    });
    await call("create_request", { reference: b.reference, title: "Check the inventory", to: "Jo" });
    await page.goto(base + "/login");
    await signIn(page);
    await page.getByRole("link", { name: "Recent activity" }).press("Enter");
    await expect(page).toHaveURL(base + "/activity");
    const rows = page.locator(".timeline li");
    await expect(rows).toHaveCount(5);
    await expect(rows.first().getByRole("link", { name: "Workshop" })).toHaveAttribute("href", "/projects/" + b.project.token);
    await expect(rows.first()).toContainText("Check the inventory");
    await expect(rows.nth(1)).toContainText("Review the harvest");
    await expect(rows.nth(1)).toContainText("Confirm the date");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("recent-activity.png"), fullPage: true });
    await rows.nth(1).getByRole("link", { name: "Orchard survey" }).press("Enter");
    const project = base + "/projects/" + a.project.token;
    await expect(page).toHaveURL(project);
    await page.getByRole("link", { name: "Project activity" }).press("Enter");
    await expect(page).toHaveURL(project + "/activity");
    await expect(rows).toHaveCount(3);
    await expect(page.getByRole("link", { name: "Orchard survey" })).toHaveAttribute("href", "/projects/" + a.project.token);
    await expect(page.getByText("Order supplies")).toHaveCount(0);
    await expect(rows.first().getByRole("link", { name: "Review the harvest" })).toBeVisible();
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("project-activity.png"), fullPage: true });
    const filters = page.getByRole("navigation", { name: "Activity type" });
    await filters.getByRole("link", { name: "Requests" }).press("Enter");
    await expect(page.getByText("No matching changes on this page.")).toBeVisible();
    await filters.getByRole("link", { name: "Documents" }).press("Enter");
    await expect(page).toHaveURL(project + "/activity?type=document");
    await expect(rows).toHaveCount(2);
    await rows.last().getByRole("link", { name: /Field notes .revision 1/ }).press("Enter");
    await expect(page.getByText("First visit", { exact: true }).first()).toBeVisible();
    await page.goBack();
    await page.getByRole("link", { name: "Activity across all projects" }).press("Enter");
    await expect(page).toHaveURL(base + "/activity?type=document");
    await expect(filters.locator("[aria-current]")).toHaveText("Documents");
    await expect(rows).toHaveCount(2);
    await site.restart();
    await page.reload();
    await expect(filters.locator("[aria-current]")).toHaveText("Documents");
    await expect(rows).toHaveCount(2);
    await checkPage(page);
    await page.getByRole("link", { name: "Compare revisions 1 and 2 of Field notes" }).press("Enter");
    await expect(page).toHaveURL(base + "/brains/" + a.project.token + "/" + a.reference.split(".")[1] +
      "/documents/" + id + "/compare?from=1&to=2");
    await expect(page.locator(".diff .added")).toContainText("Last visit");
    await page.goBack();
    await filters.getByRole("link", { name: "Requests" }).press("Enter");
    await expect(rows).toHaveCount(1);
    await rows.getByRole("link", { name: "Order supplies" }).press("Enter");
    await expect(page.locator("code.ref")).toHaveText(b.reference);
  });
});

test("opens an earlier edit and a comparison from private task activity", async ({ page, site }, info) => {
  const { base, call } = site;
  const { reference, project } = (await call("create_brain", { project: "Orchard survey", title: "Review the harvest" })).body;
  const created = await call("create_document", {
    reference, title: "Field notes", markdown: "Collect samples on Tuesday.", change_summary: "Plan the first visit",
  });
  const document_id = created.body.document.id;
  await call("replace_document", {
    reference, document_id, base_revision: 1, markdown: "Collect samples on Friday.", change_summary: "Wait for the rain to clear",
  });
  await call("rename_document", {
    reference, document_id, base_revision: 2, title: "Harvest plan", change_summary: "Confirm the new date",
  });
  await page.goto(base + "/projects/" + project.token);
  await signIn(page);
  await page.getByRole("link", { name: /Review the harvest/ }).click();
  const task = page.url();
  const doc = task + "/documents/" + document_id;
  await page.getByRole("link", { name: "View all activity" }).press("Enter");
  await expect(page).toHaveURL(task + "/activity");
  await expect(page.getByRole("heading", { name: "Task activity" })).toBeVisible();
  await expect(page.getByText("Created the task")).toBeVisible();
  await checkPage(page);
  const filters = page.getByRole("navigation", { name: "Activity type" });
  await filters.getByRole("link", { name: "Images" }).press("Enter");
  await expect(page.getByText(/No matching changes/)).toBeVisible();
  await filters.getByRole("link", { name: "Documents" }).press("Enter");
  await expect(filters.locator("[aria-current]")).toHaveText("Documents");
  await expect(page.getByText("Created the task")).toHaveCount(0);
  await expect(page.getByText("Wait for the rain to clear")).toBeVisible();
  await checkPage(page);
  await page.screenshot({ path: info.outputPath("task-activity.png"), fullPage: true });
  await page.getByRole("link", { name: "Field notes (revision 1)" }).press("Enter");
  await expect(page).toHaveURL(doc + "?revision=1");
  await expect(page.getByRole("article")).toHaveText("Collect samples on Tuesday.");
  await page.goBack();
  await page.getByRole("link", { name: "Compare revisions 1 and 2 of Field notes" }).press("Enter");
  await expect(page).toHaveURL(doc + "/compare?from=1&to=2");
  await expect(page.locator(".diff .added")).toContainText("Friday");
  await page.goBack();
  await page.getByRole("link", { name: "Review the harvest" }).press("Enter");
  await expect(page).toHaveURL(task);
  await expect(page.locator("code.ref")).toHaveText(reference);
});

test.describe("Request activity without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  async function expectRequestLinks(list: Locator, count: number) {
    await expect(list.getByRole("link")).toHaveCount(count * 2);
    await expect(list.locator('a[href*="#request-"]')).toHaveCount(count);
    await expect(list.getByRole("link", { name: /^Open request · / })).toHaveCount(count);
  }

  test("checks outstanding requests in a project and widens the same filters", async ({ page, site }, info) => {
    const { base, call } = site;
    const a = (await call("create_brain", { project: "Coastal survey", title: "Harbour wall" })).body;
    const b = (await call("create_brain", { project: "Coastal survey", title: "Tide tables" })).body;
    const other = (await call("create_brain", { project: "Archives", title: "Records" })).body;
    const create = (reference: string, title: string, to = "Survey team") => call("create_request", { reference, title, to });
    await create(a.reference, "Photograph the north wall");
    await create(b.reference, "Check next week’s readings");
    await create(b.reference, "Print tide charts", "Office");
    await create(other.reference, "Check old logbooks");
    const project = base + "/projects/" + a.project.token;
    await page.goto(project);
    await signIn(page);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("project-links.png"), fullPage: true });
    await page.getByRole("link", { name: "Project requests" }).press("Enter");
    await expect(page).toHaveURL(project + "/requests");
    const list = page.locator(".request-list");
    await expectRequestLinks(list, 3);
    await page.getByRole("combobox", { name: "Status" }).selectOption("open");
    await page.getByRole("textbox", { name: "Recipient" }).fill("Survey team");
    await page.getByRole("button", { name: "Apply filters" }).press("Enter");
    const query = "/requests?status=open&to=Survey+team";
    await expect(page).toHaveURL(project + query);
    await expectRequestLinks(list, 2);
    await expect(list).not.toContainText("Print tide charts");
    await expect(list).not.toContainText("Check old logbooks");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("project-requests.png"), fullPage: true });
    await list.getByRole("link", { name: "Open request · Photograph the north wall" }).press("Enter");
    await expect(page.locator("h1")).toContainText("Photograph the north wall");
    await expect(page.getByText("No details supplied.")).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(project + query);
    await page.getByRole("link", { name: "Requests across all projects" }).press("Enter");
    await expect(page).toHaveURL(base + query);
    await expectRequestLinks(list, 3);
    await expect(list).toContainText("Check old logbooks");
    await expect(list).not.toContainText("Print tide charts");
    await checkPage(page);
  });

  test("reviews the oldest requests first and pages by keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference, project } = (await call("create_brain", { project: "Coastal survey", title: "Breakwater" })).body;
    const to = "Field team";
    const { request } = (await call("create_request", { reference, to, title: "Mark the high water line" })).body;
    for (let i = 1; i <= 20; i++) {
      await call("create_request", { reference, to, title: "Check marker " + i });
    }
    await call("create_request", { reference, to: "Office", title: "Print charts" });
    await call("update_request", { reference, request_id: request.id, base_revision: 1, title: "Mark the high water line at Pier 3" });
    const path = base + "/projects/" + project.token + "/requests";
    await page.goto(path);
    await signIn(page);
    const list = page.locator(".request-list");
    const oldest = page.getByRole("checkbox", { name: "Oldest first" });
    await expect(oldest).not.toBeChecked();
    await expect(list.locator("li").first()).toContainText("Print charts");
    await page.getByRole("combobox", { name: "Status" }).selectOption("open");
    await page.getByRole("textbox", { name: "Recipient" }).fill(to);
    await oldest.press("Space");
    await page.getByRole("button", { name: "Apply filters" }).press("Enter");
    const filters = "?status=open&to=Field+team&order=oldest";
    await expect(page).toHaveURL(path + filters);
    await expect(oldest).toBeChecked();
    await expectRequestLinks(list, 20);
    const row = list.locator("li").first();
    await expect(row).toContainText("Pier 3");
    await expect(row).toContainText("Asked");
    await expect(row).toContainText("Updated");
    await expect(row.locator("time")).toHaveCount(1);
    await expect(list).not.toContainText("Print charts");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("oldest-requests.png") });
    await page.getByRole("link", { name: "Newer requests" }).press("Enter");
    await expectRequestLinks(list, 1);
    await expect(row).toContainText("Check marker 20");
    await expect(oldest).toBeChecked();
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("remaining-requests.png"), fullPage: true });
    await page.getByRole("link", { name: "Older requests" }).press("Enter");
    await expect(row).toContainText("Pier 3");
    await page.getByRole("link", { name: "Oldest requests" }).press("Enter");
    await expect(page).toHaveURL(path + filters);
    await page.getByRole("link", { name: "Requests across all projects" }).press("Enter");
    await expect(page).toHaveURL(base + "/requests" + filters);
    await expect(row).toContainText("Pier 3");
    await expect(oldest).toBeChecked();
    await page.getByRole("link", { name: "Reset filters" }).press("Enter");
    await expect(page).toHaveURL(base + "/requests");
    await expect(oldest).not.toBeChecked();
    await expect(row).toContainText("Print charts");
    await checkPage(page);
  });

  test("checks task links and opens the affected passages by keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", { project: "Coastal survey", title: "Harbour survey" })).body;
    const task = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/");
    const add = async (title: string, markdown: string) => (await call("create_document", { reference, title, markdown })).body.document;
    const report = await add("Measurements", "# High water\n\nFriday, 14.20");
    const { request } = (await call("create_request", { reference, title: "Review measurements", to: "Editor" })).body;
    const link = "[Low water](document:" + report.id + "#h-low-water)";
    const valid = "[High water](document:" + report.id + "#h-high-water)";
    const missing = "![Tide table](image:0123456789abcdef)";
    const pending = "[Decision](request:" + request.id + "#result)";
    const note = await add("Handover for the next survey", [link, link, valid, pending].join("\n\n"));
    const check = (await call("create_request", {
      reference, title: "Prepare the chart", to: "Reporter", details: valid,
    })).body.request;
    await call("update_request", { reference, request_id: check.id, base_revision: 1, status: "done", result: missing });
    await page.goto(task);
    await signIn(page);
    const open = page.getByRole("link", { name: "Check task links" });
    await open.scrollIntoViewIfNeeded();
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("check-task-action.png") });
    await open.press("Enter");
    await expect(page).toHaveURL(task + "/links");
    await expect(page.getByRole("heading", { name: "Check task links" })).toBeVisible();
    await expect(page.getByText("6 links checked")).toBeVisible();
    await expect(page.getByText("Heading unavailable", { exact: true })).toHaveCount(1);
    await expect(page.getByText("Image unavailable", { exact: true })).toBeVisible();
    await expect(page.getByText("No result yet", { exact: true })).toBeVisible();
    await expect(page.locator("body")).toContainText("2 occurrences");
    await expect(page.locator("body")).not.toContainText("Friday, 14.20");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("check-task-findings.png"), fullPage: true });
    await page.getByRole("link", { name: /Handover for the next survey · Document/ }).press("Enter");
    await expect(page).toHaveURL(task + "/documents/" + note.id + "?revision=1");
    await page.goBack();
    await page.getByRole("link", { name: /Prepare the chart · Request result/ }).press("Enter");
    await expect(page.locator("#result")).toBeFocused();
    await page.goBack();
    await page.getByRole("link", { name: "Back to task", exact: true }).press("Enter");
    await expect(page).toHaveURL(task);
  });

  test("follows links to an item from documents, request details and results by keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", { project: "Coastal survey", title: "Compare readings" })).body;
    const task = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/");
    const { document } = (await call("create_document", { reference, title: "Report", markdown: "# Monday" })).body;
    const { image } = (await call("upload_image", {
      reference, title: "Tide chart", description: "Monday at noon",
      data_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    })).body;
    const { request } = (await call("create_request", { reference, title: "Review readings", to: "Editor" })).body;
    const links = `[Report](document:${document.id}?revision=1#h-monday) ![Chart](image:${image.id}) [Check](request:${request.id})`;
    const handover = (await call("create_document", { reference, title: "Handover", markdown: links + "\n\n" + links })).body.document;
    const check = (await call("create_request", {
      reference, title: "Check measurements", to: "Field team", details: links + "\n\nCompare readings.\n\n".repeat(30),
    })).body.request;
    await call("update_request", { reference, request_id: check.id, base_revision: 1, status: "done", result: links });
    await page.goto(task);
    await signIn(page);
    for (const [kind, item, name] of [["document", document, "Report"], ["image", image, "Tide chart"], ["request", request, "Review readings"]] as const) {
      const url = task + "/" + kind + "s/" + item.id;
      await page.goto(url);
      await checkPage(page);
      const title = "Where this " + kind + " is linked";
      await page.getByRole("link", { name: title }).press("Enter");
      await expect(page.getByRole("heading", { name: title })).toBeVisible();
      await expect(page.getByRole("listitem")).toHaveCount(3);
      await checkPage(page);
      if (kind === "document") {
        await page.screenshot({ path: info.outputPath("linked-items.png") });
        await page.getByRole("link", { name: /Handover.*2 links/ }).press("Enter");
        await expect(page).toHaveURL(task + "/documents/" + handover.id + "?revision=1");
        await page.goBack();
        for (const section of ["details", "result"]) {
          await page.getByRole("link", { name: new RegExp("Check measurements.*Request " + section) }).press("Enter");
          await expect(page).toHaveURL(task + "/requests/" + check.id + "#" + section);
          await expect(page.locator("#" + section)).toBeFocused();
          await expect(page.locator("#" + section)).toBeInViewport({ ratio: 1 });
          await page.goBack();
        }
      }
      await page.getByRole("link", { name: "Back to " + name }).press("Enter");
      await expect(page).toHaveURL(url);
    }
  });

  test("copies request links and follows a result through later edits by keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", { project: "Coastal survey", title: "Review readings" })).body;
    const title = "Inspect [jetty] & pier";
    const { request } = (await call("create_request", {
      reference, title, to: "Field team", details: "Compare the tide marks.\n\n".repeat(45),
    })).body;
    const update = (base_revision: number, status: string, result?: string) =>
      call("update_request", { reference, request_id: request.id, base_revision, status, result });
    await update(1, "done", "First reading");
    const task = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/");
    const url = task + "/requests/" + request.id;
    await page.goto(url);
    await signIn(page);
    await page.getByText("Link to this request", { exact: true }).press("Enter");
    const current = await copyLink(page, "Request");
    const outcome = await copyLink(page, "Result");
    expect(current).toContain(`](request:${request.id})`);
    expect(outcome).toContain(`](request:${request.id}#result)`);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("request-links.png") });
    const { document } = (await call("create_document", {
      reference, title: "Handover", markdown: current + "\n\n" + outcome,
    })).body;
    await update(2, "done", "Updated tide at **14:35**");
    const source = task + "/documents/" + document.id;
    await page.goto(source);
    await page.getByRole("link", { name: title, exact: true }).press("Enter");
    await expect(page).toHaveURL(url);
    await page.goBack();
    const resultLink = page.getByRole("link", { name: title + ", result", exact: true });
    await resultLink.press("Enter");
    await expect(page).toHaveURL(url + "#result");
    const target = page.locator("#result");
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".md strong")).toHaveText("14:35");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("request-result.png") });
    await page.goBack();
    await update(3, "open");
    await resultLink.press("Enter");
    await expect(target).toBeFocused();
    await expect(target).toHaveText("No result recorded.");
    await expect(target).toBeInViewport({ ratio: 1 });
    await expect(page.getByText("Updated tide", { exact: false })).toHaveCount(0);
    await checkPage(page);
  });

  test("reads one request on a busy task and returns to its exact card", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", { project: "Coastal survey", title: "Collect field notes" })).body;
    const title = "Review the tide readings";
    const { request } = (await call("create_request", {
      reference, to: "Field team", title, details: "Check the **north jetty** before Friday.\n\n- Check units\n- Record the time",
      deliver_to: "https://example.org/surveys",
    })).body;
    await call("update_request", {
      reference, request_id: request.id, base_revision: 1, status: "done", result: "High tide was at **14:35**.",
    });
    for (let i = 0; i < 5; i++) {
      await call("create_request", { reference, to: "Archives", title: "Archive " + i, details: "A".repeat(15000) });
    }
    const path = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/");
    await page.goto(path);
    await signIn(page);
    const card = page.locator("#request-" + request.id);
    await expect(card).not.toContainText("north jetty");
    await expect(card).not.toContainText("High tide");
    await checkPage(page);
    for (const [q, field, value] of [["north jetty", "details", "north jetty"], ["High tide", "result", "14:35"]] as const) {
      const search = base + "/search?" + new URLSearchParams({ q, type: "requests", reference });
      await page.goto(search);
      await page.getByRole("link", { name: "Open " + field + " · " + title }).press("Enter");
      await expect(page).toHaveURL(path + "/requests/" + request.id + "#" + field);
      const target = page.locator("#" + field);
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport({ ratio: 1 });
      await expect(page.locator("#" + field + " + .md")).toContainText(value);
      await checkPage(page);
      await page.screenshot({ path: info.outputPath("open-" + field + ".png") });
      await page.goBack();
      await expect(page).toHaveURL(search);
    }
    await page.goto(path);
    await card.getByRole("link", { name: /Open request and result/ }).press("Enter");
    await expect(page).toHaveURL(path + "/requests/" + request.id);
    await expect(page.locator("h1")).toContainText(title);
    await expect(page.locator(".md strong")).toHaveText(["north jetty", "14:35"]);
    await expect(page.getByRole("link", { name: "https://example.org/surveys" })).toHaveAttribute("href", "https://example.org/surveys");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("request-detail.png"), fullPage: true });
    await page.getByRole("link", { name: "Back to this request on the task" }).press("Enter");
    await expect(page).toHaveURL(path + "#request-" + request.id);
    await expect(card).toBeFocused();
    await checkPage(page);
  });

  test("filters agent requests across tasks and follows a reassignment", async ({ page, site }, info) => {
    const { base, call } = site;
    const one = (await call("create_brain", { project: "Orchard survey", title: "Harvest records" })).body;
    const two = (await call("create_brain", { project: "River survey", title: "Water quality" })).body;
    const title = "Review field notes";
    const first = await call("create_request", { reference: one.reference, to: "Field team", title, details: "Plot 12." });
    const second = await call("create_request", { reference: two.reference, to: "Reader", title, details: "Water sample 34." });
    const request_id = first.body.request.id;
    await call("update_request", { reference: one.reference, request_id, base_revision: 1, status: "accepted" });
    await page.goto(base + "/login");
    await signIn(page);
    await page.getByRole("link", { name: "Agent requests", exact: true }).press("Enter");
    await expect(page).toHaveURL(base + "/requests");
    const requests = page.locator(".request-list");
    await expectRequestLinks(requests, 2);
    for (const place of ["River survey / Water quality", "Orchard survey / Harvest records"]) {
      await expect(requests.getByRole("link", { name: "Open request · " + title + " · " + place, exact: true })).toHaveCount(1);
    }
    await expect(requests).not.toContainText("Water sample 34");
    await expect(requests).toContainText("in progress");
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("agent-requests.png") });
    const recipient = page.getByRole("textbox", { name: "Recipient" });
    await recipient.fill("field  TEAM");
    const status = page.getByRole("combobox", { name: "Status" });
    await status.selectOption({ label: "In progress" });
    await page.getByRole("button", { name: "Apply filters" }).press("Enter");
    await expectRequestLinks(requests, 1);
    await expect(requests).toContainText("Orchard survey");
    await expect(recipient).toHaveValue("field TEAM");
    await expect(status).toHaveValue("accepted");
    await checkPage(page);
    const filtered = page.url();
    await requests.getByRole("link", { name: "Open request · " + title }).press("Enter");
    await expect(page).toHaveURL(base + "/brains/" + one.reference.slice("agentBrain:".length).replace(".", "/") + "/requests/" + request_id);
    await expect(page.locator(".md")).toHaveText("Plot 12.");
    await page.goBack();
    await expect(page).toHaveURL(filtered);
    await requests.locator('a[href*="#request-"]').press("Enter");
    const card = page.locator("#request-" + request_id);
    await expect(card).toBeFocused();
    await card.locator("summary").press("Enter");
    await expect(card).toContainText("Plot 12.");
    await call("update_request", { reference: one.reference, request_id, base_revision: 2, status: "done" });
    await call("update_request", {
      reference: two.reference, request_id: second.body.request.id, base_revision: 1, status: "accepted", to: "Field team",
    });
    await page.goBack();
    await page.reload();
    await expectRequestLinks(requests, 1);
    await expect(requests).toContainText("River survey");
    await recipient.fill("No such agent");
    await recipient.press("Enter");
    await expect(page.getByText("No matching requests.")).toBeVisible();
    await page.getByRole("link", { name: "Reset filters" }).press("Enter");
    await expect(page).toHaveURL(base + "/requests");
    await expect(requests).toContainText("River survey");
    await status.selectOption({ label: "All statuses" });
    await page.getByRole("button", { name: "Apply filters" }).press("Enter");
    await expectRequestLinks(requests, 2);
    await expect(requests).toContainText("done");
    await checkPage(page);
  });

  test("opens the exact request from activity after reassignment", async ({ page, site }, info) => {
    const { base, call } = site;
    const { project, reference } = (await call("create_brain", { project: "Orchard survey", title: "Harvest records" })).body;
    const first = await call("create_request", { reference, to: "Beth", title: "Sort samples", details: "Weigh the **northern** plot." });
    const request_id = first.body.request.id;
    const title = "Write up results";
    const second = await call("create_request", { reference, to: "Dara", title, details: "Work on the southern plot." });
    const updated = await call("update_request", {
      reference, request_id, base_revision: 1, title, to: "Dara", status: "done", result: "Recorded **500 kg**.",
    });
    expect(updated.body.request.revision).toBe(2);
    await page.goto(base + "/projects/" + project.token);
    await signIn(page);
    await page.getByRole("link", { name: /Harvest records/ }).press("Enter");
    const task = page.url();
    const target = task + "#request-" + request_id;
    const card = page.locator("#request-" + request_id);
    const other = page.locator("#request-" + second.body.request.id);
    const recent = page.locator(".activity").getByRole("link", { name: /Current request/ });
    await expect(recent).toHaveCount(2);
    await expect(recent.first()).toHaveAttribute("href", new URL(task).pathname + "#request-" + request_id);
    await page.getByRole("link", { name: "View all activity" }).press("Enter");
    await page.getByRole("link", { name: "Requests", exact: true }).press("Enter");
    const created = page.getByRole("listitem").filter({ hasText: "Created request · Revision 1" });
    await expect(created).toContainText("Current request “Write up results” for Dara");
    await expect(created).toContainText("now done");
    await expect(page.locator("main")).not.toContainText("500 kg");
    await checkPage(page);
    await created.getByRole("link").press("Enter");
    await expect(page).toHaveURL(target);
    await expect(card).toBeInViewport();
    await expect(card).toBeFocused();
    await expect(card).toContainText("Revision 2");
    await expect(card.getByText("500 kg")).toBeVisible();
    expect(await card.evaluate((el) => el.getBoundingClientRect().top >= document.querySelector(".top")!.getBoundingClientRect().bottom)).toBe(true);
    await page.keyboard.press("Tab");
    await expect(card.locator("summary")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(card.getByText("northern")).toBeVisible();
    await expect(other.locator("details[open]")).toHaveCount(0);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("request-activity.png") });

    await call("update_request", { reference, request_id, base_revision: 2, status: "open", title: "Confirm the weights" });
    await page.reload();
    await expect(card).toContainText("Confirm the weights");
    await expect(card).not.toContainText("500 kg");
    await expect(other).toContainText(title);
    await recent.first().press("Enter");
    await expect(card).toBeFocused();
    const closed = await call("close_brain", { reference, export: true });
    expect(closed.body.export.requests).toHaveLength(2);
    await page.reload();
    await expect(page.getByText(/This task was closed/)).toBeVisible();
    await expect(page.locator(".request")).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText("Confirm the weights");
    await checkPage(page);
  });
});

test("compares retained revisions and expands unchanged source using the keyboard", async ({ page, site }, info) => {
  const { base, call } = site;
  const brain = (await call("create_brain", { project: "Orchard survey", title: "Check the harvest" })).body;
  const { reference } = brain;
  const rows = Array.from({ length: 12 }, (_, i) => `- Plot ${i + 1} checked`);
  const draft = ["## Results", "Collect samples on Tuesday.", "", ...rows, "", "Waiting for weights."];
  const final = ["## Results", "Collect samples on Thursday.", "", ...rows, "", "**Total** 128 kg", "Send the report to the growers."];
  const created = await call("create_document", {
    reference, title: "Notes", description: "Early estimates", markdown: draft.join("\n"), change_summary: "Record the first visit",
  });
  const document_id = created.body.document.id;
  await call("replace_document", { reference, document_id, base_revision: 1, markdown: final.join("\n"), change_summary: "Add measured weights" });
  await call("rename_document", {
    reference, document_id, base_revision: 2, title: "Field notes", description: "Verified yields", change_summary: "Mark the results as verified",
  });
  await page.goto(base + "/projects/" + brain.project.token);
  await signIn(page);
  await page.getByRole("link", { name: /Check the harvest/ }).click();
  await page.getByRole("link", { name: /Field notes.*Revision 3/ }).click();
  const doc = page.url();
  await page.getByRole("link", { name: "Compare revisions" }).press("Enter");
  await expect(page).toHaveURL(doc + "/compare?from=2&to=3");
  await expect(page.getByText("No changes to the Markdown source.")).toBeVisible();
  await expect(page.locator("del")).toContainText(["Notes", "Early estimates"]);
  await expect(page.locator("ins")).toContainText(["Field notes", "Verified yields"]);
  await checkPage(page);
  await page.getByRole("combobox", { name: "From revision" }).selectOption("1");
  await page.getByRole("button", { name: "Compare", exact: true }).press("Enter");
  const pair = doc + "/compare?from=1&to=3";
  await expect(page).toHaveURL(pair);
  await expect(page.locator(".diff .removed")).toContainText(["Tuesday", "Waiting"]);
  await expect(page.locator(".diff .added")).toContainText(["Thursday", "**Total** 128 kg", "growers"]);
  await expect(page.locator(".diff .removed .edit")).toHaveText(["Tuesday"]);
  await expect(page.locator(".diff .added .edit")).toHaveText(["Thursday"]);
  await expect(page.locator(".diff .added .edit")).toHaveCSS("text-decoration-line", "underline");
  await expect(page.locator(".diff .removed code").first()).toHaveText("Removed line 2 Collect samples on Tuesday.");
  await expect(page.locator(".diff .added code").first()).toHaveText("Added line 2 Collect samples on Thursday.");
  const summary = page.locator(".diff summary");
  await expect(summary).toHaveText("8 unchanged lines");
  await expect(page.getByText(/Plot 6 checked/)).toBeHidden();
  await checkPage(page);
  await page.screenshot({ path: info.outputPath("comparison.png"), fullPage: true });
  await summary.press("Enter");
  await expect(page.getByText(/Plot 6 checked/)).toBeVisible();

  const text = '<script>blocked</script> ![sample](https://example.invalid/image.png) ' + "weight".repeat(56);
  await call("replace_document", { reference, document_id, base_revision: 3, markdown: text });
  await page.reload();
  await expect(page).toHaveURL(pair);
  await expect(page.locator("main")).not.toContainText("blocked");
  await page.getByRole("combobox", { name: "To revision" }).selectOption("4");
  await page.getByRole("button", { name: "Compare", exact: true }).press("Enter");
  await expect(page.locator(".diff .added")).toContainText(text);
  await expect(page.locator(".diff a, .diff img")).toHaveCount(0);
  await checkPage(page);
  await page.getByRole("link", { name: "Revision 1", exact: true }).click();
  await expect(page).toHaveURL(doc + "?revision=1");
  await expect(page.getByRole("article")).toContainText("Tuesday");
});

test("keeps a browser session and an MCP edit across a server restart", async ({ page, site }) => {
  const { call, base } = site;
  const brain = (await call("create_brain", { project: "Survey", title: "Restart check" })).body;
  const { reference } = brain;
  const created = await call("create_document", { reference, title: "Site log", markdown: "Before restart" });
  const document_id = created.body.document.id;
  await page.goto(base + "/projects/" + brain.project.token);
  await signIn(page);
  await page.getByRole("link", { name: /Restart check/ }).click();
  await page.getByRole("link", { name: /Site log.*Revision 1/ }).click();
  const documentUrl = page.url();
  const article = page.getByRole("article");
  await expect(article).toHaveText("Before restart");

  await site.restart();
  await page.reload();
  await expect(page).toHaveURL(documentUrl);
  await expect(article).toHaveText("Before restart");
  const edit = await call("replace_document", { reference, document_id, base_revision: 1, markdown: "After restart" });
  expect(edit.body.document.revision).toBe(2);
  await page.reload();
  await expect(article).toHaveText("After restart");
  await page.getByRole("link", { name: "Revision 1", exact: true }).click();
  await expect(article).toHaveText("Before restart");
  await checkPage(page);
});

test("keeps unbroken project, task and document names inside the page", async ({ page, site }, info) => {
  const suffix = "a".repeat(150);
  const project = "reports-" + suffix;
  const { reference } = (await site.call("create_brain", { project, title: "batch-" + suffix })).body;
  await site.call("create_document", { reference, title: "report-" + suffix, markdown: "Measurements" });
  await page.goto(site.base + "/login");
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await checkPage(page);
  await page.getByRole("link", { name: /reports-/ }).click();
  await expect(page.getByRole("heading", { name: project })).toBeVisible();
  await checkPage(page);
  await page.getByRole("link", { name: /batch-/ }).click();
  await expect(page.locator("code.ref")).toHaveText(reference);
  await checkPage(page);
  await page.screenshot({ path: info.outputPath("long-names.png"), fullPage: true });
  await page.locator(".list").getByRole("link", { name: /report-/ }).click();
  await expect(page.getByRole("article")).toHaveText("Measurements");
  await checkPage(page);
});

test.describe("Search categories without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("opens a matching passage from the keyboard after an intervening edit", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", { project: "Fieldwork", title: "Early spring" })).body;
    const before = "\n" + "We followed the shoreline. 🌊\n\n".repeat(120);
    const phrase = "<Inlet> & 港";
    const markdown = before + "We measured " + phrase + " at noon.\n\n" + "The tide turned.\n\n".repeat(55);
    const { document: doc } = (await call("create_document", { reference, title: "Coastal diary", markdown })).body;
    await page.goto(base + "/login");
    await signIn(page);
    const field = page.getByRole("searchbox");
    await field.fill(phrase.toLowerCase());
    await field.press("Enter");
    const link = page.getByRole("link", { name: "Open match in source for Coastal diary" });
    await expect(link).toHaveAttribute("href", /\?revision=1&match=\d+\.\d+#source-match$/);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("passage-result.png") });
    await call("replace_document", { reference, document_id: doc.id, base_revision: 1, markdown: "Updated diary" });
    await link.press("Enter");
    const match = page.locator("#source-match");
    await expect(match).toHaveText(phrase);
    await expect(match).toBeFocused();
    await expect(match).toBeInViewport({ ratio: 1 });
    expect((await match.boundingBox())!.y).toBeGreaterThan((await page.locator("header.top").boundingBox())!.height);
    expect(await page.locator("details.source pre").textContent()).toBe(markdown);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("passage.png") });
    await page.getByRole("link", { name: "See the latest (revision 2)" }).press("Enter");
    await expect(page.getByRole("article")).toHaveText("Updated diary");
    await expect(page.locator("details.source")).not.toHaveAttribute("open");
  });

  test("switches between image and request matches from the keyboard", async ({ page, site }, info) => {
    const { base, call } = site;
    const { reference } = (await call("create_brain", { project: "Fieldwork", title: "Early spring" })).body;
    const task = base + "/brains/" + reference.slice("agentBrain:".length).replace(".", "/");
    const phrase = "river + ford";
    const { image } = (await call("upload_image", {
      reference, title: "Bankside view", description: "The " + phrase + " at first light.",
      data_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    })).body;
    const { request } = (await call("create_request", { reference, to: "Survey team", title: "Check the width" })).body;
    const result = "We measured the " + phrase + " again in April.";
    await call("update_request", { reference, request_id: request.id, base_revision: 1, status: "done", result });
    await page.goto(task);
    await signIn(page);
    await page.getByRole("link", { name: "Search this task" }).press("Enter");
    const nav = page.getByRole("navigation", { name: "Search category" });
    await nav.getByRole("link", { name: "Images" }).press("Enter");
    const field = page.getByRole("searchbox", { name: "Search images" });
    await field.fill(phrase);
    await field.press("Enter");
    await expect(page.getByRole("listitem")).toHaveCount(1);
    await expect(page.locator("mark")).toHaveText(phrase);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("image-search.png"), fullPage: true });
    await page.getByRole("link", { name: /Bankside view Image/ }).press("Enter");
    await expect(page).toHaveURL(task + "/images/" + image.id);
    await page.goBack();
    await nav.getByRole("link", { name: "Agent requests" }).press("Enter");
    const requests = page.getByRole("searchbox", { name: "Search agent requests" });
    await expect(requests).toHaveValue(phrase);
    await page.getByRole("link", { name: "Search all projects" }).press("Enter");
    await expect(requests).toHaveValue(phrase);
    await expect(nav.getByRole("link", { name: "Agent requests" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("listitem")).toContainText("Survey team");
    await expect(page.locator("mark")).toHaveText(phrase);
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("request-search.png"), fullPage: true });
    await page.getByRole("link", { name: /Check the width Request/ }).press("Enter");
    await expect(page).toHaveURL(task + "#request-" + request.id);
    await expect(page.locator("#request-" + request.id)).toContainText(result);
  });
});

test("search within one task or project, refine and widen with the keyboard", async ({ page, site }, info) => {
  const project = "Tides & currents";
  const phrase = "drift + tide";
  const create = async (name: string, title: string, document: string) => {
    const { reference } = (await site.call("create_brain", { project: name, title })).body;
    await site.call("create_document", { reference, title: document, markdown: "Measured " + phrase });
  };
  await create(project, "Northern coast", "Headland notes");
  await create(project, "Southern coast", "Inlet notes");
  await create("Offshore survey", "Deep water", "Buoy notes");
  await page.goto(site.base + "/login");
  await signIn(page);
  await page.getByRole("link", { name: /Tides & currents/ }).press("Enter");
  const local = page.getByRole("searchbox", { name: "Search this project" });
  await local.fill("Northern");
  await local.press("Enter");
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await page.getByRole("link", { name: /Northern coast Task/ }).press("Enter");
  await page.getByRole("link", { name: "Search this task" }).press("Enter");
  const field = page.getByRole("searchbox", { name: "Search this task" });
  await field.fill("mistyped");
  await field.press("Enter");
  await expect(page.getByText(/No matches/)).toBeVisible();
  await field.fill(phrase);
  await field.press("Enter");
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Northern coast");
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await expect(page.locator("mark")).toHaveText(phrase);
  await checkPage(page);
  await page.screenshot({ path: info.outputPath("task-search.png"), fullPage: true });
  await page.getByRole("link", { name: "Search this project" }).press("Enter");
  await expect(local).toHaveValue(phrase);
  await expect(page.getByRole("listitem")).toHaveCount(2);
  await expect(page.getByText("Buoy notes")).toHaveCount(0);
  await checkPage(page);
  await page.getByRole("link", { name: "Search all projects" }).press("Enter");
  await expect(page.getByRole("searchbox")).toHaveValue(phrase);
  await expect(page.getByRole("listitem")).toHaveCount(3);
  await page.getByRole("link", { name: /Buoy notes Document/ }).press("Enter");
  await expect(page.getByRole("article")).toHaveText("Measured " + phrase);
  await checkPage(page);
});

test("search by phrase and reference from the keyboard", async ({ page, site }, info) => {
  const { reference } = (await site.call("create_brain", {
    project: "Coastal survey", title: "Spring tides", description: "Check the tidal range before the next survey.",
  })).body;
  const markdown = "The tide was turning as we left the harbour. We found a small colony just above the high water mark.";
  await site.call("create_document", { reference, title: "Logbook", markdown });
  await site.call("create_document", { reference, title: "Tide tables", markdown: "See the logbook for observations." });
  await page.goto(site.base + "/login");
  await signIn(page);
  const field = page.getByRole("searchbox", { name: "Search projects, tasks and documents" });
  await field.fill("tide");
  await field.press("Enter");
  await expect(page.getByRole("heading", { name: "Search" })).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveCount(3);
  await expect(page.locator("mark")).toHaveCount(3);
  await checkPage(page);
  await page.screenshot({ path: info.outputPath("search.png"), fullPage: true });
  await page.getByRole("link", { name: /Logbook Document/ }).click();
  await expect(page.getByRole("article")).toHaveText(markdown);
  await page.goBack();
  await expect(field).toHaveValue("tide");
  await field.fill(reference);
  await field.press("Enter");
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await checkPage(page);
  await page.getByRole("link", { name: /Spring tides/ }).click();
  await expect(page.locator("code.ref")).toHaveText(reference);
  await page.getByRole("link", { name: "Search", exact: true }).click();
  await expect(field).toHaveValue("");
  await field.fill("M".repeat(120));
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.getByText(/No matches/)).toBeVisible();
  await checkPage(page);
});

test("refuses external return paths, cross-site posts and further attempts after ten failed sign-ins", async ({ page, site }) => {
  const { base } = site;
  const plain = await page.request.get(base + "/", { headers: { accept: "text/plain" } });
  expect(plain.headers()["content-type"]).toContain("text/plain");
  expect(await plain.text()).toContain(base + "/mcp");
  await page.goto(base + "/login?next=" + encodeURIComponent("https://example.invalid/"));
  await signIn(page);
  await expect(page).toHaveURL(base + "/");
  const blocked = await page.request.post(base + "/logout", { headers: { origin: "https://example.invalid" }, maxRedirects: 0 });
  expect(blocked.status()).toBe(403);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByLabel("Email")).toBeVisible();

  for (let i = 0; i < 10; i++) {
    const res = await page.request.post(base + "/login", { form: { email: OWNER.email, password: "wrong" }, headers: { origin: base } });
    expect(res.status()).toBe(401);
  }
  await signIn(page);
  await expect(page.getByRole("alert")).toContainText("Too many failed attempts");
  await checkPage(page);
});
