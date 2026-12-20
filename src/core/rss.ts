import { escapeHtml } from "./markdown.js";
import { changeTypes, releaseNotes, type ReleaseNote } from "./whats-new.js";

export const NEWS_FEED = "/whats-new.xml";

// XML 1.0 permits tabs, newlines and carriage returns, but excludes most control
// characters and lone UTF-16 surrogates. Keep supplementary Unicode intact.
function xml(s: string): string {
  return escapeHtml(s.replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "\ufffd"));
}

/** RSS is public. Use the installation's configured origin and the same IDs as the page. */
export function releaseFeed(origin: string, notes: readonly ReleaseNote[] = releaseNotes): string {
  const page = origin + "/whats-new";
  const items = notes.map((note) => {
    const link = xml(page + "#" + note.id);
    // RSS readers can interpret the decoded description as HTML. Keep the note plain text.
    return `<item>
<title>${xml(note.title)}</title>
<link>${link}</link>
<guid isPermaLink="true">${link}</guid>
<pubDate>${new Date(note.date).toUTCString()}</pubDate>
<category>${changeTypes[note.type]}</category>
<description>${xml(escapeHtml(note.text))}</description>
</item>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>Agent Brain · What’s new</title>
<link>${xml(page)}</link>
<atom:link href="${xml(origin + NEWS_FEED)}" rel="self" type="application/rss+xml"/>
<description>New features, improvements and fixes in Agent Brain.</description>
<language>en-GB</language>
${items.join("\n")}
</channel>
</rss>\n`;
}
