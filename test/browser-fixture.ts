import { getRequestListener } from "@hono/node-server";
import { expect, test as base, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:https";
import { connect, temporarySignIn, withCleanup } from "../scripts/test-client.js";
import { createInstance } from "../src/core/instance.js";
import { openSqlite } from "../src/node/sqlite.js";
import { OWNER } from "./helpers.js";

type Site = { base: string; call: Awaited<ReturnType<typeof connect>>["call"] };

// Fresh test-only key and certificate in memory. Nothing secret goes into test-results.
const pem = execFileSync("openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", "-", "-out", "-",
], { stdio: ["ignore", "pipe", "ignore"] });

export const test = base.extend<{ site: Site }>({
  site: async ({}, use) => {
    const server = createServer({ cert: pem, key: pem });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing HTTPS listener.");
      const base = `https://127.0.0.1:${address.port}`;
      const { app } = createInstance(openSqlite(":memory:"), { PUBLIC_URL: base, OWNER_EMAIL: OWNER.email, OWNER_PASSWORD: OWNER.password });
      server.on("request", getRequestListener(app.fetch));

      // Use the MCP client for writes. Chromium reads the same instance over HTTPS.
      const target = { base, fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(app.fetch(new Request(input, init))) };
      await withCleanup(async (defer) => {
        const grant = await temporarySignIn(target, "Website checks", OWNER, defer);
        const { client, call } = await connect(target, grant.access_token);
        defer(() => client.close());
        defer(async () => {
          const active = await call("list_brains");
          for (const { reference } of active.body.brains) {
            const closed = await call("close_brain", { reference, export: true });
            expect(closed.body.export.reference).toBe(reference);
          }
        });
        await use({ base, call });
      });
    } finally {
      server.close();
      server.closeAllConnections();
    }
  },
});

export async function signIn(page: Page) {
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

export async function checkPage(page: Page) {
  await expect(page.locator("script")).toHaveCount(0);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `Horizontal page overflow on ${new URL(page.url()).pathname}`).toBeLessThanOrEqual(0);
}
