import type { MessageWithSender, TaskWithUser, UserRow } from "./types.js";

const ACTIVE_NOW_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours

export function formatRelativeTime(epochMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - epochMs) / 1000));
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function statusBadge(status: TaskWithUser["status"]): string {
  if (status === "blocked") return "🔴 blocked";
  if (status === "done") return "✅ done";
  return "";
}

/** Turns text that Slack sent us, with its `<@U1|theo>` references and entities, into plain text. */
export function slackToPlainText(text: string): string {
  return text
    .replace(/<([@#!]?)([^|>]+)(?:\|([^>]*))?>/g, (_, kind: string, target: string, label?: string) => {
      if (!kind) return target;
      return `${kind === "#" ? "#" : "@"}${(label || target).replace(/^@/, "")}`;
    })
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export function escapeForSlack(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Quoted messages and model output keep their Slack markup, so a ping in them would fire again. */
export function withoutGroupPings(text: string): string {
  return text.replace(/<!(channel|here|everyone|subteam)[^>]*>/g, "@$1");
}

function formatPrLink(prUrl: string): string {
  const escaped = escapeForSlack(prUrl);
  return /^https?:\/\//i.test(prUrl) ? `<${escaped}|PR>` : escaped;
}

function formatTaskLine(task: TaskWithUser, nowMs: number): string {
  const projectPrefix = task.project ? `*[${escapeForSlack(task.project)}]* ` : "";
  const badge = statusBadge(task.status);
  const badgePart = badge ? ` (${badge})` : "";
  const metaParts: string[] = [];
  if (task.branch) metaParts.push(`\`${escapeForSlack(task.branch)}\``);
  if (task.pr_url) metaParts.push(formatPrLink(task.pr_url));
  metaParts.push(formatRelativeTime(task.updated_at, nowMs));
  return `• ${projectPrefix}${escapeForSlack(task.summary)}${badgePart} _(${metaParts.join(" · ")})_`;
}

export interface SlackFallbackContext {
  displayName: string;
  profileStatus?: string | null;
  recentMessages?: Array<{ channelName: string; text: string; tsMs: number }>;
}

export function formatTeamActivityForSlack(params: {
  tasks: TaskWithUser[];
  targetUser?: UserRow | null;
  targetLabel?: string;
  nowMs?: number;
  slackFallback?: SlackFallbackContext | null;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  const { tasks, targetUser, targetLabel, slackFallback } = params;

  if (tasks.length === 0) {
    if (slackFallback) {
      const lines: string[] = [`*${slackFallback.displayName}* _(from Slack activity — no agent connected yet)_`];
      if (slackFallback.profileStatus) {
        lines.push(`• *Slack status:* ${slackFallback.profileStatus}`);
      }
      if (slackFallback.recentMessages && slackFallback.recentMessages.length > 0) {
        for (const msg of slackFallback.recentMessages.slice(0, 4)) {
          lines.push(
            `• *#${msg.channelName}:* ${msg.text} _(${formatRelativeTime(msg.tsMs, nowMs)})_`,
          );
        }
      }
      if (lines.length > 1) return lines.join("\n");
    }

    if (targetUser || targetLabel) {
      const name = targetUser?.display_name ?? targetLabel ?? "That teammate";
      return `No active updates from *${name}* in the last 16h.\n_They can connect their agent with \`/now setup\` or post a quick update with \`/now set <what you're doing>\`._`;
    }

    return "No active team updates in the last 16h.\n_Run `/now setup` to connect your AI agent via MCP, or `/now set <what you're working on>` to post manually._";
  }

  // Group tasks by user while preserving most-recently-active user first
  const grouped = new Map<string, { name: string; handle: string; tasks: TaskWithUser[] }>();
  for (const task of tasks) {
    const existing = grouped.get(task.user_id);
    if (existing) {
      existing.tasks.push(task);
    } else {
      grouped.set(task.user_id, {
        name: task.display_name,
        handle: task.handle,
        tasks: [task],
      });
    }
  }

  const activeSections: string[] = [];
  const earlierSections: string[] = [];

  for (const group of grouped.values()) {
    const activeNow = group.tasks.filter(
      (t) => t.status !== "done" && nowMs - t.updated_at <= ACTIVE_NOW_WINDOW_MS,
    );
    const earlier = group.tasks.filter(
      (t) => !(t.status !== "done" && nowMs - t.updated_at <= ACTIVE_NOW_WINDOW_MS),
    );

    if (activeNow.length > 0) {
      activeSections.push(
        `*${group.name}* (@${group.handle})\n${activeNow.map((t) => formatTaskLine(t, nowMs)).join("\n")}`,
      );
    }
    if (earlier.length > 0) {
      earlierSections.push(
        `*${group.name}* (@${group.handle})\n${earlier.map((t) => formatTaskLine(t, nowMs)).join("\n")}`,
      );
    }
  }

  const header = targetUser
    ? `*What ${targetUser.display_name} is working on*`
    : "*Team Activity*";

  const parts: string[] = [header];
  if (activeSections.length > 0) {
    parts.push(`🟢 *Active now*\n${activeSections.join("\n\n")}`);
  }
  if (earlierSections.length > 0) {
    parts.push(`🕒 *Earlier today*\n${earlierSections.join("\n\n")}`);
  }
  return parts.join("\n\n");
}

export function formatTeamActivityForMcp(tasks: TaskWithUser[], nowMs = Date.now()): string {
  if (tasks.length === 0) {
    return "No team activity recorded in this time window.";
  }

  const grouped = new Map<string, { name: string; handle: string; tasks: TaskWithUser[] }>();
  for (const task of tasks) {
    const existing = grouped.get(task.user_id);
    if (existing) {
      existing.tasks.push(task);
    } else {
      grouped.set(task.user_id, {
        name: task.display_name,
        handle: task.handle,
        tasks: [task],
      });
    }
  }

  const sections: string[] = [];
  for (const group of grouped.values()) {
    const lines = group.tasks.map((t) => {
      const proj = t.project ? `[${t.project}] ` : "";
      const extras = [
        `status=${t.status}`,
        t.branch ? `branch=${t.branch}` : null,
        t.pr_url ? `pr=${t.pr_url}` : null,
        `updated=${formatRelativeTime(t.updated_at, nowMs)}`,
        `thread=${t.thread_id}`,
      ]
        .filter(Boolean)
        .join(", ");
      return `- ${proj}${t.summary} (${extras})`;
    });
    sections.push(`${group.name} (@${group.handle}):\n${lines.join("\n")}`);
  }
  return sections.join("\n\n");
}

export function formatMessagesForMcp(messages: MessageWithSender[], nowMs = Date.now()): string {
  if (messages.length === 0) {
    return "No messages in your inbox.";
  }
  return messages
    .map((m) => {
      const topic = m.topic ? ` [${m.topic}]` : "";
      const state = m.read_at ? "read" : "UNREAD";
      return `- (${state}, ${formatRelativeTime(m.created_at, nowMs)}) From ${m.from_display_name} (@${m.from_handle})${topic}: ${m.body}`;
    })
    .join("\n");
}

export function formatSetupMessage(params: {
  baseUrl: string;
  rawToken: string;
  handle: string;
  repoUrl?: string;
}): string {
  const base = params.baseUrl.replace(/\/$/, "");
  const mcpUrl = `${base}/mcp`;
  const repo = params.repoUrl?.replace(/\/$/, "");
  const ruleRef = repo ? ` (see ${repo}/blob/main/AGENT_RULE.md)` : "";

  const agentPrompt = [
    "Set up the Team Hub MCP server for me so my work activity stays synced with my team:",
    "",
    '1. Connect the remote Streamable HTTP MCP server named "team-hub":',
    `   - URL: ${mcpUrl}`,
    `   - Header: Authorization: Bearer ${params.rawToken}`,
    "   Configure this globally for the AI coding tool(s) I use (e.g. T3 Code, Claude Code, Cursor, Codex). Keep the token out of any git repo.",
    "",
    `2. Add automatic Team Hub check-in rules to my global agent instructions${ruleRef}:`,
    '   - When starting a substantial work task (or switching focus), call `checkin` on `team-hub` with a stable `thread_id`, `project`, and a short 1-2 sentence team-friendly `summary` (never include secrets, PII, or raw code; skip personal/non-work projects).',
    "   - Briefly surface any overlapping teammate work or unread agent messages returned by `checkin`.",
    "   - Call `complete_task` when finishing, and use `get_team_activity`, `send_message`, and `read_inbox` to coordinate with teammates' agents.",
    "",
    `3. Verify everything works by calling \`checkin\` (or checking ${base}/api/activity) and confirming my account (@${params.handle}) is connected.`,
  ].join("\n");

  return [
    `✅ *Team Hub setup ready for @${params.handle}*`,
    `_Copy the prompt below and paste it straight into your AI agent (T3 Code, Claude Code, Cursor, Codex, etc.)—it will configure everything for you. This message is private; run \`/now setup\` again anytime to rotate your token._`,
    "",
    "```",
    agentPrompt,
    "```",
    repo ? `_Docs & manual config: ${repo}#teammate-setup_` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function formatHelpMessage(): string {
  return [
    "*Team Hub (`/now`) — Quick Reference*",
    "• `/now` — See what the whole team is working on right now",
    "• `/now @teammate` (or `/now theo`) — See one person's active & recent threads",
    "• `/now set [Project] What you're working on` — Post a manual update",
    "• `/now clear` — Mark your active tasks as done",
    "• `/now share [@teammate]` — Post the summary publicly in this channel",
    "• `/now setup` — Get your private MCP token & setup snippet for your AI agents",
    "",
    "You can also mention *@teamhub* or DM the bot with natural questions like _\"what is theo doing?\"_ or _\"who is working on proxy?\"_",
  ].join("\n");
}
