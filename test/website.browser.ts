import { readFile } from "node:fs/promises";
import { strFromU8, unzipSync } from "fflate";
import { expect } from "@playwright/test";
import { checkPage, signIn, test } from "./browser-fixture.js";
import { OWNER } from "./helpers.js";

const columns = Array.from({ length: 14 }, (_, i) => "Plot " + (i + 1));
const notes = [
  "## Autumn fieldwork",
  "The first samples are ready for the next round of measurements.",
  "| " + columns.join(" | ") + " |\n| " + columns.map(() => "---").join(" | ") + " |\n| " + columns.map((_, i) => (i + 10) + " kg").join(" | ") + " |",
  "```ts\nconst sample = '" + "orchard/".repeat(30) + "';\n```",
  "<script>untrusted</script>",
  "[Unsafe link](javascript:void) [Data link](data:text/plain,hello) ![Remote image](http://example.invalid/sample.png)",
].join("\n\n");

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
