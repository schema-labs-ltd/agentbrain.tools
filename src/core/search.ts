import { parseReference } from "./ids.js";
import { toBytes, type Sql, type SqlValue } from "./sql.js";
import type { RequestStatus } from "./store.js";

export const SEARCH_MAX_LENGTH = 120;
export const SEARCH_TYPES = ["work", "images", "requests"] as const;
export type SearchType = typeof SEARCH_TYPES[number];
const PAGE_SIZE = 20;
const EXCERPT_LENGTH = 240;
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

type SearchMatch =
  | { field: "markdown"; revision: number; offset: number }
  | { field: "title" | "description" | "reference" | "to" | "details" | "result"; revision?: number };

export type SearchHit = {
  projectId: string;
  projectName: string;
  brainId: string | null;
  brainTitle: string | null;
  documentId: string | null;
  documentTitle: string | null;
  item?: { kind: "image"; id: string; title: string }
    | { kind: "request"; id: string; title: string; recipient: string; status: RequestStatus };
  excerpt: string | null;
  match: SearchMatch;
};

export interface SearchResults {
  hits: SearchHit[];
  hasMore: boolean;
}

type SearchRow = Omit<SearchHit, "excerpt" | "item" | "match"> & {
  excerpt: Uint8Array | ArrayBuffer | null;
  score: number;
  revision: number | null;
  position: number | null;
};

// SQLite substr on TEXT stops at an embedded zero. Slice a bounded UTF-8 window
// instead. Only fixed column expressions go here. ASCII folding preserves offsets.
function bytePosition(column: string): string {
  return `instr(CAST(lower(${column}) AS BLOB), CAST(needle AS BLOB))`;
}

function excerptSql(column: string, position?: string): string {
  const start = position ? `max(1, ${position} - 60)` : "1";
  return `substr(CAST(${column} AS BLOB), ${start}, ${EXCERPT_LENGTH * 4 + 3})`;
}

function matchedExcerpt(column: string): string {
  return excerptSql(column, bytePosition(column));
}

function decodeExcerpt(value: SearchRow["excerpt"]): string | null {
  if (value === null) return null;
  const bytes = toBytes(value);
  // The 60 bytes of leading context can start inside a character. Skip up to
  // three continuation bytes and keep at most 240 complete code points.
  let start = 0;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return [...decoder.decode(bytes.subarray(start))].slice(0, EXCERPT_LENGTH).join("");
}

function searchHit({ score, revision, position, excerpt, ...row }: SearchRow): SearchHit {
  const match: SearchMatch = score === 4
    ? { field: "markdown", revision: revision!, offset: position! - 1 }
    : { field: score === 0 ? "reference" : score === 3 ? "description" : "title", ...(revision === null ? {} : { revision }) };
  return { ...row, match, excerpt: decodeExcerpt(excerpt) };
}

interface SearchScope {
  includeProjects: boolean;
  type?: SearchType;
  allowedProjects?: readonly string[] | null;
  projectId?: string;
  brainId?: string;
}

/** Search only live rows. No second copy of a document has to be updated or erased. */
export function searchLive(sql: Sql, userId: string, query: string, page: number, scope: SearchScope): SearchResults {
  const empty = { hits: [], hasMore: false };
  if (!query || query.length > SEARCH_MAX_LENGTH) return empty;

  const type = scope.type ?? "work";
  const ref = type === "work" ? parseReference(query) : undefined;
  if (ref) {
    if (page !== 1 || (scope.brainId && ref.brainId !== scope.brainId)) return empty;
    if (ref.projectId && scope.projectId && ref.projectId !== scope.projectId) return empty;
  }

  // Apply the same account and key restrictions before either lookup. A hidden
  // result must never take a place on a page or change the continuation flag.
  // For a project allowlist, use the project IDs even when the owner has
  // many other projects. The + leaves the owner comparison as a filter.
  const projects = [scope.allowedProjects ? "+user_id = ?" : "user_id = ?"];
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
  // A grant can cover a small fraction of the owner's tasks. Start from
  // those projects even when SQLite has no statistics. Scoped requests also
  // benefit from task-first lookups instead of walking the whole account feed.
  const byTask = !!scope.allowedProjects || (type === "requests" && !!(brainId || projectId));
  const projectJoin = byTask && !brainId ? "CROSS JOIN brains b INDEXED BY brains_active_project" : "JOIN brains b";
  const source = `WITH owned AS (
       SELECT id, name, created_at FROM projects WHERE ${projects.join(" AND ")}
     ), active AS (
       SELECT b.id, b.project_id, b.title, b.description, b.updated_at
       FROM owned p ${projectJoin} ON b.project_id = p.id
       WHERE b.user_id = ? AND b.status = 'active' ${brainId ? "AND b.id = ?" : ""}
     )`;

  if (type !== "work") return searchItems(sql, source, params, userId, type, query, page, byTask);

  // A reference is a direct task lookup, even if it occurs in a document.
  if (ref) {
    const hits = sql.all<SearchRow>(
      `${source}
       SELECT p.id projectId, p.name projectName, b.id brainId, b.title brainTitle,
              NULL documentId, NULL documentTitle, 0 score, NULL revision, NULL position, ${excerptSql("b.description")} excerpt
       FROM active b JOIN owned p ON p.id = b.project_id`,
      ...params,
    );
    return { hits: hits.map(searchHit), hasMore: false };
  }

  // Only search Markdown if no higher-priority field matched. Materialise
  // the byte position (not the body) and reuse it to slice this page's excerpts.
  const hits = sql.all<SearchRow>(
    `${source}, sources AS (
       SELECT id projectId, NULL brainId, NULL documentId, name title, NULL description, NULL body, created_at updated
       FROM owned WHERE ${scope.includeProjects ? 1 : 0}
       UNION ALL
       SELECT project_id, id, NULL, title, description, NULL, updated_at FROM active
       UNION ALL
       SELECT b.project_id, b.id, d.id, d.title, d.description, d.body, d.updated_at
       FROM active b ${byTask ? "CROSS " : ""}JOIN documents d ON d.brain_id = b.id WHERE d.deleted = 0
     ), term AS (SELECT lower(?) needle),
     metadata AS (
       SELECT projectId, brainId, documentId, updated, body, needle,
         CASE WHEN lower(title) = needle THEN 1
              WHEN instr(lower(title), needle) THEN 2
              WHEN instr(lower(description), needle) THEN 3 END priority
       FROM sources CROSS JOIN term
     ), ranked AS MATERIALIZED (
       SELECT projectId, brainId, documentId, updated, priority,
         CASE WHEN priority IS NULL THEN ${bytePosition("body")} END position
       FROM metadata
     ), matches AS (
       SELECT *, coalesce(priority, 4) score FROM ranked WHERE priority IS NOT NULL OR position > 0
       ORDER BY score, updated DESC, projectId, brainId, documentId LIMIT ? OFFSET ?
     )
     SELECT m.projectId, p.name projectName, m.brainId, b.title brainTitle, m.documentId, d.title documentTitle,
       m.score, d.revision, m.position,
       CASE WHEN score = 4 THEN ${excerptSql("d.body", "m.position")}
            WHEN score = 3 THEN ${matchedExcerpt("coalesce(d.description, b.description)")}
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

type ItemRow = Omit<SearchRow, "documentId" | "documentTitle" | "position" | "revision"> & {
  revision: number;
  itemId: string;
  itemTitle: string;
  recipient: string | null;
  status: RequestStatus | null;
};

/** Only one category participates. The shared active CTE applies ownership and location first. */
function searchItems(
  sql: Sql, source: string, params: SqlValue[], userId: string,
  type: "images" | "requests", query: string, page: number, byTask: boolean,
): SearchResults {
  // All identifiers are fixed here. Rank IDs only and slice the matching field for this page.
  const images = type === "images";
  const table = images ? "images" : "requests";
  const detail = images ? "i.description" : "i.details";
  // CROSS JOIN fixes the loop order. Unary + preserves the owner check but
  // prevents an account feed scan for each task, as in requestTables.
  const filter = images ? "i.deleted = 0" : byTask ? "+i.user_id = ?" : "i.user_id = ?";
  const rows = sql.all<ItemRow>(
    `${source}, term AS (SELECT lower(?) needle),
     ranked AS MATERIALIZED (
       SELECT b.project_id projectId, b.id brainId, i.id itemId, i.updated_at updated,
         CASE WHEN lower(i.title) = needle THEN 1
              WHEN instr(lower(i.title), needle) THEN 2
              ${images ? "" : "WHEN instr(lower(i.to_name), needle) THEN 3"}
              WHEN instr(lower(${detail}), needle) THEN 4
              ${images ? "" : "WHEN instr(lower(i.result), needle) THEN 5"} END score
       FROM active b ${byTask ? "CROSS " : ""}JOIN ${table} i ON i.brain_id = b.id CROSS JOIN term
       WHERE ${filter}
     ), matches AS (
       SELECT * FROM ranked WHERE score IS NOT NULL
       ORDER BY score, updated DESC, projectId, brainId, itemId LIMIT ? OFFSET ?
     )
     SELECT m.projectId, p.name projectName, m.brainId, b.title brainTitle, m.itemId, i.title itemTitle,
       m.score, i.revision, ${images ? "NULL recipient, NULL status" : "i.to_name recipient, i.status"},
       CASE WHEN score = 4 THEN ${matchedExcerpt(detail)}
            ${images ? `ELSE ${excerptSql(detail)}` : `WHEN score = 5 THEN ${matchedExcerpt("i.result")}`} END excerpt
     FROM matches m CROSS JOIN term
     JOIN projects p ON p.id = m.projectId
     JOIN brains b ON b.id = m.brainId
     JOIN ${table} i ON i.brain_id = m.brainId AND i.id = m.itemId
     ORDER BY score, updated DESC, m.projectId, m.brainId, m.itemId`,
    ...params, query, ...(images ? [] : [userId]), PAGE_SIZE + 1, (page - 1) * PAGE_SIZE,
  );
  const hits = rows.slice(0, PAGE_SIZE).map(({ itemId: id, itemTitle: title, recipient, status, excerpt, revision, score, ...task }): SearchHit => ({
    ...task, documentId: null, documentTitle: null, excerpt: decodeExcerpt(excerpt),
    match: {
      field: score <= 2 ? "title" : images ? "description" : score === 3 ? "to" : score === 4 ? "details" : "result",
      revision,
    },
    item: images ? { kind: "image", id, title } : { kind: "request", id, title, recipient: recipient!, status: status! },
  }));
  return { hits, hasMore: rows.length > PAGE_SIZE };
}
