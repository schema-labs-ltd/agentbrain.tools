import { expect, test as base, type Page } from "@playwright/test";
import { connect, temporarySignIn, withCleanup } from "../scripts/test-client.js";
import { withBrowserServer } from "./browser-server.js";
import { OWNER } from "./helpers.js";

type Site = { base: string; call: Awaited<ReturnType<typeof connect>>["call"]; restart: () => Promise<void> };

export const test = base.extend<{ site: Site }>({
  site: async ({}, use) => {
    await withBrowserServer(OWNER, async (target, restart) => {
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
        await use({ base: target.base, call, restart });
      });
    });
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
