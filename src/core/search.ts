import { parseReference } from "./ids.js";
import type { Sql } from "./sql.js";

export const SEARCH_MAX_LENGTH = 120;
const PAGE_SIZE = 20;

export type SearchHit = {
  projectId: string;
  projectName: string;
  brainId: string | null;
  brainTitle: string | null;
  documentId: string | null;
  documentTitle: string | null;
  excerpt: string | null;
};

export interface SearchResults {
  hits: SearchHit[];
  hasMore: boolean;
}

/** Search only live rows. No second copy of a document has to be updated or erased. */
export function searchWebsite(sql: Sql, userId: string, query: string, page: number): SearchResults {
  const empty = { hits: [], hasMore: false };
  if (!query || query.length > SEARCH_MAX_LENGTH) return empty;

  // Reference lookups never need to scan document text. A wrong project or account
  // has the same result as an unknown ID.
  const ref = parseReference(query);
  if (ref) {
    if (page !== 1) return empty;
    const hits = sql.all<SearchHit>(
      `SELECT p.id projectId, p.name projectName, b.id brainId, b.title brainTitle,
              NULL documentId, NULL documentTitle, substr(b.description, 1, 240) excerpt
       FROM brains b JOIN projects p ON p.id = b.project_id AND p.user_id = b.user_id
       WHERE b.id = ? AND b.user_id = ? AND b.status = 'active' AND (? IS NULL OR p.id = ?)`,
      ref.brainId, userId, ref.projectId ?? null, ref.projectId ?? null,
    );
    return { hits, hasMore: false };
  }

  // Materialise just the IDs, timestamps and scores so filtering and sorting
  // do not scan the same text twice. Fetch excerpts only for this page.
  const hits = sql.all<SearchHit>(
    `WITH owned AS (
       SELECT id, name, created_at FROM projects WHERE user_id = ?
     ), active AS (
       SELECT b.id, b.project_id, b.title, b.description, b.updated_at
       FROM owned p JOIN brains b ON b.project_id = p.id WHERE b.user_id = ? AND b.status = 'active'
     ), sources AS (
       SELECT id projectId, NULL brainId, NULL documentId, name title, NULL description, NULL body, created_at updated
       FROM owned
       UNION ALL
       SELECT project_id, id, NULL, title, description, NULL, updated_at FROM active
       UNION ALL
       SELECT b.project_id, b.id, d.id, d.title, d.description, d.body, d.updated_at
       FROM active b JOIN documents d ON d.brain_id = b.id WHERE d.deleted = 0
     ), term AS (SELECT lower(?) needle),
     ranked AS MATERIALIZED (
       SELECT projectId, brainId, documentId, updated,
         CASE WHEN title = needle COLLATE NOCASE THEN 1
              WHEN instr(lower(title), needle) THEN 2
              WHEN instr(lower(description), needle) THEN 3
              WHEN instr(lower(body), needle) THEN 4 END score
       FROM sources CROSS JOIN term
     ), matches AS (
       SELECT * FROM ranked WHERE score IS NOT NULL
       ORDER BY score, updated DESC, projectId, brainId, documentId LIMIT ? OFFSET ?
     )
     SELECT m.projectId, p.name projectName, m.brainId, b.title brainTitle, m.documentId, d.title documentTitle,
       CASE WHEN score = 4 THEN substr(d.body, max(1, instr(lower(d.body), needle) - 60), 240)
            WHEN score = 3 THEN substr(coalesce(d.description, b.description),
                                       max(1, instr(lower(coalesce(d.description, b.description)), needle) - 60), 240)
            WHEN m.brainId IS NOT NULL THEN substr(coalesce(d.description, b.description), 1, 240) END excerpt
     FROM matches m CROSS JOIN term
     JOIN projects p ON p.id = m.projectId
     LEFT JOIN brains b ON b.id = m.brainId
     LEFT JOIN documents d ON d.brain_id = m.brainId AND d.id = m.documentId
     ORDER BY score, updated DESC, m.projectId, m.brainId, m.documentId`,
    userId, userId, query, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE,
  );
  return { hits: hits.slice(0, PAGE_SIZE), hasMore: hits.length > PAGE_SIZE };
}
