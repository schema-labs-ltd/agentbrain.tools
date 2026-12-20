import type { Sql, SqlValue } from "./sql.js";

export const ACTIVITY_TYPES = ["brain", "document", "image", "request"] as const;
export interface ActivityQuery<Cursor = number> {
  type?: typeof ACTIVITY_TYPES[number];
  before?: Cursor;
  after?: Cursor;
}

// Sequence numbers are local to each task. Include the task and timestamp to
// keep an unambiguous boundary even if that event has since been pruned.
export type ActivityPosition = { created_at: number; brain_id: string; seq: number };
export type AccountActivityQuery = ActivityQuery<ActivityPosition>;

export function activityCursor(row: ActivityPosition): string {
  return `${row.created_at}.${row.brain_id}.${row.seq}`;
}

export function activityPosition(values: string[]): ActivityPosition | undefined {
  if (values.length !== 1) return undefined;
  const match = /^(0|[1-9]\d{0,15})\.([0-9a-hjkmnp-tv-z]{26})\.([1-9]\d{0,15})$/.exec(values[0]!);
  if (!match) return undefined;
  const created_at = Number(match[1]), seq = Number(match[3]);
  if (!Number.isSafeInteger(created_at) || !Number.isSafeInteger(seq)) return undefined;
  return { created_at, brain_id: match[2]!, seq };
}

export type ActivityRow = ActivityPosition & {
  type: string; document_id: string | null; revision: number | null; actor: string;
  title: string | null; summary: string | null; comparable: number; image_title: string | null;
  request_title: string | null; request_status: string | null; request_to: string | null; request_revision: number | null;
};

type AccountRow = ActivityRow & { id: string; project_id: string; project_name: string; brain_title: string | null };

const fields = `e.brain_id, e.seq, e.type, e.document_id, e.revision, e.actor, e.created_at, r.title, r.summary,
  EXISTS (SELECT 1 FROM revisions prev WHERE prev.brain_id = r.brain_id AND prev.document_id = r.document_id
    AND prev.revision = r.revision - 1) AS comparable,
  i.title AS image_title, rq.title AS request_title, rq.status AS request_status, rq.to_name AS request_to,
  rq.revision AS request_revision`;

const details = `LEFT JOIN revisions r ON e.type GLOB 'document.*' AND r.brain_id = e.brain_id
    AND r.document_id = e.document_id AND r.revision = e.revision
  LEFT JOIN images i ON e.type GLOB 'image.*' AND i.brain_id = e.brain_id AND i.id = e.document_id AND i.deleted = 0
  LEFT JOIN requests rq ON e.type GLOB 'request.*' AND rq.brain_id = e.brain_id AND rq.id = e.document_id`;

export function taskActivityRows(sql: Sql, brainId: string, query: ActivityQuery, limit: number): ActivityRow[] {
  const { before, after, type } = query;
  const rows = sql.all<ActivityRow>(
    `SELECT ${fields} FROM events e ${details}
     WHERE e.brain_id = ? AND e.type GLOB ? AND e.seq ${before ? "<" : ">"} ?
     ORDER BY e.seq ${after ? "ASC" : "DESC"} LIMIT ?`,
    brainId, type ? type + ".*" : "*", before ?? after ?? 0, limit,
  );
  return after ? rows.reverse() : rows;
}

// Small projects can read their own history directly. For larger ones, take
// ordered ranges of events_activity, as for the whole account.
type ActivityScope = { filter: string; params: SqlValue[]; byTask: boolean };
function activityScope(sql: Sql, userId: string, projects?: readonly string[] | null, brainId?: string): ActivityScope | undefined {
  if (!projects && !brainId) return undefined;
  let filter = "";
  const params: SqlValue[] = [];
  if (projects) {
    filter = projects.length === 1 ? "AND b.project_id = ?" : "AND b.project_id IN (SELECT value FROM json_each(?))";
    params.push(projects.length === 1 ? projects[0]! : JSON.stringify(projects));
  }
  if (brainId) return { filter: filter + " AND b.id = ?", params: [...params, brainId], byTask: true };
  // Stop the probe after 1,001 keys even for projects with millions of
  // changes. CROSS JOIN keeps the indexed lookup on each task's events.
  const more = sql.all(
    `SELECT 1 FROM brains b CROSS JOIN events e ON e.brain_id = b.id
     WHERE b.user_id = ? ${filter} AND b.status = 'active' LIMIT 1 OFFSET 1000`,
    userId, ...params,
  );
  return { filter, params, byTask: more.length === 0 };
}

// Only the owner of both the active task and its project may see the result.
function accountWindow(sql: Sql, userId: string, query: AccountActivityQuery, limit: number, scope?: ActivityScope): AccountRow[] {
  const { before, after, type } = query;
  const cursor = before ?? after;
  const direction = after ? "ASC" : "DESC";
  const types = type ? [type] : ACTIVITY_TYPES;
  const range = `SELECT e.created_at, e.brain_id, e.seq, b.title AS brain_title, b.project_id, p.name AS project_name
    FROM brains b ${scope?.byTask ? "CROSS " : ""}JOIN events e ON e.brain_id = b.id
    JOIN projects p ON p.id = b.project_id AND p.user_id = b.user_id
    WHERE b.user_id = ? AND b.status = 'active' ${scope?.filter ?? ""}
      AND json_valid(e.actor) AND json_extract(e.actor, '$.user') = ?
      AND ${scope?.byTask ? "e.type GLOB ?" : "substr(e.type, 1, instr(e.type, '.') - 1) = ?"}
      ${cursor ? `AND (e.created_at, e.brain_id, e.seq) ${after ? ">" : "<"} (?, ?, ?)` : ""}`;
  const params = types.flatMap(kind => [
    userId, ...(scope?.params ?? []), userId, scope?.byTask ? kind + ".*" : kind,
    ...(cursor ? [cursor.created_at, cursor.brain_id, cursor.seq] : []),
  ]);
  // Read revision and item metadata only for the selected page.
  return sql.all<AccountRow>(
    `WITH selected AS MATERIALIZED (
       ${types.map(() => range).join(" UNION ALL ")}
       ORDER BY e.created_at ${direction}, e.brain_id ${direction}, e.seq ${direction} LIMIT ?
     )
     SELECT e.id, ${fields}, s.project_id, s.project_name, s.brain_title
     FROM selected s JOIN events e ON e.brain_id = s.brain_id AND e.seq = s.seq
     ${details}
     ORDER BY s.created_at DESC, s.brain_id DESC, s.seq DESC`,
    ...params, limit,
  );
}

/** A single newest-first window, without the website's reverse navigation probe. */
export function recentActivityRows(
  sql: Sql, userId: string, query: Pick<AccountActivityQuery, "type" | "before">,
  limit: number, projects?: readonly string[] | null, brainId?: string,
) {
  if (projects?.length === 0) return [];
  return accountWindow(sql, userId, query, limit, activityScope(sql, userId, projects, brainId));
}

export function accountActivityRows(sql: Sql, userId: string, query: AccountActivityQuery, projectId?: string) {
  const project = projectId === undefined ? undefined : activityScope(sql, userId, [projectId]);
  const rows = accountWindow(sql, userId, query, 21, project);
  let older = false, newer = false;
  if (query.after) {
    // The closest newer events are displayed newest first, with the extra row at the top.
    newer = rows.length > 20;
    if (newer) rows.shift();
    older = !!rows.length && accountWindow(sql, userId, { type: query.type, before: rows.at(-1) }, 1, project).length > 0;
  } else {
    older = rows.length > 20;
    if (older) rows.pop();
    newer = !!query.before && !!rows.length && accountWindow(sql, userId, { type: query.type, after: rows[0] }, 1, project).length > 0;
  }
  return { rows, older, newer };
}
