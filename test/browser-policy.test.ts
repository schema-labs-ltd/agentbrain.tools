import { describe, expect, it } from "vitest";
import { WebsiteResponses } from "./browser-policy.js";

const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const headers = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": policy,
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cache-control": "private, no-cache",
  "vary": "Cookie",
  "etag": 'W/"version"',
};

describe("website responses at the test HTTPS proxy", () => {
  it("checks owner pages, private results and form errors, ignoring unrelated responses", () => {
    const checks = new WebsiteResponses();
    for (const type of ["application/rss+xml", "text/plain", "text/html-example", "image/png", "application/zip", undefined]) {
      expect(checks.inspect("GET", 200, { "content-type": type })).toBeUndefined();
    }
    expect(() => checks.verify()).toThrow("No HTML responses");
    checks.inspect("GET", 200, headers)!(Buffer.from("<p>&lt;script&gt; &amp; &lt;/script&gt;</p>"));
    checks.inspect("GET", 200, { ...headers, "cache-control": "private, no-store" });
    for (const status of [201, 400, 401, 403, 429]) {
      checks.inspect("POST", status, { ...headers, "content-type": "Text/HTML", "cache-control": "no-store", etag: undefined });
    }
    expect(() => checks.verify()).not.toThrow();
  });

  it.each(Object.keys(headers).filter((name) => name !== "content-type"))("rejects a later response without %s", (name) => {
    const checks = new WebsiteResponses();
    checks.inspect("GET", 200, headers);
    checks.inspect("GET", 200, { ...headers, [name]: undefined });
    expect(() => checks.verify()).toThrow(new RegExp("HTML response 2 .*" + name, "i"));
  });

  it.each([
    ["content-security-policy", policy.replace("form-action 'self'", "form-action 'self' https:")],
    ["content-security-policy", policy.replace("frame-ancestors 'none'", "frame-ancestors 'self'")],
    ["content-security-policy", policy + "; script-src 'unsafe-inline'"],
    ["content-security-policy", "default-src *; " + policy],
    ["x-frame-options", "SAMEORIGIN"],
    ["x-content-type-options", "sniff"],
    ["referrer-policy", "unsafe-url"],
    ["cache-control", "public, no-cache"],
    ["cache-control", "private"],
    ["vary", "Accept, Cookie-Other"],
    ["content-encoding", "gzip"],
  ])("flags an unexpected %s value", (name, value) => {
    const checks = new WebsiteResponses();
    checks.inspect("GET", 200, { ...headers, [name]: value });
    expect(() => checks.verify()).toThrow(name);
  });

  it("requires a separate no-referrer, no-store policy only on the consent form", () => {
    const consent = {
      ...headers, "cache-control": "no-store", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    };
    const checks = new WebsiteResponses();
    checks.inspect("GET", 200, consent, true);
    checks.inspect("POST", 401, consent, true);
    expect(() => checks.verify()).not.toThrow();
    checks.inspect("GET", 200, headers, true);
    checks.inspect("GET", 200, consent);
    expect(() => checks.verify()).toThrow(/response 3 .*cache-control/);
    expect(() => checks.verify()).toThrow(/response 3 .*referrer-policy/);
    expect(() => checks.verify()).toThrow(/response 4 .*content-security-policy/);
  });

  it("requires exactly local pictures when external loading is blocked, and the usual policy otherwise", () => {
    const checks = new WebsiteResponses();
    const local = { ...headers, "content-security-policy": policy.replace(" https: data:", "") };
    checks.inspect("GET", 200, local, false, true);
    expect(() => checks.verify()).not.toThrow();
    checks.inspect("GET", 200, headers, false, true);
    checks.inspect("GET", 200, local);
    expect(() => checks.verify()).toThrow(/response 2 .*content-security-policy/);
    expect(() => checks.verify()).toThrow(/response 3 .*content-security-policy/);
  });

  it("reports duplicate policy headers safely", () => {
    const checks = new WebsiteResponses();
    checks.inspect("GET", 200, { ...headers, "content-security-policy": [policy, "private"] });
    expect(() => checks.verify()).toThrow("content-security-policy");
    expect(() => checks.verify()).not.toThrow(/private/);
  });

  it("requires no-store on form responses", () => {
    const checks = new WebsiteResponses();
    checks.inspect("POST", 403, headers);
    expect(() => checks.verify()).toThrow(/403.*cache-control/);
  });

  it("detects a script tag even across chunks, without retaining private details in diagnostics", () => {
    const full = Buffer.from('<p>private field 🧩</p><sCrIPt src="/private-link?private-query">private body</sCrIPt>');
    for (let pos = 0; pos <= full.length; pos++) {
      const checks = new WebsiteResponses();
      const chunk = checks.inspect("POST", 401, {
        ...headers, "set-cookie": ["private session"], "content-security-policy": "private policy", "cache-control": "no-store",
      })!;
      chunk(full.subarray(0, pos));
      chunk(full.subarray(pos));
      expect(() => checks.verify()).toThrow("content-security-policy");
      expect(() => checks.verify()).toThrow("script");
      expect(() => checks.verify()).not.toThrow(/private|session|query|field/);
    }
  });
});
