import { verifySlackSignature } from "./auth.js";
import {
  clearUserActiveTasks,
  findUserByQuery,
  getTeamActivity,
  getUserBySlackId,
  listUsers,
  normalizeHandle,
  upsertTask,
  upsertUserWithNewToken,
} from "./db.js";
import {
  escapeForSlack,
  formatHelpMessage,
  formatRelativeTime,
  formatSetupMessage,
  formatTeamActivityForSlack,
  slackToPlainText,
  withoutGroupPings,
  type SlackFallbackContext,
} from "./format.js";
import type { Env, TaskWithUser, UserRow } from "./types.js";

const SLACK_API_BASE = "https://slack.com/api";

interface SlackApiResponse {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

async function slackApi(
  botToken: string,
  method: string,
  payload?: Record<string, unknown>,
  useGet = false,
): Promise<SlackApiResponse> {
  if (useGet) {
    const url = new URL(`${SLACK_API_BASE}/${method}`);
    for (const [k, v] of Object.entries(payload ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${botToken}` },
    });
    return (await res.json()) as SlackApiResponse;
  }

  const res = await fetch(`${SLACK_API_BASE}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${botToken}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(payload ?? {}),
  });
  return (await res.json()) as SlackApiResponse;
}

interface SlackUserProfile {
  id: string;
  handle: string;
  displayName: string;
  profileStatus: string | null;
}

async function fetchSlackUserInfo(
  botToken: string | undefined,
  slackUserId: string,
): Promise<SlackUserProfile | null> {
  if (!botToken) return null;
  try {
    const res = await slackApi(botToken, "users.info", { user: slackUserId }, true);
    if (!res.ok || !res.user || typeof res.user !== "object") return null;
    const u = res.user as {
      id?: string;
      name?: string;
      real_name?: string;
      profile?: {
        display_name?: string;
        real_name?: string;
        status_text?: string;
        status_emoji?: string;
      };
    };
    const displayName =
      u.profile?.display_name?.trim() ||
      u.profile?.real_name?.trim() ||
      u.real_name?.trim() ||
      u.name?.trim() ||
      slackUserId;
    const handle = normalizeHandle(u.name || displayName) || slackUserId.toLowerCase();
    const statusText = u.profile?.status_text?.trim();
    const statusEmoji = u.profile?.status_emoji?.trim();
    const profileStatus = statusText
      ? [statusEmoji, statusText].filter(Boolean).join(" ")
      : null;

    return {
      id: u.id || slackUserId,
      handle,
      displayName,
      profileStatus,
    };
  } catch {
    return null;
  }
}

async function findSlackUserByName(
  botToken: string | undefined,
  query: string,
  wholeWord = false,
): Promise<SlackUserProfile | null> {
  if (!botToken) return null;
  const mentionMatch = query.trim().match(/^<@([A-Z0-9]+)(?:\|[^>]+)?>$/i);
  if (mentionMatch) {
    return fetchSlackUserInfo(botToken, mentionMatch[1].toUpperCase());
  }

  const needle = query.trim().replace(/^@/, "").toLowerCase();
  if (!needle) return null;

  try {
    const res = await slackApi(botToken, "users.list", { limit: 200 }, true);
    if (!res.ok || !Array.isArray(res.members)) return null;

    type Member = {
      id?: string;
      deleted?: boolean;
      is_bot?: boolean;
      name?: string;
      real_name?: string;
      profile?: {
        display_name?: string;
        real_name?: string;
        status_text?: string;
        status_emoji?: string;
      };
    };

    const prefix = wholeWord ? `${needle} ` : needle;
    const members = (res.members as Member[]).filter((m) => !m.deleted && !m.is_bot && m.id);
    const match =
      members.find((m) => (m.name || "").toLowerCase() === needle) ||
      members.find((m) => (m.profile?.display_name || "").toLowerCase() === needle) ||
      members.find((m) => (m.real_name || "").toLowerCase() === needle) ||
      members.find((m) => (m.real_name || "").toLowerCase().startsWith(prefix)) ||
      members.find((m) => (m.profile?.display_name || "").toLowerCase().startsWith(prefix));

    if (!match || !match.id) return null;

    const displayName =
      match.profile?.display_name?.trim() ||
      match.profile?.real_name?.trim() ||
      match.real_name?.trim() ||
      match.name?.trim() ||
      match.id;
    const statusText = match.profile?.status_text?.trim();
    const statusEmoji = match.profile?.status_emoji?.trim();

    return {
      id: match.id,
      handle: normalizeHandle(match.name || displayName) || match.id.toLowerCase(),
      displayName,
      profileStatus: statusText ? [statusEmoji, statusText].filter(Boolean).join(" ") : null,
    };
  } catch {
    return null;
  }
}

/**
 * Privacy-respecting fallback for teammates who have not connected an agent yet:
 * reads their Slack profile status and recent messages from today in public channels
 * that the bot has explicitly been invited to. Never reads DMs or private channels.
 */
async function fetchSlackFallbackActivity(
  botToken: string | undefined,
  profile: SlackUserProfile,
  includeChannelHistory: boolean,
  nowMs = Date.now(),
): Promise<SlackFallbackContext> {
  const result: SlackFallbackContext = {
    displayName: profile.displayName,
    profileStatus: profile.profileStatus,
    recentMessages: [],
  };

  if (!botToken || !includeChannelHistory) return result;

  try {
    const convs = await slackApi(
      botToken,
      "users.conversations",
      { types: "public_channel", exclude_archived: true, limit: 10 },
      true,
    );
    if (!convs.ok || !Array.isArray(convs.channels)) return result;

    const channels = (convs.channels as Array<{ id?: string; name?: string }>)
      .filter((ch) => ch.id && ch.name)
      .slice(0, 5);
    const oldestSec = Math.floor((nowMs - 16 * 60 * 60 * 1000) / 1000);

    const histories = await Promise.all(
      channels.map(async (ch) => {
        const hist = await slackApi(
          botToken,
          "conversations.history",
          { channel: ch.id, oldest: oldestSec, limit: 40 },
          true,
        );
        if (!hist.ok || !Array.isArray(hist.messages)) return [];
        type Msg = { user?: string; text?: string; ts?: string; subtype?: string; bot_id?: string };
        return (hist.messages as Msg[])
          .filter(
            (m) =>
              m.user === profile.id &&
              !m.subtype &&
              !m.bot_id &&
              m.text &&
              m.text.trim().length > 0,
          )
          .slice(0, 5)
          .map((m) => ({
            channelName: ch.name!,
            text: m.text!.trim().replace(/\s+/g, " ").slice(0, 180),
            tsMs: Math.round(Number(m.ts || 0) * 1000) || nowMs,
          }));
      }),
    );

    result.recentMessages = histories
      .flat()
      .sort((a, b) => b.tsMs - a.tsMs)
      .slice(0, 6);
  } catch {
    // Fallback is best-effort; never fail the Slack reply
  }

  return result;
}

export function parseManualSetInput(raw: string): { project: string; summary: string } {
  const trimmed = raw.trim();
  const bracketMatch = trimmed.match(/^\[([^\]]{1,60})\]\s+(.+)$/);
  if (bracketMatch) {
    return {
      project: bracketMatch[1].trim(),
      summary: bracketMatch[2].trim(),
    };
  }
  return { project: "", summary: trimmed };
}

export type ParsedNowCommand =
  | { kind: "all"; share: boolean }
  | { kind: "help" }
  | { kind: "setup" }
  | { kind: "clear" }
  | { kind: "set"; project: string; summary: string }
  | { kind: "user"; query: string; share: boolean };

export function parseNowCommand(rawText: string): ParsedNowCommand {
  const text = rawText.trim();
  if (!text) return { kind: "all", share: false };

  const [firstRaw, ...restParts] = text.split(/\s+/);
  const first = firstRaw.toLowerCase();
  const rest = restParts.join(" ").trim();

  if (first === "help" || first === "-h" || first === "--help") {
    return { kind: "help" };
  }
  if (first === "setup" || first === "token" || first === "connect" || first === "revoke") {
    return { kind: "setup" };
  }
  if (first === "clear" || first === "done") {
    return { kind: "clear" };
  }
  if (first === "set") {
    if (!rest) return { kind: "help" };
    const { project, summary } = parseManualSetInput(slackToPlainText(rest));
    return { kind: "set", project, summary };
  }
  if (first === "share") {
    if (!rest) return { kind: "all", share: true };
    return { kind: "user", query: rest, share: true };
  }

  return { kind: "user", query: text, share: false };
}

async function verifySlackRequest(request: Request, env: Env): Promise<{ ok: true; rawBody: string } | { ok: false; response: Response }> {
  if (!env.SLACK_SIGNING_SECRET) {
    return {
      ok: false,
      response: Response.json(
        { error: "SLACK_SIGNING_SECRET is not configured on this Worker." },
        { status: 500 },
      ),
    };
  }

  const rawBody = await request.text();
  const valid = await verifySlackSignature({
    signingSecret: env.SLACK_SIGNING_SECRET,
    timestamp: request.headers.get("x-slack-request-timestamp"),
    signature: request.headers.get("x-slack-signature"),
    rawBody,
  });

  if (!valid) {
    return { ok: false, response: new Response("Invalid Slack signature", { status: 401 }) };
  }

  return { ok: true, rawBody };
}

function slackResponse(text: string, inChannel = false): Response {
  return Response.json({
    response_type: inChannel ? "in_channel" : "ephemeral",
    text: withoutGroupPings(text),
  });
}

function resolvePublicBaseUrl(request: Request, env: Env): string {
  if (env.PUBLIC_BASE_URL) return env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

export async function handleSlackCommand(request: Request, env: Env): Promise<Response> {
  const verified = await verifySlackRequest(request, env);
  if (!verified.ok) return verified.response;

  const form = new URLSearchParams(verified.rawBody);
  const teamId = form.get("team_id") || "";
  if (env.SLACK_TEAM_ID && teamId && teamId !== env.SLACK_TEAM_ID) {
    return slackResponse("This Team Hub instance is locked to a different Slack workspace.");
  }

  const callerSlackId = form.get("user_id") || "";
  const callerUserName = form.get("user_name") || "teammate";
  const text = form.get("text") || "";
  const cmd = parseNowCommand(text);

  if (cmd.kind === "help") {
    return slackResponse(formatHelpMessage());
  }

  if (cmd.kind === "setup") {
    const slackProfile = callerSlackId
      ? await fetchSlackUserInfo(env.SLACK_BOT_TOKEN, callerSlackId)
      : null;

    const { user, rawToken } = await upsertUserWithNewToken(env.DB, {
      slackUserId: callerSlackId || null,
      handle: slackProfile?.handle || callerUserName,
      displayName: slackProfile?.displayName || callerUserName,
    });

    return slackResponse(
      formatSetupMessage({
        baseUrl: resolvePublicBaseUrl(request, env),
        rawToken,
        handle: user.handle,
        repoUrl: env.GITHUB_REPO_URL,
      }),
    );
  }

  if (cmd.kind === "set") {
    let user = callerSlackId ? await getUserBySlackId(env.DB, callerSlackId) : null;
    if (!user) {
      const slackProfile = callerSlackId
        ? await fetchSlackUserInfo(env.SLACK_BOT_TOKEN, callerSlackId)
        : null;
      const provisioned = await upsertUserWithNewToken(env.DB, {
        slackUserId: callerSlackId || null,
        handle: slackProfile?.handle || callerUserName,
        displayName: slackProfile?.displayName || callerUserName,
      });
      user = provisioned.user;
    }

    await upsertTask(env.DB, {
      userId: user.id,
      threadId: "slack-manual",
      project: cmd.project,
      summary: cmd.summary,
      status: "active",
      source: "slack",
    });

    const projectPrefix = cmd.project ? `*[${escapeForSlack(cmd.project)}]* ` : "";
    return slackResponse(`✅ Updated your status: ${projectPrefix}${escapeForSlack(cmd.summary)}`);
  }

  if (cmd.kind === "clear") {
    const user = callerSlackId ? await getUserBySlackId(env.DB, callerSlackId) : null;
    if (!user) {
      return slackResponse("You don't have any active tasks right now.");
    }
    const cleared = await clearUserActiveTasks(env.DB, user.id);
    return slackResponse(
      cleared > 0
        ? `✅ Marked ${cleared} active task${cleared === 1 ? "" : "s"} as done.`
        : "You don't have any active tasks right now.",
    );
  }

  if (cmd.kind === "all") {
    const tasks = await getTeamActivity(env.DB, { windowHours: 16, includeDone: false });
    return slackResponse(formatTeamActivityForSlack({ tasks }), cmd.share);
  }

  // cmd.kind === "user"
  const targetUser = await findUserByQuery(env.DB, cmd.query);
  if (targetUser) {
    const tasks = await getTeamActivity(env.DB, {
      userId: targetUser.id,
      windowHours: 16,
      includeDone: true,
    });

    let slackFallback: SlackFallbackContext | null = null;
    if (tasks.length === 0 && targetUser.slack_user_id && env.SLACK_BOT_TOKEN) {
      const profile = await fetchSlackUserInfo(env.SLACK_BOT_TOKEN, targetUser.slack_user_id);
      if (profile?.profileStatus) {
        slackFallback = {
          displayName: profile.displayName,
          profileStatus: profile.profileStatus,
        };
      }
    }

    return slackResponse(
      formatTeamActivityForSlack({ tasks, targetUser, slackFallback }),
      cmd.share,
    );
  }

  // Fallback: teammate is in Slack but hasn't connected Team Hub yet
  const slackProfile = await findSlackUserByName(env.SLACK_BOT_TOKEN, cmd.query);
  if (slackProfile) {
    const slackFallback = await fetchSlackFallbackActivity(env.SLACK_BOT_TOKEN, slackProfile, false);
    return slackResponse(
      formatTeamActivityForSlack({
        tasks: [],
        targetLabel: slackProfile.displayName,
        slackFallback,
      }),
      cmd.share,
    );
  }

  return slackResponse(
    formatTeamActivityForSlack({ tasks: [], targetLabel: cmd.query }),
    cmd.share,
  );
}

interface SlackEventEnvelope {
  type?: string;
  challenge?: string;
  team_id?: string;
  authorizations?: Array<{ user_id?: string; is_bot?: boolean }>;
  event?: {
    type?: string;
    channel?: string;
    channel_type?: string;
    user?: string;
    text?: string;
    ts?: string;
    thread_ts?: string;
    bot_id?: string;
    subtype?: string;
  };
}

function extractAiText(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const r = result as {
    response?: unknown;
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  if (typeof r.response === "string" && r.response.trim()) return r.response.trim();
  const choiceText = r.choices?.[0]?.message?.content;
  if (typeof choiceText === "string" && choiceText.trim()) return choiceText.trim();
  return null;
}

async function resolveTargetFromQuestion(
  question: string,
  env: Env,
  registeredUsers: UserRow[],
): Promise<{ user: UserRow | null; slackProfile: SlackUserProfile | null }> {
  // Check for explicit Slack user mentions in the question (after stripping the bot mention)
  const mentionMatch = question.match(/<@([A-Z0-9]+)>/i);
  if (mentionMatch) {
    const slackId = mentionMatch[1].toUpperCase();
    const user = registeredUsers.find((u) => u.slack_user_id === slackId) ?? null;
    if (user) return { user, slackProfile: null };
    const slackProfile = await fetchSlackUserInfo(env.SLACK_BOT_TOKEN, slackId);
    return { user: null, slackProfile };
  }

  const lower = question.toLowerCase();
  for (const u of registeredUsers) {
    const firstName = u.display_name.toLowerCase().split(/\s+/)[0];
    const handle = u.handle.toLowerCase();
    const pattern = new RegExp(`\\b(${escapeRegex(handle)}|${escapeRegex(firstName)})\\b`, "i");
    if (pattern.test(lower)) {
      return { user: u, slackProfile: null };
    }
  }

  // Try extracting a name from patterns like "what is Sarah doing" or "what's Alex working on"
  const namePattern = question.match(
    /(?:what(?:'s| is)\s+|how(?:'s| is)\s+|status\s+(?:of|for)\s+)([A-Za-z][A-Za-z0-9._-]{1,30})/i,
  );
  if (namePattern && !["everyone", "everybody", "the", "team"].includes(namePattern[1].toLowerCase())) {
    const slackProfile = await findSlackUserByName(env.SLACK_BOT_TOKEN, namePattern[1], true);
    if (slackProfile) return { user: null, slackProfile };
  }

  return { user: null, slackProfile: null };
}

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function answerNaturalLanguageQuestion(params: {
  question: string;
  env: Env;
  nowMs?: number;
}): Promise<string> {
  const nowMs = params.nowMs ?? Date.now();
  const { question, env } = params;

  const target = await resolveTargetFromQuestion(question, env, await listUsers(env.DB));
  const relevantTasks: TaskWithUser[] = target.slackProfile
    ? []
    : await getTeamActivity(env.DB, {
        userId: target.user?.id,
        windowHours: 24,
        includeDone: true,
        nowMs,
      });

  // If asking about a specific teammate who has no agent check-ins, fall back to Slack signals
  let slackFallback: SlackFallbackContext | null = null;
  if (relevantTasks.length === 0) {
    const fallbackProfile =
      target.slackProfile ??
      (target.user?.slack_user_id
        ? await fetchSlackUserInfo(env.SLACK_BOT_TOKEN, target.user.slack_user_id)
        : null);
    if (fallbackProfile) {
      slackFallback = await fetchSlackFallbackActivity(
        env.SLACK_BOT_TOKEN,
        fallbackProfile,
        true,
        nowMs,
      );
    }
  }

  const structuredFallback = formatTeamActivityForSlack({
    tasks: relevantTasks,
    targetUser: target.user,
    targetLabel: target.slackProfile?.displayName,
    nowMs,
    slackFallback,
  });

  const hasSlackSignals = Boolean(
    slackFallback &&
      (slackFallback.profileStatus || (slackFallback.recentMessages?.length ?? 0) > 0),
  );

  if (!env.AI || (relevantTasks.length === 0 && !hasSlackSignals)) {
    return structuredFallback;
  }

  const contextLines: string[] = [];
  if (relevantTasks.length > 0) {
    contextLines.push("TRACKED AGENT & STATUS ACTIVITY (last 24h):");
    for (const t of relevantTasks.slice(0, 40)) {
      const proj = t.project ? `[${t.project}] ` : "";
      const extras = [
        `status=${t.status}`,
        t.branch ? `branch=${t.branch}` : null,
        `updated=${formatRelativeTime(t.updated_at, nowMs)}`,
      ]
        .filter(Boolean)
        .join(", ");
      contextLines.push(`- ${t.display_name} (@${t.handle}): ${proj}${t.summary} (${extras})`);
    }
  }

  if (slackFallback) {
    contextLines.push(`\nSLACK FALLBACK SIGNALS FOR ${slackFallback.displayName}:`);
    if (slackFallback.profileStatus) {
      contextLines.push(`- Slack profile status: ${slackFallback.profileStatus}`);
    }
    for (const m of slackFallback.recentMessages ?? []) {
      contextLines.push(
        `- #${m.channelName} (${formatRelativeTime(m.tsMs, nowMs)}): ${m.text}`,
      );
    }
  }

  try {
    const aiResult = await env.AI.run(
      "@cf/meta/llama-3.1-8b-instruct-fast" as keyof AiModels,
      {
        messages: [
          {
            role: "system",
            content:
              "You are Team Hub, a concise internal Slack assistant. Answer the teammate's question using ONLY the activity data provided below. Format cleanly in Slack mrkdwn (bullet points, bold names/projects, relative timestamps like '12m ago'). Keep it short (3-6 lines). Never invent tasks or speculate beyond the data. If data comes from Slack fallback signals, briefly note that they haven't connected an agent yet.",
          },
          {
            role: "user",
            content: `Question: ${question}\n\n${contextLines.join("\n")}`,
          },
        ],
        max_tokens: 350,
      },
    );

    const text = extractAiText(aiResult);
    if (text) return text;
  } catch {
    // Gracefully fall back to structured formatting if Workers AI errors
  }

  return structuredFallback;
}

export async function handleSlackEvents(
  request: Request,
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
): Promise<Response> {
  const verified = await verifySlackRequest(request, env);
  if (!verified.ok) return verified.response;

  let payload: SlackEventEnvelope;
  try {
    payload = JSON.parse(verified.rawBody) as SlackEventEnvelope;
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  if (payload.type === "url_verification" && payload.challenge) {
    return Response.json({ challenge: payload.challenge });
  }

  // After a timeout the first delivery may still be answered; other failures never reached us
  const retryReason = request.headers.get("x-slack-retry-reason") ?? "http_timeout";
  if (request.headers.get("x-slack-retry-num") && retryReason === "http_timeout") {
    return new Response("ok", { status: 200 });
  }

  if (env.SLACK_TEAM_ID && payload.team_id && payload.team_id !== env.SLACK_TEAM_ID) {
    return new Response("ok", { status: 200 });
  }

  const event = payload.event;
  if (!event || event.bot_id || event.subtype || !event.channel || !event.text) {
    return new Response("ok", { status: 200 });
  }

  const isMention = event.type === "app_mention";
  const isDirectMessage = event.type === "message" && event.channel_type === "im";
  if (!isMention && !isDirectMessage) {
    return new Response("ok", { status: 200 });
  }

  if (!env.SLACK_BOT_TOKEN) {
    return new Response("ok", { status: 200 });
  }

  const botUserId = payload.authorizations?.find((a) => a.is_bot)?.user_id;
  const withoutBot = event.text.replaceAll(`<@${botUserId}>`, "");
  const cleanedQuestion = (
    isMention && withoutBot === event.text
      ? event.text.replace(/^<@[A-Z0-9]+>\s*/i, "")
      : withoutBot
  ).trim();

  const channel = event.channel;
  const threadTs = event.thread_ts || event.ts;
  const botToken = env.SLACK_BOT_TOKEN;

  ctx.waitUntil(
    (async () => {
      const answer = cleanedQuestion
        ? await answerNaturalLanguageQuestion({ question: cleanedQuestion, env })
        : formatTeamActivityForSlack({
            tasks: await getTeamActivity(env.DB, { windowHours: 16, includeDone: false }),
          });

      await slackApi(botToken, "chat.postMessage", {
        channel,
        thread_ts: threadTs,
        text: withoutGroupPings(answer),
        unfurl_links: false,
      });
    })(),
  );

  return new Response("ok", { status: 200 });
}
