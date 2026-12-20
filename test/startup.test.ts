import { describe, expect, it } from "vitest";
import { createInstance, limitsFrom } from "../src/core/instance.js";
import { DEFAULT_LIMITS } from "../src/core/store.js";
import { openSqlite } from "../src/node/sqlite.js";
import { BASE, OWNER } from "./helpers.js";

describe("server startup", () => {
  it("rejects an invalid owner password before the first request", async () => {
    const instance = createInstance(openSqlite(":memory:"), {
      PUBLIC_URL: BASE, OWNER_EMAIL: OWNER.email, OWNER_PASSWORD: "too short",
    });
    await expect(instance.ready()).rejects.toThrow("OWNER_PASSWORD must be at least 12 characters.");
    expect(instance.store.findUserByEmail(OWNER.email)).toBeUndefined();
  });

  it("finishes owner setup before listening and reuses it on the first request", async () => {
    const instance = createInstance(openSqlite(":memory:"), {
      PUBLIC_URL: BASE, OWNER_EMAIL: OWNER.email, OWNER_PASSWORD: OWNER.password,
    });
    const setup = instance.ready();
    await setup;
    expect(instance.store.findUserByEmail(OWNER.email)).toBeDefined();
    expect((await instance.app.request(BASE + "/healthz")).status).toBe(200);
    expect(instance.ready()).toBe(setup);
  });

  it("keeps server defaults for blank Compose overrides", () => {
    expect(limitsFrom({ LIMIT_DOCUMENT_BYTES: "", LIMIT_BRAIN_IMAGES: "", LIMIT_BRAIN_REQUESTS: "" })).toEqual(DEFAULT_LIMITS);
    expect(limitsFrom({ LIMIT_DOCUMENT_BYTES: "1000", LIMIT_BRAIN_IMAGES: "4", LIMIT_BRAIN_REQUESTS: "2" }))
      .toEqual({ ...DEFAULT_LIMITS, documentBytes: 1000, brainImages: 4, brainRequests: 2 });
  });
});
