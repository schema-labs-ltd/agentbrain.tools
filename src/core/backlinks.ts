import { BrainError } from "./errors.js";
import { countItemLinks, type LinkCollection } from "./markdown.js";
import { one, type Sql } from "./sql.js";

const PAGE_SIZE = 20;
export const LINK_SOURCE_BYTES = 128 * 1024;

type Candidate = {
  field: "document" | "details" | "result";
  id: string;
  title: string;
  revision: number;
  source: string | null;
};

export interface Backlinks {
  collection: LinkCollection;
  id: string;
  title: string;
  revision: number;
  page: number;
  hasMore: boolean;
  sources: (Omit<Candidate, "source"> & { count: number | null })[];
}

/** The caller has checked that this task is active and belongs to this user. */
export function backlinks(sql: Sql, brainId: string, userId: string, collection: LinkCollection, id: string, page: number): Backlinks {
  const target = collection === "requests"
    ? one<{ title: string; revision: number }>(sql, "SELECT title, revision FROM requests WHERE brain_id = ? AND id = ? AND user_id = ?", brainId, id, userId)
    : one<{ title: string; revision: number }>(sql, `SELECT title, revision FROM ${collection === "images" ? "images" : "documents"} WHERE brain_id = ? AND id = ? AND deleted = 0`, brainId, id);
  if (!target) throw new BrainError("not_found", "This item is unavailable.");

  // Keep only small keys during the sort. The ID is a necessary but insufficient
  // match. Only the Markdown lexer can distinguish links, labels and examples.
  const rows = sql.all<Candidate>(
    `WITH candidates AS MATERIALIZED (
       SELECT id, updated_at, 'document' AS field FROM documents
       WHERE brain_id = ? AND deleted = 0 AND instr(CAST(lower(body) AS BLOB), CAST(? AS BLOB))
       UNION ALL
       SELECT id, updated_at, 'details' AS field FROM requests
       WHERE brain_id = ? AND +user_id = ? AND instr(CAST(lower(details) AS BLOB), CAST(? AS BLOB))
       UNION ALL
       SELECT id, updated_at, 'result' AS field FROM requests
       WHERE brain_id = ? AND +user_id = ? AND instr(CAST(lower(result) AS BLOB), CAST(? AS BLOB))
       ORDER BY updated_at DESC, id, field LIMIT ? OFFSET ?
     )
     SELECT c.id, c.field, coalesce(d.title, r.title) AS title, coalesce(d.revision, r.revision) AS revision,
       CASE WHEN c.field = 'document' AND d.bytes <= ? THEN d.body
            WHEN c.field = 'details' AND octet_length(r.details) <= ? THEN r.details
            WHEN c.field = 'result' AND octet_length(r.result) <= ? THEN r.result END AS source
     FROM candidates c
     LEFT JOIN documents d ON c.field = 'document' AND d.brain_id = ? AND d.id = c.id
     LEFT JOIN requests r ON c.field != 'document' AND r.brain_id = ? AND r.id = c.id
     ORDER BY c.updated_at DESC, c.id, c.field`,
    brainId, id, brainId, userId, id, brainId, userId, id, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE,
    LINK_SOURCE_BYTES, LINK_SOURCE_BYTES, LINK_SOURCE_BYTES, brainId, brainId,
  );
  const sources: Backlinks["sources"] = [];
  for (const { source, ...item } of rows.slice(0, PAGE_SIZE)) {
    const count = source === null ? null : countItemLinks(source, collection, id);
    if (count !== 0) sources.push({ ...item, count });
  }
  return { collection, id, title: target.title, revision: target.revision, page, hasMore: rows.length > PAGE_SIZE, sources };
}
