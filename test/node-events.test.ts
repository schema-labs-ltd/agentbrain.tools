import { describe, expect, it } from "vitest";
import { callbackTransport } from "../src/node/server.js";

const local = { NODE_ENV: "test", PUBLIC_URL: "http://127.0.0.1:8787", EVENTS_ALLOW_INSECURE_CALLBACKS: "1" };
const fixture = { fetch: async () => new Response(null), checkCallbackUrl: async () => {} };

describe("Node webhook transport", () => {
  it("keeps private addresses out of the normal callback transport", async () => {
    const { events, fetch } = callbackTransport({ PUBLIC_URL: "http://localhost:8787" });
    expect(fetch).toBeUndefined();
    await expect(events.checkCallbackUrl(new URL("https://127.0.0.1/"))).rejects.toThrow("private");
    await expect(events.checkCallbackUrl(new URL("https://[::1]/"))).rejects.toThrow("private");
  });

  it("rejects the test flag without a separate receiver, even on local instances", () => {
    expect(() => callbackTransport(local)).toThrow("EVENTS_ALLOW_INSECURE_CALLBACKS");
    expect(() => callbackTransport({ ...local, PUBLIC_URL: "https://agentbrain.tools" })).toThrow("EVENTS_ALLOW_INSECURE_CALLBACKS");
  });

  it.each(["", "https://localhost", "http://localhost.example", "http://localhost@host.example",
    "http://127.0.0.1:90000", "http://example.com", "https://agentbrain.tools", "http://localhost/path",
  ])("rejects the receiver for PUBLIC_URL %j", (url) => {
    expect(() => callbackTransport({ ...local, PUBLIC_URL: url }, fixture)).toThrow("EVENTS_ALLOW_INSECURE_CALLBACKS");
  });

  it("requires test mode, the local origin and an explicit opt-in together", () => {
    expect(() => callbackTransport({ ...local, NODE_ENV: "production" }, fixture)).toThrow();
    expect(() => callbackTransport({ ...local, EVENTS_ALLOW_INSECURE_CALLBACKS: undefined }, fixture)).toThrow();
    expect(() => callbackTransport({ ...local, EVENTS_ALLOW_INSECURE_CALLBACKS: "0" }, fixture)).toThrow();
    for (const url of ["http://127.0.0.1:8787", "http://localhost", "http://localhost:8787/"]) {
      const transport = callbackTransport({ ...local, PUBLIC_URL: url }, fixture);
      expect(transport.fetch).toBe(fixture.fetch);
      expect(transport.events.checkCallbackUrl).toBe(fixture.checkCallbackUrl);
    }
  });
});
