import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { extractBearerToken, timingSafeEqual } from "./auth.js";
import {
  findUserByQuery,
  getTeamActivity,
  getUserByToken,
  readInbox,
  syncUserTasks,
  upsertUserWithNewToken,
} from "./db.js";
import { handleAuthenticatedMcpRequest } from "./mcp.js";
import { handleSlackCommand, handleSlackEvents } from "./slack.js";
import type { Env } from "./types.js";

const app = new Hono<{ Bindings: Env }>();

app.use(bodyLimit({ maxSize: 1024 * 1024 }));

app.get("/", (c) => {
  return c.json({
    ok: true,
    service: "team-hub",
    description: "Cloudflare Worker team activity & agent coordination hub (MCP + Slack)",
    endpoints: {
      health: "/health",
      mcp: "/mcp",
      sync: "/api/sync",
      activity: "/api/activity",
      slackCommands: "/slack/commands",
      slackEvents: "/slack/events",
    },
  });
});

app.get("/health", async (c) => {
  try {
    await c.env.DB.prepare("SELECT 1").first();
    return c.json({ ok: true, db: "connected" });
  } catch (err) {
    return c.json(
      { ok: false, db: "error", message: err instanceof Error ? err.message : "unknown" },
      500,
    );
  }
});

// Remote MCP endpoint (Streamable HTTP, per-teammate Bearer auth)
app.all("/mcp", async (c) => {
  if (c.req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  const token = extractBearerToken(c.req.raw);
  if (!token) {
    return c.json(
      { error: "Missing Authorization: Bearer <token> header. Run `/now setup` in Slack to get your personal token." },
      401,
    );
  }

  const user = await getUserByToken(c.env.DB, token);
  if (!user) {
    return c.json({ error: "Invalid or revoked token. Run `/now setup` in Slack to rotate it." }, 401);
  }

  return handleAuthenticatedMcpRequest(c.req.raw, c.env, user);
});

const syncPayloadSchema = z.object({
  source: z.enum(["mcp", "t3_sync", "slack"]).default("t3_sync"),
  prune_missing: z.boolean().default(false),
  tasks: z
    .array(
      z.object({
        thread_id: z.string().min(1),
        project: z.string().default(""),
        summary: z.string().min(1),
        status: z.enum(["active", "blocked", "done"]).default("active"),
        branch: z.string().nullable().optional(),
        pr_url: z.string().nullable().optional(),
      }),
    )
    .max(50),
});

// Bulk activity sync endpoint (great for T3 Code scheduled tasks or custom webhooks)
app.post("/api/sync", async (c) => {
  const token = extractBearerToken(c.req.raw);
  if (!token) return c.json({ error: "Missing Bearer token" }, 401);

  const user = await getUserByToken(c.env.DB, token);
  if (!user) return c.json({ error: "Invalid token" }, 401);

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const parsed = syncPayloadSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  const synced = await syncUserTasks(c.env.DB, {
    userId: user.id,
    tasks: parsed.data.tasks,
    source: parsed.data.source,
    pruneMissing: parsed.data.prune_missing,
  });

  const unread = await readInbox(c.env.DB, user.id, {
    unreadOnly: true,
    limit: 10,
    markRead: false,
  });

  return c.json({
    ok: true,
    user: { id: user.id, handle: user.handle, display_name: user.display_name },
    synced_count: synced.length,
    unread_messages: unread.length,
  });
});

app.get("/api/activity", async (c) => {
  const token = extractBearerToken(c.req.raw);
  if (!token) return c.json({ error: "Missing Bearer token" }, 401);

  const user = await getUserByToken(c.env.DB, token);
  if (!user) return c.json({ error: "Invalid token" }, 401);

  const person = c.req.query("person");
  const project = c.req.query("project");
  const hoursRaw = Number(c.req.query("hours") || "16");
  const includeDone = c.req.query("include_done") === "true";

  let userId: string | undefined;
  if (person) {
    const target = await findUserByQuery(c.env.DB, person);
    if (!target) {
      return c.json({ ok: true, tasks: [] });
    }
    userId = target.id;
  }

  const tasks = await getTeamActivity(c.env.DB, {
    userId,
    project: project || undefined,
    windowHours: Number.isFinite(hoursRaw) ? hoursRaw : 16,
    includeDone,
  });

  return c.json({ ok: true, tasks });
});

const adminCreateUserSchema = z.object({
  handle: z.string().min(1),
  display_name: z.string().min(1),
  slack_user_id: z.string().nullable().optional(),
});

// Optional admin provisioning endpoint for teams using MCP without Slack (disabled unless ADMIN_SECRET is set)
app.post("/api/admin/users", async (c) => {
  if (!c.env.ADMIN_SECRET) {
    return c.json({ error: "Admin provisioning is disabled (ADMIN_SECRET not set)." }, 404);
  }

  const token = extractBearerToken(c.req.raw);
  if (!token || !timingSafeEqual(token, c.env.ADMIN_SECRET)) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const parsed = adminCreateUserSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  const { user, rawToken, created } = await upsertUserWithNewToken(c.env.DB, {
    handle: parsed.data.handle,
    displayName: parsed.data.display_name,
    slackUserId: parsed.data.slack_user_id ?? null,
  });

  return c.json(
    {
      ok: true,
      created,
      user: {
        id: user.id,
        handle: user.handle,
        display_name: user.display_name,
        slack_user_id: user.slack_user_id,
      },
      token: rawToken,
    },
    created ? 201 : 200,
  );
});

// Slack integrations
app.post("/slack/commands", (c) => handleSlackCommand(c.req.raw, c.env));
app.post("/slack/events", (c) => handleSlackEvents(c.req.raw, c.env, c.executionCtx));

export default app;
