import { parseReference } from "./ids.js";
import { toBytes, type Sql, type SqlValue } from "./sql.js";

export const SEARCH_MAX_LENGTH = 120;
const PAGE_SIZE = 20;
const EXCERPT_LENGTH = 240;
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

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

type SearchRow = Omit<SearchHit, "excerpt"> & { excerpt: Uint8Array | ArrayBuffer | null };

// SQLite substr on TEXT stops at an embedded zero. Slice a bounded UTF-8 window
// instead. Only fixed column expressions go here. ASCII folding preserves offsets.
function excerptSql(column: string, matched = false): string {
  const start = matched ? `max(1, instr(CAST(lower(${column}) AS BLOB), CAST(needle AS BLOB)) - 60)` : "1";
  return `substr(CAST(${column} AS BLOB), ${start}, ${EXCERPT_LENGTH * 4 + 3})`;
}

function searchHit(row: SearchRow): SearchHit {
  if (row.excerpt === null) return { ...row, excerpt: null };
  const bytes = toBytes(row.excerpt);
  // The 60 bytes of leading context can start inside a character. Skip up to
  // three continuation bytes and keep at most 240 complete code points.
  let start = 0;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  const excerpt = [...decoder.decode(bytes.subarray(start))].slice(0, EXCERPT_LENGTH).join("");
  return { ...row, excerpt };
}

interface SearchScope {
  includeProjects: boolean;
  allowedProjects?: readonly string[] | null;
  projectId?: string;
  brainId?: string;
}

/** Search only live rows. No second copy of a document has to be updated or erased. */
export function searchLive(sql: Sql, userId: string, query: string, page: number, scope: SearchScope): SearchResults {
  const empty = { hits: [], hasMore: false };
  if (!query || query.length > SEARCH_MAX_LENGTH) return empty;

  const ref = parseReference(query);
  if (ref) {
    if (page !== 1 || (scope.brainId && ref.brainId !== scope.brainId)) return empty;
    if (ref.projectId && scope.projectId && ref.projectId !== scope.projectId) return empty;
  }

  // Apply the same account and key restrictions before either lookup. A hidden
  // result must never take a place on a page or change the continuation flag.
  const projects = ["user_id = ?"];
  const params: SqlValue[] = [userId];
  if (scope.allowedProjects) {
    projects.push("id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(scope.allowedProjects));
  }
  const projectId = ref?.projectId ?? scope.projectId;
  if (projectId) {
    projects.push("id = ?");
    params.push(projectId);
  }
  params.push(userId);
  const brainId = ref?.brainId ?? scope.brainId;
  if (brainId) params.push(brainId);
  const source = `WITH owned AS (
       SELECT id, name, created_at FROM projects WHERE ${projects.join(" AND ")}
     ), active AS (
       SELECT b.id, b.project_id, b.title, b.description, b.updated_at
       FROM owned p JOIN brains b ON b.project_id = p.id
       WHERE b.user_id = ? AND b.status = 'active' ${brainId ? "AND b.id = ?" : ""}
     )`;

  // A reference is a direct task lookup, even if it occurs in a document.
  if (ref) {
    const hits = sql.all<SearchRow>(
      `${source}
       SELECT p.id projectId, p.name projectName, b.id brainId, b.title brainTitle,
              NULL documentId, NULL documentTitle, ${excerptSql("b.description")} excerpt
       FROM active b JOIN owned p ON p.id = b.project_id`,
      ...params,
    );
    return { hits: hits.map(searchHit), hasMore: false };
  }

  // Materialise just the IDs, timestamps and scores so filtering and sorting
  // do not scan the same text twice. Fetch excerpts only for this page.
  const hits = sql.all<SearchRow>(
    `${source}, sources AS (
       SELECT id projectId, NULL brainId, NULL documentId, name title, NULL description, NULL body, created_at updated
       FROM owned WHERE ${scope.includeProjects ? 1 : 0}
       UNION ALL
       SELECT project_id, id, NULL, title, description, NULL, updated_at FROM active
       UNION ALL
       SELECT b.project_id, b.id, d.id, d.title, d.description, d.body, d.updated_at
       FROM active b JOIN documents d ON d.brain_id = b.id WHERE d.deleted = 0
     ), term AS (SELECT lower(?) needle),
     ranked AS MATERIALIZED (
       SELECT projectId, brainId, documentId, updated,
         CASE WHEN lower(title) = needle THEN 1
              WHEN instr(lower(title), needle) THEN 2
              WHEN instr(lower(description), needle) THEN 3
              WHEN instr(lower(body), needle) THEN 4 END score
       FROM sources CROSS JOIN term
     ), matches AS (
       SELECT * FROM ranked WHERE score IS NOT NULL
       ORDER BY score, updated DESC, projectId, brainId, documentId LIMIT ? OFFSET ?
     )
     SELECT m.projectId, p.name projectName, m.brainId, b.title brainTitle, m.documentId, d.title documentTitle,
       CASE WHEN score = 4 THEN ${excerptSql("d.body", true)}
            WHEN score = 3 THEN ${excerptSql("coalesce(d.description, b.description)", true)}
            WHEN m.brainId IS NOT NULL THEN ${excerptSql("coalesce(d.description, b.description)")} END excerpt
     FROM matches m CROSS JOIN term
     JOIN projects p ON p.id = m.projectId
     LEFT JOIN brains b ON b.id = m.brainId
     LEFT JOIN documents d ON d.brain_id = m.brainId AND d.id = m.documentId
     ORDER BY score, updated DESC, m.projectId, m.brainId, m.documentId`,
    ...params, query, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE,
  );
  return { hits: hits.slice(0, PAGE_SIZE).map(searchHit), hasMore: hits.length > PAGE_SIZE };
}
