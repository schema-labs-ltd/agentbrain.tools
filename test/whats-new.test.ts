import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { escapeHtml } from "../src/core/markdown.js";
import { releaseFeed } from "../src/core/rss.js";
import { changeTypes, releaseNotes } from "../src/core/whats-new.js";
import { BASE, testInstance } from "./helpers.js";

describe("What’s new", () => {
  it("keeps markup as plain text and preserves Unicode in XML 1.0", () => {
    const xml = releaseFeed(BASE, [{
      id: "test", type: "improved", date: "2026-12-01", title: 'One & two <three> "four" ☕',
      text: "Café 🧑‍💻 <em>notes</em> & data\u0000\uD800\uFFFE",
    }]);
    expect(xml).toContain("<title>One &amp; two &lt;three&gt; &quot;four&quot; ☕</title>");
    expect(xml).toContain("<description>Café 🧑‍💻 &amp;lt;em&amp;gt;notes&amp;lt;/em&amp;gt; &amp;amp; data���</description>");
    expect(xml).toContain("<pubDate>Tue, 01 Dec 2026 00:00:00 GMT</pubDate>");
    expect(xml).not.toContain("<em>");
  });

  it("offers a discoverable RSS feed of every public note at the configured origin", async () => {
    const origin = "https://team.example.test:9443";
    const { fetch } = testInstance({ PUBLIC_URL: origin + "/" });
    const feed = await fetch(BASE + "/whats-new.xml", { headers: { "x-forwarded-host": "other.example.test" } });
    expect(feed.status).toBe(200);
    const xml = await feed.text();
    expect(xml).toContain(`<link>${origin}/whats-new</link>`);
    expect(xml).toContain(`<atom:link href="${origin}/whats-new.xml" rel="self" type="application/rss+xml"/>`);
    expect(xml).not.toContain(BASE);
    expect(xml).not.toContain("other.example.test");
    expect([...xml.matchAll(/<guid isPermaLink="true">([^<]+)<\/guid>/g)].map((m) => m[1]))
      .toEqual(releaseNotes.map((note) => origin + "/whats-new#" + note.id));
    for (const path of ["/whats-new", "/whats-new?type=fixed"]) {
      const page = await (await fetch(origin + path)).text();
      expect(page).toMatch(/<link rel="alternate" type="application\/rss\+xml" [^>]*href="\/whats-new.xml"/);
      expect(page).toMatch(/<a [^>]*href="\/whats-new.xml"[^>]*>[^<]*RSS feed/);
    }
  });

  it("keeps public updates in date order, with unique, stable link targets and valid actions", async () => {
    const { fetch } = testInstance();
    const today = new Date().toISOString().slice(0, 10);
    const ids = new Set(["top"]);
    let previous = today;
    for (const { date, id, type, title, text, link } of releaseNotes) {
      expect(new Date(date).toISOString().slice(0, 10), id).toBe(date);
      expect(date <= previous, `${id} must be no later than ${previous}`).toBe(true);
      previous = date;
      expect(id).toMatch(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
      expect(ids.has(id), id).toBe(false);
      ids.add(id);
      expect(Object.hasOwn(changeTypes, type), id).toBe(true);
      for (const s of [title, text, ...(link ? [link.label] : [])]) expect(s.trim().length, id).toBeGreaterThan(0);
      if (!link) continue;
      if (link.href.startsWith("/")) {
        const url = new URL(link.href, BASE);
        expect(url.origin).toBe(BASE);
        const res = await fetch(url, { redirect: "manual" });
        expect([200, 303], link.href).toContain(res.status);
        if (res.status === 303) expect(res.headers.get("location")).toBe("/login?next=" + encodeURIComponent(link.href));
      } else {
        const repo = "https://github.com/schema-labs-ltd/agentbrain.tools/blob/main/";
        expect(link.href.startsWith(repo)).toBe(true);
        const path = link.href.slice(repo.length);
        expect(path).toMatch(/^docs\/[a-z0-9-]+\.md$/);
        expect(existsSync(path), path).toBe(true);
      }
    }
    expect(new Set(releaseNotes.map((n) => n.type))).toEqual(new Set(Object.keys(changeTypes)));
  });

  it("renders every note once, in order, and preserves published deep links across filters", async () => {
    const { fetch } = testInstance();
    for (const type of ["", ...Object.keys(changeTypes)]) {
      const res = await fetch(BASE + "/whats-new" + (type ? "?type=" + type : ""));
      expect(res.status).toBe(200);
      const html = await res.text();
      const notes = releaseNotes.filter((n) => !type || n.type === type);
      expect([...html.matchAll(/<article id="([^"]+)"/g)].map((m) => m[1])).toEqual(notes.map((n) => n.id));
      expect([...html.matchAll(/<time datetime="([^"]+)"/g)].map((m) => m[1])).toEqual([...new Set(notes.map((n) => n.date))]);
      for (const note of notes) {
        expect(html).toContain(`href="/whats-new#${note.id}"`);
        expect(html).toContain(escapeHtml(note.title));
        expect(html).toContain(escapeHtml(note.text));
        if (note.link) expect(html).toContain(`href="${escapeHtml(note.link.href)}"`);
      }
    }
  });
});
