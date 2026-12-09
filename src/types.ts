export interface Env {
  DB: D1Database;
  AI?: Ai;
  GITHUB_REPO_URL?: string;
  PUBLIC_BASE_URL?: string;
  SLACK_SIGNING_SECRET?: string;
  SLACK_BOT_TOKEN?: string;
  SLACK_TEAM_ID?: string;
  ADMIN_SECRET?: string;
}

export type TaskStatus = "active" | "blocked" | "done";
export type TaskSource = "mcp" | "t3_sync" | "slack";

export interface UserRow {
  id: string;
  slack_user_id: string | null;
  handle: string;
  display_name: string;
  token_hash: string;
  created_at: number;
  updated_at: number;
}

export interface TaskRow {
  id: string;
  user_id: string;
  thread_id: string;
  project: string;
  summary: string;
  status: TaskStatus;
  branch: string | null;
  pr_url: string | null;
  source: TaskSource;
  created_at: number;
  updated_at: number;
}

export interface TaskWithUser extends TaskRow {
  handle: string;
  display_name: string;
  slack_user_id: string | null;
}

export interface MessageWithSender {
  id: string;
  from_user_id: string;
  to_user_id: string;
  from_handle: string;
  from_display_name: string;
  topic: string;
  body: string;
  thread_id: string | null;
  read_at: number | null;
  created_at: number;
}
