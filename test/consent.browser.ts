import { expect } from "@playwright/test";
import { CLERK_SIGNIN_JS, CLERK_SIGNIN_URL } from "../src/core/clerkui.js";
import { sha256Base64Url } from "../src/core/crypto.js";
import { ALL_SCOPES } from "../src/core/oauth.js";
import { clerkPageHeaders, consentPage } from "../src/core/pages.js";
import { checkPage, signIn, test } from "./browser-fixture.js";
import { OWNER } from "./helpers.js";

test.describe("OAuth consent with a password", () => {
  test.use({ javaScriptEnabled: false });

  test("chooses read-only by keyboard, retries and reviews the resulting sign-in", async ({ page, site }, info) => {
    const { base } = site;
    const redirect_uri = "http://127.0.0.1:9999/callback";
    const registration = await page.request.post(base + "/register", {
      data: { client_name: "Review tools", redirect_uris: [redirect_uri], token_endpoint_auth_method: "none" },
    });
    expect(registration.status()).toBe(201);
    const { client_id } = await registration.json();
    await registration.dispose();
    const verifier = "v".repeat(43);
    const resource = base + "/mcp";
    const params = new URLSearchParams({
      response_type: "code", client_id, redirect_uri, resource, code_challenge_method: "S256",
      code_challenge: await sha256Base64Url(verifier),
    });
    await page.goto(base + "/authorize?" + params);
    const requested = page.getByRole("radio", { name: "All requested permissions" });
    const reader = page.getByRole("radio", { name: "Read only" });
    const allow = page.getByRole("button", { name: "Allow" });
    await expect(requested).toBeChecked();
    await requested.press("ArrowDown");
    const editor = page.getByRole("radio", { name: "Read and write without closing tasks" });
    await expect(editor).toBeChecked();
    await editor.press("ArrowDown");
    await expect(reader).toBeChecked();
    await checkPage(page);
    await page.screenshot({ path: info.outputPath("permissions.png"), fullPage: true });
    await page.getByLabel("Email").fill(OWNER.email);
    await page.getByLabel("Password").fill("mistyped");
    await allow.press("Enter");
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(reader).toBeChecked();
    await checkPage(page);

    // Stop at the server's redirect. No callback listener or browser URL with a code is needed.
    let code = "";
    await page.route(base + "/authorize", async route => {
      const response = await route.fetch({ maxRedirects: 0 });
      const location = response.headers().location;
      if (response.status() === 302 && location?.startsWith(redirect_uri + "?")) {
        code = new URL(location).searchParams.get("code") ?? "";
      }
      await response.dispose();
      await route.fulfill({ status: 303, headers: { location: base + "/login" } });
    }, { times: 1 });
    await page.getByLabel("Password").fill(OWNER.password);
    await allow.press("Enter");
    await expect(page).toHaveURL(base + "/login");
    expect(Boolean(code)).toBe(true);
    const tokens = await page.request.post(base + "/token", {
      form: { client_id, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri, resource },
    });
    expect(tokens.status()).toBe(200);
    expect((await tokens.json()).scope).toBe("brain:read");
    await tokens.dispose();

    await signIn(page);
    await page.getByRole("link", { name: "Connected agents" }).press("Enter");
    const row = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Review tools" }) });
    await expect(row).toContainText("Read projects");
    await expect(row).not.toContainText("Create projects");
    await expect(row).not.toContainText("Close tasks");
    await row.locator("summary").press("Enter");
    await row.getByRole("button", { name: "Disconnect this sign-in" }).press("Enter");
    await expect(page.getByRole("status")).toContainText("disconnected");
    await expect(row).toHaveCount(0);
  });
});

test("OAuth consent with Clerk keeps the selection through a failed token fetch", async ({ page }) => {
  // Exercise our actual page, CSP and script. The SDK and session are entirely local stand-ins.
  const base = "https://127.0.0.1:44342";
  const clerk = {
    publishableKey: "pk_test_local", scriptUrl: base + "/sdk.js", uiScriptUrl: base + "/ui.js", frontendApi: new URL(base).host,
  };
  const helper = `
    let attempts = 0;
    window.Clerk = {
      load: async () => {},
      user: { primaryEmailAddress: { emailAddress: "tester@example.invalid" } },
      session: { getToken: async () => {
        if (!attempts++) throw new Error("Temporary failure");
        return "local-session";
      } }
    };
  `;
  const posts: URLSearchParams[] = [];
  await page.route("**/*", async route => {
    const request = route.request();
    const url = request.url();
    if (url === base + "/authorize") {
      if (request.method() === "POST") {
        posts.push(new URLSearchParams(request.postData()!));
        return route.fulfill({ contentType: "text/plain", body: "Returned to agent" });
      }
      return route.fulfill({
        headers: clerkPageHeaders(clerk),
        body: consentPage({ requestId: "review", clientName: "Review tools", redirectHost: "localhost", scopes: ALL_SCOPES, clerk }),
      });
    }
    const script = url === base + CLERK_SIGNIN_URL ? CLERK_SIGNIN_JS
      : url === clerk.scriptUrl ? helper : url === clerk.uiScriptUrl ? "window.__internal_ClerkUICtor = {};" : null;
    if (script === null) return route.abort();
    return route.fulfill({ contentType: "text/javascript", body: script });
  });
  await page.goto(base + "/authorize");
  const allow = page.getByRole("button", { name: "Allow" });
  const read = page.getByRole("radio", { name: "Read only" });
  await expect(allow).toBeEnabled();
  await read.press("Space");
  await allow.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Try again");
  await expect(read).toBeChecked();
  await expect(page.getByRole("radio", { name: "All requested permissions" })).toBeEnabled();
  expect(posts).toHaveLength(0);
  await allow.press("Enter");
  await expect(page.getByText("Returned to agent")).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.getAll("decision")).toEqual(["allow-selected"]);
  expect(posts[0]!.getAll("grant")).toEqual(["read"]);
  expect(posts[0]!.getAll("clerk_token")).toEqual(["local-session"]);

  // A slow session refresh must not keep the owner from cancelling.
  await page.goto(base + "/authorize");
  await expect(allow).toBeEnabled();
  await page.evaluate(() => {
    const sdk = window as unknown as { Clerk: { session: { getToken(): Promise<string> } } };
    sdk.Clerk.session.getToken = () => new Promise(() => {});
  });
  await read.press("Space");
  await allow.press("Enter");
  await expect(allow).toBeDisabled();
  await expect(page.getByRole("radio", { name: "All requested permissions" })).toBeDisabled();
  await page.getByRole("button", { name: "Deny" }).press("Enter");
  await expect(page.getByText("Returned to agent")).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]!.getAll("decision")).toEqual(["deny"]);
  expect(posts[1]!.get("clerk_token")).toBe("");
});
