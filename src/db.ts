import { generateToken, sha256Hex } from "./auth.js";
import type {
  MessageWithSender,
  TaskRow,
  TaskSource,
  TaskStatus,
  TaskWithUser,
  UserRow,
} from "./types.js";

const MAX_PROJECT_LEN = 100;
const MAX_SUMMARY_LEN = 500;
const MAX_TOPIC_LEN = 120;
export const MAX_BODY_LEN = 2000;

export function normalizeHandle(raw: string): string {
  return raw
    .trim()
    .replace(/^@/, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "");
}

function clampText(value: string, maxLen: number): string {
  const trimmed = value.trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

/** A Slack user can claim an account by handle only while no Slack user is linked to it. */
async function findAccount(
  db: D1Database,
  slackUserId: string | null | undefined,
  handle: string,
): Promise<UserRow | null> {
  if (!slackUserId) {
    return db.prepare("SELECT * FROM users WHERE handle = ?").bind(handle).first<UserRow>();
  }
  return (
    (await getUserBySlackId(db, slackUserId)) ??
    (await db
      .prepare("SELECT * FROM users WHERE handle = ? AND slack_user_id IS NULL")
      .bind(handle)
      .first<UserRow>())
  );
}

async function pickFreeHandle(db: D1Database, wanted: string, ownId: string): Promise<string> {
  const taken = new Set((await listUsers(db)).filter((u) => u.id !== ownId).map((u) => u.handle));
  let handle = wanted;
  for (let n = 2; taken.has(handle); n++) handle = `${wanted}-${n}`;
  return handle;
}

/** Finds or creates the account of a Slack user without touching an existing token. */
export async function ensureSlackUser(
  db: D1Database,
  params: { slackUserId: string; handle: string; displayName: string },
): Promise<UserRow> {
  const existing = await findAccount(db, params.slackUserId, normalizeHandle(params.handle));
  if (!existing) return (await upsertUserWithNewToken(db, params)).user;
  if (!existing.slack_user_id) {
    await db
      .prepare("UPDATE users SET slack_user_id = ?, updated_at = ? WHERE id = ?")
      .bind(params.slackUserId, Date.now(), existing.id)
      .run();
  }
  return { ...existing, slack_user_id: params.slackUserId };
}

export async function upsertUserWithNewToken(
  db: D1Database,
  params: {
    slackUserId?: string | null;
    handle: string;
    displayName: string;
    nowMs?: number;
  },
): Promise<{ user: UserRow; rawToken: string; created: boolean }> {
  const now = params.nowMs ?? Date.now();
  const wantedHandle = normalizeHandle(params.handle) || "teammate";
  const existing = await findAccount(db, params.slackUserId, wantedHandle);
  const id = existing?.id ?? `usr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const handle = await pickFreeHandle(db, wantedHandle, id);
  const displayName = clampText(params.displayName || handle, 80);
  const rawToken = generateToken();
  const tokenHash = await sha256Hex(rawToken);

  if (existing) {
    const slackId = params.slackUserId ?? existing.slack_user_id;
    await db
      .prepare(
        `UPDATE users
         SET slack_user_id = ?, handle = ?, display_name = ?, token_hash = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(slackId, handle, displayName, tokenHash, now, existing.id)
      .run();

    const updated: UserRow = {
      ...existing,
      slack_user_id: slackId,
      handle,
      display_name: displayName,
      token_hash: tokenHash,
      updated_at: now,
    };
    return { user: updated, rawToken, created: false };
  }

  await db
    .prepare(
      `INSERT INTO users (id, slack_user_id, handle, display_name, token_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, params.slackUserId ?? null, handle, displayName, tokenHash, now, now)
    .run();

  const user: UserRow = {
    id,
    slack_user_id: params.slackUserId ?? null,
    handle,
    display_name: displayName,
    token_hash: tokenHash,
    created_at: now,
    updated_at: now,
  };
  return { user, rawToken, created: true };
}

export async function getUserByToken(db: D1Database, rawToken: string): Promise<UserRow | null> {
  if (!rawToken) return null;
  const tokenHash = await sha256Hex(rawToken);
  return db
    .prepare("SELECT * FROM users WHERE token_hash = ?")
    .bind(tokenHash)
    .first<UserRow>();
}

export async function getUserBySlackId(
  db: D1Database,
  slackUserId: string,
): Promise<UserRow | null> {
  return db
    .prepare("SELECT * FROM users WHERE slack_user_id = ?")
    .bind(slackUserId)
    .first<UserRow>();
}

export async function listUsers(db: D1Database): Promise<UserRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM users ORDER BY display_name ASC")
    .all<UserRow>();
  return results;
}

/**
 * Resolves a teammate query such as `<@U12345|theo>`, `<@U12345>`, `@theo`, `theo`, or `Theo Steiger`.
 * Returns every teammate that matches equally well, so callers can tell when the query is ambiguous.
 */
export async function findUsersByQuery(db: D1Database, query: string): Promise<UserRow[]> {
  const trimmed = query.trim();

  // Slack mention format: <@U01234567> or <@U01234567|theo>
  const mentionMatch = trimmed.match(/^<@([A-Z0-9]+)(?:\|([^>]+))?>$/i);
  if (mentionMatch) {
    const bySlackId = await getUserBySlackId(db, mentionMatch[1].toUpperCase());
    if (bySlackId) return [bySlackId];
    return mentionMatch[2] ? findUsersByQuery(db, mentionMatch[2]) : [];
  }

  const name = trimmed.replace(/^@/, "").toLowerCase();
  if (!name) return [];
  const handle = normalizeHandle(trimmed);

  const users = await listUsers(db);
  const candidates = [
    users.filter((u) => u.handle === handle),
    users.filter((u) => u.display_name.toLowerCase() === name),
    users
      .filter((u) => u.handle.startsWith(name) || u.display_name.toLowerCase().startsWith(name))
      .sort((a, b) => a.display_name.length - b.display_name.length),
  ];
  return candidates.find((matches) => matches.length > 0) ?? [];
}

export async function findUserByQuery(db: D1Database, query: string): Promise<UserRow | null> {
  return (await findUsersByQuery(db, query))[0] ?? null;
}

function normalizeThreadId(raw: string): string {
  return clampText(raw || "default", 120);
}

interface TaskUpsert {
  userId: string;
  threadId: string;
  project?: string;
  summary: string;
  status?: TaskStatus;
  branch?: string | null;
  prUrl?: string | null;
  source?: TaskSource;
  nowMs?: number;
}

export async function upsertTask(db: D1Database, params: TaskUpsert): Promise<TaskRow> {
  const { row, statement } = prepareTaskUpsert(db, params);
  await statement.run();
  return row;
}

function prepareTaskUpsert(
  db: D1Database,
  params: TaskUpsert,
): { row: TaskRow; statement: D1PreparedStatement } {
  const now = params.nowMs ?? Date.now();
  const threadId = normalizeThreadId(params.threadId);
  const id = `${params.userId}:${threadId}`;
  const project = clampText(params.project ?? "", MAX_PROJECT_LEN);
  const summary = clampText(params.summary, MAX_SUMMARY_LEN);
  const status: TaskStatus = params.status ?? "active";
  const branch = params.branch ? clampText(params.branch, 120) : null;
  const prUrl = params.prUrl ? clampText(params.prUrl, 300) : null;
  const source: TaskSource = params.source ?? "mcp";

  const statement = db
    .prepare(
      `INSERT INTO tasks (id, user_id, thread_id, project, summary, status, branch, pr_url, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         project = excluded.project,
         summary = excluded.summary,
         status = excluded.status,
         branch = COALESCE(excluded.branch, tasks.branch),
         pr_url = COALESCE(excluded.pr_url, tasks.pr_url),
         source = excluded.source,
         updated_at = excluded.updated_at`,
    )
    .bind(id, params.userId, threadId, project, summary, status, branch, prUrl, source, now, now);

  const row: TaskRow = {
    id,
    user_id: params.userId,
    thread_id: threadId,
    project,
    summary,
    status,
    branch,
    pr_url: prUrl,
    source,
    created_at: now,
    updated_at: now,
  };
  return { row, statement };
}

export async function syncUserTasks(
  db: D1Database,
  params: {
    userId: string;
    tasks: Array<{
      thread_id: string;
      project?: string;
      summary: string;
      status?: TaskStatus;
      branch?: string | null;
      pr_url?: string | null;
    }>;
    source: TaskSource;
    pruneMissing?: boolean;
    nowMs?: number;
  },
): Promise<TaskRow[]> {
  const now = params.nowMs ?? Date.now();
  const upserts = params.tasks.map((item) =>
    prepareTaskUpsert(db, {
      userId: params.userId,
      threadId: item.thread_id,
      project: item.project,
      summary: item.summary,
      status: item.status ?? "active",
      branch: item.branch,
      prUrl: item.pr_url,
      source: params.source,
      nowMs: now,
    }),
  );
  const rows = upserts.map((u) => u.row);
  const statements = upserts.map((u) => u.statement);

  if (params.pruneMissing) {
    statements.push(
      db
        .prepare(
          `UPDATE tasks SET status = 'done', updated_at = ?
           WHERE user_id = ? AND source = ? AND status IN ('active', 'blocked')
             AND id NOT IN (SELECT value FROM json_each(?))`,
        )
        .bind(now, params.userId, params.source, JSON.stringify(rows.map((r) => r.id))),
    );
  }

  if (statements.length > 0) await db.batch(statements);
  return rows;
}

export async function completeTask(
  db: D1Database,
  params: {
    userId: string;
    threadId: string;
    summary?: string;
    nowMs?: number;
  },
): Promise<boolean> {
  const now = params.nowMs ?? Date.now();
  const id = `${params.userId}:${normalizeThreadId(params.threadId)}`;

  const result = params.summary
    ? await db
        .prepare("UPDATE tasks SET status = 'done', summary = ?, updated_at = ? WHERE id = ?")
        .bind(clampText(params.summary, MAX_SUMMARY_LEN), now, id)
        .run()
    : await db
        .prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?")
        .bind(now, id)
        .run();

  return (result.meta?.changes ?? 0) > 0;
}

export async function clearUserActiveTasks(
  db: D1Database,
  userId: string,
  nowMs?: number,
): Promise<number> {
  const now = nowMs ?? Date.now();
  const result = await db
    .prepare(
      `UPDATE tasks
       SET status = 'done', updated_at = ?
       WHERE user_id = ? AND status IN ('active', 'blocked')`,
    )
    .bind(now, userId)
    .run();
  return result.meta?.changes ?? 0;
}

export async function getTeamActivity(
  db: D1Database,
  params: {
    userId?: string;
    project?: string;
    windowHours?: number;
    includeDone?: boolean;
    nowMs?: number;
  } = {},
): Promise<TaskWithUser[]> {
  const now = params.nowMs ?? Date.now();
  const windowHours = Math.max(1, Math.min(params.windowHours ?? 16, 168));
  const since = now - windowHours * 60 * 60 * 1000;

  const clauses: string[] = ["t.updated_at >= ?"];
  const bindings: unknown[] = [since];

  if (params.userId) {
    clauses.push("t.user_id = ?");
    bindings.push(params.userId);
  }
  if (params.project) {
    clauses.push("instr(lower(t.project), lower(?)) > 0");
    bindings.push(params.project.trim());
  }
  if (!params.includeDone) {
    clauses.push("t.status IN ('active', 'blocked')");
  }

  const sql = `
    SELECT
      t.*,
      u.handle,
      u.display_name,
      u.slack_user_id
    FROM tasks t
    JOIN users u ON u.id = t.user_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY t.updated_at DESC
    LIMIT 100
  `;

  const { results } = await db
    .prepare(sql)
    .bind(...bindings)
    .all<TaskWithUser>();
  return results;
}

export async function getOverlappingTasks(
  db: D1Database,
  params: {
    excludeUserId: string;
    project: string;
    windowHours?: number;
    nowMs?: number;
  },
): Promise<TaskWithUser[]> {
  const project = params.project.trim();
  if (!project) return [];

  const now = params.nowMs ?? Date.now();
  const since = now - (params.windowHours ?? 4) * 60 * 60 * 1000;

  const { results } = await db
    .prepare(
      `SELECT
         t.*,
         u.handle,
         u.display_name,
         u.slack_user_id
       FROM tasks t
       JOIN users u ON u.id = t.user_id
       WHERE t.user_id != ?
         AND lower(t.project) = lower(?)
         AND t.status IN ('active', 'blocked')
         AND t.updated_at >= ?
       ORDER BY t.updated_at DESC
       LIMIT 10`,
    )
    .bind(params.excludeUserId, project, since)
    .all<TaskWithUser>();

  return results;
}

export async function sendMessage(
  db: D1Database,
  params: {
    fromUserId: string;
    toUserId: string;
    topic?: string;
    body: string;
    threadId?: string | null;
    nowMs?: number;
  },
): Promise<{ id: string; created_at: number }> {
  const now = params.nowMs ?? Date.now();
  const id = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  await db
    .prepare(
      `INSERT INTO messages (id, from_user_id, to_user_id, topic, body, thread_id, read_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .bind(
      id,
      params.fromUserId,
      params.toUserId,
      clampText(params.topic ?? "", MAX_TOPIC_LEN),
      clampText(params.body, MAX_BODY_LEN),
      params.threadId ? clampText(params.threadId, 120) : null,
      now,
    )
    .run();

  return { id, created_at: now };
}

export async function readInbox(
  db: D1Database,
  userId: string,
  params: {
    unreadOnly?: boolean;
    limit?: number;
    markRead?: boolean;
    nowMs?: number;
  } = {},
): Promise<MessageWithSender[]> {
  const unreadOnly = params.unreadOnly ?? true;
  const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
  const now = params.nowMs ?? Date.now();

  const where = unreadOnly ? "m.to_user_id = ? AND m.read_at IS NULL" : "m.to_user_id = ?";
  const { results } = await db
    .prepare(
      `SELECT
         m.*,
         u.handle AS from_handle,
         u.display_name AS from_display_name
       FROM messages m
       JOIN users u ON u.id = m.from_user_id
       WHERE ${where}
       ORDER BY m.created_at DESC
       LIMIT ?`,
    )
    .bind(userId, limit)
    .all<MessageWithSender>();

  if (params.markRead && results.length > 0) {
    const unreadIds = results.filter((m) => m.read_at === null).map((m) => m.id);
    for (const id of unreadIds) {
      await db.prepare("UPDATE messages SET read_at = ? WHERE id = ?").bind(now, id).run();
    }
  }

  return results;
}
