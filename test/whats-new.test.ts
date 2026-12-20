import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { escapeHtml } from "../src/core/markdown.js";
import { changeTypes, releaseNotes } from "../src/core/whats-new.js";
import { BASE, testInstance } from "./helpers.js";

describe("What’s new", () => {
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
