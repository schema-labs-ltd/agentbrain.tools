import { LINK_SOURCE_BYTES } from "./backlinks.js";
import { BrainError } from "./errors.js";
import { documentHeadingIds, taskMarkdown, visitItemLinks, type ItemTarget } from "./markdown.js";
import type { Sql } from "./sql.js";

export const LINK_CHECK_SOURCES = 10;
export const LINKS_PER_SOURCE = 20;
export const HEADING_TARGETS = 10;

type Source = {
  id: string;
  title: string;
  revision: number;
  field: "document" | "details" | "result";
};
type SourceRow = Source & { text: string | null; more: number };
type Target = { collection: ItemTarget["collection"]; id: string; revision?: number; headings: boolean };
type TargetRow = {
  key: string;
  available: number;
  saved: number;
  answered: number;
  body: string | null;
};

export type LinkIssue = "missing_document" | "missing_image" | "missing_request" | "missing_revision"
  | "missing_heading" | "no_result" | "unchecked_heading";
type Finding = { destination: string; count: number; issue: LinkIssue };
type Report = Source & { skipped?: "oversized" | "limit"; findings: Finding[] };
export type LinkCheck = { page: number; hasMore: boolean; checked: number; reports: Report[] };

/** Sort keys, then read just this page. Every supported destination contains a colon. */
function sourcePage(sql: Sql, brainId: string, userId: string, page: number) {
  return sql.all<SourceRow>(
    `WITH link_sources AS MATERIALIZED (
       SELECT id, updated_at, 'document' AS field FROM documents
       WHERE brain_id = ? AND deleted = 0 AND (bytes > ? OR instr(CAST(body AS BLOB), x'3a'))
       UNION ALL
       SELECT id, updated_at, 'details' AS field FROM requests
       WHERE brain_id = ? AND +user_id = ? AND (octet_length(details) > ? OR instr(CAST(details AS BLOB), x'3a'))
       UNION ALL
       SELECT id, updated_at, 'result' AS field FROM requests
       WHERE brain_id = ? AND +user_id = ? AND (octet_length(result) > ? OR instr(CAST(result AS BLOB), x'3a'))
       ORDER BY updated_at DESC, id, field LIMIT ? OFFSET ?
     )
     SELECT s.id, s.field, coalesce(d.title, r.title) AS title, coalesce(d.revision, r.revision) AS revision,
       (SELECT count(*) FROM link_sources) > ? AS more,
       CASE WHEN s.field = 'document' AND d.bytes <= ? THEN d.body
            WHEN s.field = 'details' AND octet_length(r.details) <= ? THEN r.details
            WHEN s.field = 'result' AND octet_length(r.result) <= ? THEN r.result END AS text
     FROM link_sources s
     LEFT JOIN documents d ON s.field = 'document' AND d.brain_id = ? AND d.id = s.id
     LEFT JOIN requests r ON s.field != 'document' AND r.brain_id = ? AND r.id = s.id
     ORDER BY s.updated_at DESC, s.id, s.field LIMIT ?`,
    brainId, LINK_SOURCE_BYTES, brainId, userId, LINK_SOURCE_BYTES, brainId, userId, LINK_SOURCE_BYTES,
    LINK_CHECK_SOURCES + 1, (page - 1) * LINK_CHECK_SOURCES, LINK_CHECK_SOURCES,
    LINK_SOURCE_BYTES, LINK_SOURCE_BYTES, LINK_SOURCE_BYTES, brainId, brainId, LINK_CHECK_SOURCES,
  );
}

/** One task-local lookup, including only bodies needed to check section links. */
function targetsForPage(sql: Sql, brainId: string, userId: string, targets: Map<string, Target>, base: string) {
  const found = new Map<string, Omit<TargetRow, "body"> & { headings?: Set<string> }>();
  if (!targets.size) return found;
  const rows = sql.all<TargetRow>(
    `WITH wanted AS (
       SELECT key, value ->> 'collection' AS kind, value ->> 'id' AS id,
              value ->> 'revision' AS revision, value ->> 'headings' AS headings
       FROM json_each(?)
     )
     SELECT w.key, coalesce(d.id, i.id, r.id) IS NOT NULL AS available,
            w.revision IS NULL OR d.revision = w.revision OR v.revision IS NOT NULL AS saved,
            r.result IS NOT NULL AS answered,
            CASE WHEN w.headings THEN
              CASE WHEN (w.revision IS NULL OR w.revision = d.revision) AND d.bytes <= ? THEN d.body
                   WHEN octet_length(v.body) <= ? THEN v.body END
            END AS body
     FROM wanted w
     LEFT JOIN documents d ON w.kind = 'documents' AND d.brain_id = ? AND d.id = w.id AND d.deleted = 0
     LEFT JOIN revisions v ON v.brain_id = d.brain_id AND v.document_id = d.id
       AND v.revision = w.revision AND v.revision < d.revision
     LEFT JOIN images i ON w.kind = 'images' AND i.brain_id = ? AND i.id = w.id AND i.deleted = 0
     LEFT JOIN requests r ON w.kind = 'requests' AND r.brain_id = ? AND r.id = w.id AND +r.user_id = ?`,
    JSON.stringify(Object.fromEntries(targets)), LINK_SOURCE_BYTES, LINK_SOURCE_BYTES, brainId, brainId, brainId, userId,
  );
  for (const { body, ...row } of rows) {
    found.set(row.key, { ...row, headings: body === null ? undefined : documentHeadingIds(body, taskMarkdown(base)) });
  }
  return found;
}

type Link = { key: string; suffix: string; count: number };

/** Check current sources only. A pinned destination can be a retained older draft. */
export function checkTaskLinks(sql: Sql, brainId: string, userId: string, base: string, page: number): LinkCheck {
  const rows = sourcePage(sql, brainId, userId, page);
  if (page > 1 && !rows.length) throw new BrainError("invalid_request", "This page does not exist.");
  const targets = new Map<string, Target>();
  let remaining = HEADING_TARGETS;
  const sources = rows.map(({ text, more: _more, ...source }) => {
    const links = new Map<string, Link>();
    const report: Report = { ...source, findings: [] };
    if (text === null) report.skipped = "oversized";
    else visitItemLinks(text, target => {
      const { collection, id, suffix } = target;
      const revision = collection === "documents" && target.revision ? Number(target.revision) : undefined;
      const kind = { documents: "document", images: "image", requests: "request" }[collection];
      const key = kind + ":" + id + (revision ? "?revision=" + revision : "");
      const destination = key + suffix;
      const repeat = links.get(destination);
      if (repeat) {
        repeat.count++;
        return;
      }
      if (links.size >= LINKS_PER_SOURCE) {
        report.skipped = "limit";
        return;
      }
      links.set(destination, { key, suffix, count: 1 });
      const item = targets.get(key) ?? { collection, id, revision, headings: false };
      if (collection === "documents" && suffix && !item.headings && remaining) {
        item.headings = true;
        remaining--;
      }
      targets.set(key, item);
    });
    return { links, report };
  });

  const found = targetsForPage(sql, brainId, userId, targets, base);
  const reports: Report[] = [];
  let checked = 0;
  for (const { links, report } of sources) {
    for (const [destination, { key, suffix, count }] of links) {
      const target = targets.get(key)!;
      const row = found.get(key)!;
      let issue: LinkIssue | undefined;
      if (!row.available) {
        issue = ({ documents: "missing_document", images: "missing_image", requests: "missing_request" } as const)[target.collection];
      } else if (!row.saved) issue = "missing_revision";
      else if (suffix && target.collection === "requests" && !row.answered) issue = "no_result";
      else if (suffix && target.collection === "documents") {
        if (!row.headings) issue = "unchecked_heading";
        else if (!row.headings.has(suffix.slice(1))) issue = "missing_heading";
      }
      if (issue !== "unchecked_heading") checked += count;
      if (issue) {
        // Heading IDs produced by the renderer are short. Bound malformed long fragments in the report.
        const label = destination.length > 180 ? Array.from(destination).slice(0, 180).join("") + "…" : destination;
        report.findings.push({ destination: label, count, issue });
      }
    }
    if (report.skipped || report.findings.length) reports.push(report);
  }
  return { page, hasMore: !!rows[0]?.more, checked, reports };
}
