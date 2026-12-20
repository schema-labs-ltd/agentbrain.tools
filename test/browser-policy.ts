import type { IncomingHttpHeaders } from "node:http";

// Independent of the application headers. These scenarios always run with the built-in owner.
const directives = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src 'self' https: data:",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
];
const localImageDirectives = directives.map(d => d.startsWith("img-src ") ? "img-src 'self'" : d);
// Consent can redirect to the registering client, so it omits form-action and
// sends no referrer. The password form still forbids all scripts.
const consentDirectives = ["default-src 'none'", "style-src 'unsafe-inline'", "frame-ancestors 'none'", "base-uri 'none'"];

export class WebsiteResponses {
  private count = 0;
  private readonly failures: string[] = [];

  /** Inspect the original byte stream without holding the page, cookies or URL for reporting. */
  inspect(method: string | undefined, status: number, headers: IncomingHttpHeaders, consent = false, localImages = false) {
    if (headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "text/html") return;
    const label = `HTML response ${++this.count} (HTTP ${status})`;
    const fail = (name: string) => this.failures.push(`${label} failed the ${name} check`);
    const value = headers["content-security-policy"];
    const csp = typeof value === "string" ? value.split(";").map((d) => d.trim()).filter(Boolean) : [];
    const expected = consent ? consentDirectives : localImages ? localImageDirectives : directives;
    if (csp.length !== expected.length || !expected.every((d) => csp.includes(d))) fail("content-security-policy");
    if (headers["x-content-type-options"] !== "nosniff") fail("x-content-type-options");
    if (headers["x-frame-options"] !== "DENY") fail("x-frame-options");
    if (headers["referrer-policy"] !== (consent ? "no-referrer" : "same-origin")) fail("referrer-policy");

    const cache = headers["cache-control"];
    if (!consent && method === "GET" && cache === "private, no-cache") {
      if (!headers.etag) fail("etag");
      if (!headers.vary?.toLowerCase().split(",").some((v) => v.trim() === "cookie")) fail("vary");
    } else if (cache !== "no-store" && cache !== "private, no-store") {
      fail("cache-control");
    }

    // This loopback service sends uncompressed HTML. Keep enough bytes for a split opener.
    if (headers["content-encoding"] && headers["content-encoding"] !== "identity") fail("content-encoding");
    let tail = "";
    let found = false;
    return (chunk: Buffer) => {
      if (found) return;
      const text = tail + chunk.toString("latin1");
      if (/<script[\s/>]/i.test(text)) {
        found = true;
        fail("script");
      }
      tail = text.slice(-"<script".length);
    };
  }

  verify(): void {
    if (!this.count) throw new Error("No HTML responses reached the test HTTPS server.");
    if (this.failures.length) throw new Error(this.failures.join("\n"));
  }
}
