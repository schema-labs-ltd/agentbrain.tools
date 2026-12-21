import { describe, expect, it } from "vitest";
import { POLL_DEFAULT_SECONDS, POLL_MIN_SECONDS, TIMER_MAX_MS, resolvePollMs } from "../src/channel/poll-interval.js";

describe("resolvePollMs", () => {
  it("uses the default when the setting is missing or blank", () => {
    expect(resolvePollMs(undefined)).toBe(POLL_DEFAULT_SECONDS * 1000);
    expect(resolvePollMs("")).toBe(POLL_DEFAULT_SECONDS * 1000);
    expect(resolvePollMs("   ")).toBe(POLL_DEFAULT_SECONDS * 1000);
  });

  it("uses the default for malformed and non-finite values", () => {
    expect(resolvePollMs("10s")).toBe(POLL_DEFAULT_SECONDS * 1000);
    expect(resolvePollMs("abc")).toBe(POLL_DEFAULT_SECONDS * 1000);
    expect(resolvePollMs("Infinity")).toBe(POLL_DEFAULT_SECONDS * 1000);
    expect(resolvePollMs("-Infinity")).toBe(POLL_DEFAULT_SECONDS * 1000);
    expect(resolvePollMs("NaN")).toBe(POLL_DEFAULT_SECONDS * 1000);
  });

  it("keeps a normal whole-second value", () => {
    expect(resolvePollMs("30")).toBe(30_000);
  });

  it("keeps a valid fractional value at or above the minimum", () => {
    expect(resolvePollMs("2.5")).toBe(2500);
  });

  it("clamps very small and negative values to the minimum", () => {
    expect(resolvePollMs("0")).toBe(POLL_MIN_SECONDS * 1000);
    expect(resolvePollMs("0.5")).toBe(POLL_MIN_SECONDS * 1000);
    expect(resolvePollMs("-5")).toBe(POLL_MIN_SECONDS * 1000);
  });

  it("schedules up to the timer maximum and caps anything longer", () => {
    const justUnder = Math.floor(TIMER_MAX_MS / 1000);
    expect(resolvePollMs(String(justUnder))).toBe(justUnder * 1000);
    // A second past the boundary would overflow the libuv timer into a 1 ms loop.
    expect(resolvePollMs(String(justUnder + 1))).toBe(TIMER_MAX_MS);
    expect(resolvePollMs("300000000")).toBe(TIMER_MAX_MS);
  });

  it("never reports an interval outside the schedulable range", () => {
    for (const raw of [undefined, "", "  ", "10s", "abc", "Infinity", "0", "2", "2.5", "30", "300000000"]) {
      const ms = resolvePollMs(raw);
      expect(ms).toBeGreaterThanOrEqual(POLL_MIN_SECONDS * 1000);
      expect(ms).toBeLessThanOrEqual(TIMER_MAX_MS);
    }
  });
});
