import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { sha256Hex, verifySlackSignature } from "../src/auth.js";
import {
  clearUserActiveTasks,
  completeTask,
  findUserByQuery,
  getOverlappingTasks,
  getTeamActivity,
  getUserByToken,
  readInbox,
  sendMessage,
  syncUserTasks,
  upsertTask,
  upsertUserWithNewToken,
} from "../src/db.js";
import app from "../src/index.js";
import { parseManualSetInput, parseNowCommand } from "../src/slack.js";
import type { Env } from "../src/types.js";

/**
 * Lightweight D1-compatible wrapper over Node's built-in SQLite so tests execute
 * real SQL against migrations/0001_init.sql without external services.
 */
function createTestD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const migrationSql = readFileSync(
    resolve(process.cwd(), "migrations/0001_init.sql"),
    "utf8",
  );
  sqlite.exec(migrationSql);

  const makeStatement = (sql: string, bound: unknown[] = []) => ({
    bind(...params: unknown[]) {
      return makeStatement(sql, params);
    },
    async first<T = Record<string, unknown>>() {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(...(bound as never[])) as T | undefined;
      return row ?? null;
    },
    async all<T = Record<string, unknown>>() {
      const stmt = sqlite.prepare(sql);
      const results = stmt.all(...(bound as never[])) as T[];
      return { results, success: true, meta: {} };
    },
    async run() {
      const stmt = sqlite.prepare(sql);
      const info = stmt.run(...(bound as never[]));
      return {
        results: [],
        success: true,
        meta: { changes: Number(info.changes ?? 0) },
      };
    },
  });

  return {
    prepare(sql: string) {
      return makeStatement(sql);
    },
  } as unknown as D1Database;
}

async function signSlackBody(secret: string, body: string, ts?: number): Promise<{
  timestamp: string;
  signature: string;
}> {
  const timestamp = String(ts ?? Math.floor(Date.now() / 1000));
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`v0:${timestamp}:${body}`),
  );
  const hex = Array.from(new Uint8Array(sigBuf), (b) => b.toString(16).padStart(2, "0")).join("");
  return { timestamp, signature: `v0=${hex}` };
}

function makeExecCtx(): { ctx: ExecutionContext; pending: Promise<unknown>[] } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return { ctx, pending };
}

describe("auth & Slack signature verification", () => {
  it("verifies valid Slack signatures and rejects tampered or expired ones", async () => {
    const secret = "test_signing_secret_123";
    const body = "command=%2Fnow&text=theo";
    const now = 1_750_000_000;
    const { timestamp, signature } = await signSlackBody(secret, body, now);

    expect(
      await verifySlackSignature({
        signingSecret: secret,
        timestamp,
        signature,
        rawBody: body,
        nowSeconds: now + 30,
      }),
    ).toBe(true);

    expect(
      await verifySlackSignature({
        signingSecret: secret,
        timestamp,
        signature,
        rawBody: body + "tampered",
        nowSeconds: now + 30,
      }),
    ).toBe(false);

    expect(
      await verifySlackSignature({
        signingSecret: secret,
        timestamp,
        signature,
        rawBody: body,
        nowSeconds: now + 600,
      }),
    ).toBe(false);
  });

  it("hashes tokens deterministically with SHA-256", async () => {
    const hashA = await sha256Hex("th_live_abc");
    const hashB = await sha256Hex("th_live_abc");
    expect(hashA).toBe(hashB);
    expect(hashA).toHaveLength(64);
  });
});

describe("command parsing", () => {
  it("parses /now subcommands accurately", () => {
    expect(parseNowCommand("")).toEqual({ kind: "all", share: false });
    expect(parseNowCommand("help")).toEqual({ kind: "help" });
    expect(parseNowCommand("setup")).toEqual({ kind: "setup" });
    expect(parseNowCommand("clear")).toEqual({ kind: "clear" });
    expect(parseNowCommand("share")).toEqual({ kind: "all", share: true });
    expect(parseNowCommand("share @theo")).toEqual({
      kind: "user",
      query: "@theo",
      share: true,
    });
    expect(parseNowCommand("@theo")).toEqual({
      kind: "user",
      query: "@theo",
      share: false,
    });
    expect(parseNowCommand("set [Proxy] Refactoring auth middleware")).toEqual({
      kind: "set",
      project: "Proxy",
      summary: "Refactoring auth middleware",
    });
    expect(parseManualSetInput("Reviewing Q2 roadmap")).toEqual({
      project: "",
      summary: "Reviewing Q2 roadmap",
    });
  });
});

describe("D1 data layer", () => {
  it("supports multi-thread tasks, overlap detection, sync pruning, and agent messaging", async () => {
    const db = createTestD1();
    const t0 = 1_750_000_000_000;

    const { user: theo, rawToken: theoToken } = await upsertUserWithNewToken(db, {
      slackUserId: "U111",
      handle: "theo",
      displayName: "Theo Steiger",
      nowMs: t0,
    });
    const { user: alex } = await upsertUserWithNewToken(db, {
      slackUserId: "U222",
      handle: "alex",
      displayName: "Alex Rivera",
      nowMs: t0,
    });

    // Token auth & lookup formats
    expect((await getUserByToken(db, theoToken))?.id).toBe(theo.id);
    expect((await findUserByQuery(db, "<@U111|theo>"))?.id).toBe(theo.id);
    expect((await findUserByQuery(db, "@theo"))?.id).toBe(theo.id);
    expect((await findUserByQuery(db, "Alex"))?.id).toBe(alex.id);

    // Rotating token invalidates old token
    const { rawToken: theoNewToken } = await upsertUserWithNewToken(db, {
      slackUserId: "U111",
      handle: "theo",
      displayName: "Theo Steiger",
      nowMs: t0 + 1000,
    });
    expect(await getUserByToken(db, theoToken)).toBeNull();
    expect((await getUserByToken(db, theoNewToken))?.id).toBe(theo.id);

    // Concurrent threads for Theo + overlapping project for Alex
    await upsertTask(db, {
      userId: theo.id,
      threadId: "thr-skills",
      project: "Proxy",
      summary: "Running skills pipeline to generate all resources",
      status: "active",
      source: "t3_sync",
      nowMs: t0 + 2000,
    });
    await upsertTask(db, {
      userId: theo.id,
      threadId: "thr-ui",
      project: "Proxy",
      summary: "Polishing proxy interface components",
      status: "active",
      source: "t3_sync",
      nowMs: t0 + 3000,
    });
    await upsertTask(db, {
      userId: alex.id,
      threadId: "thr-alex",
      project: "proxy",
      summary: "Adding rate-limit middleware",
      status: "active",
      source: "mcp",
      nowMs: t0 + 4000,
    });

    const overlaps = await getOverlappingTasks(db, {
      excludeUserId: alex.id,
      project: "Proxy",
      nowMs: t0 + 5000,
    });
    expect(overlaps).toHaveLength(2);
    expect(overlaps.every((o) => o.user_id === theo.id)).toBe(true);

    // Sync with pruneMissing marks removed t3_sync thread done without touching manual/mcp tasks
    await syncUserTasks(db, {
      userId: theo.id,
      source: "t3_sync",
      pruneMissing: true,
      tasks: [
        {
          thread_id: "thr-ui",
          project: "Proxy",
          summary: "Polishing proxy interface components (v2)",
        },
      ],
      nowMs: t0 + 6000,
    });

    const theoActive = await getTeamActivity(db, {
      userId: theo.id,
      includeDone: false,
      nowMs: t0 + 7000,
    });
    expect(theoActive).toHaveLength(1);
    expect(theoActive[0].thread_id).toBe("thr-ui");

    // Agent-to-agent messaging
    await sendMessage(db, {
      fromUserId: alex.id,
      toUserId: theo.id,
      topic: "Proxy auth",
      body: "Did we finalize the header format for /v2/proxy?",
      nowMs: t0 + 8000,
    });
    const unread = await readInbox(db, theo.id, {
      unreadOnly: true,
      markRead: true,
      nowMs: t0 + 9000,
    });
    expect(unread).toHaveLength(1);
    expect(unread[0].from_handle).toBe("alex");
    expect(unread[0].body).toContain("/v2/proxy");

    // Second unread check is empty
    const unreadAfter = await readInbox(db, theo.id, { unreadOnly: true });
    expect(unreadAfter).toHaveLength(0);

    // Complete & clear
    expect(await completeTask(db, { userId: alex.id, threadId: "thr-alex" })).toBe(true);
    expect(await clearUserActiveTasks(db, theo.id)).toBe(1);
  });
});

describe("HTTP endpoints: MCP, /api/sync, Slack /now & Events API", () => {
  it("executes full MCP workflow (checkin, get_team_activity, send_message, read_inbox, complete_task)", async () => {
    const db = createTestD1();
    const env: Env = { DB: db, ADMIN_SECRET: "admin_secret_test" };
    const { ctx } = makeExecCtx();

    // Provision two users via admin endpoint
    const provTheo = await app.fetch(
      new Request("http://localhost/api/admin/users", {
        method: "POST",
        headers: {
          Authorization: "Bearer admin_secret_test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ handle: "theo", display_name: "Theo", slack_user_id: "U100" }),
      }),
      env,
      ctx,
    );
    expect(provTheo.status).toBe(201);
    const theoData = (await provTheo.json()) as { token: string };

    const provSam = await app.fetch(
      new Request("http://localhost/api/admin/users", {
        method: "POST",
        headers: {
          Authorization: "Bearer admin_secret_test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ handle: "sam", display_name: "Sam", slack_user_id: "U200" }),
      }),
      env,
      ctx,
    );
    const samData = (await provSam.json()) as { token: string };

    // Unauthenticated /mcp returns 401
    const unauth = await app.fetch(
      new Request("http://localhost/mcp", { method: "POST", body: "{}" }),
      env,
      ctx,
    );
    expect(unauth.status).toBe(401);

    const callMcp = async (token: string, method: string, params: Record<string, unknown>, id = 1) => {
      const res = await app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            Host: "localhost",
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }),
        env,
        ctx,
      );
      const raw = await res.text();
      // Streamable HTTP may return JSON or SSE ("data: {...}")
      let jsonText = raw;
      if (raw.includes("data:")) {
        const dataLines = raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim());
        jsonText = dataLines[dataLines.length - 1] || raw;
      }
      return { status: res.status, payload: JSON.parse(jsonText) };
    };

    // List tools
    const listRes = await callMcp(theoData.token, "tools/list", {});
    expect(listRes.status).toBe(200);
    const toolNames = (listRes.payload.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "checkin",
        "get_team_activity",
        "complete_task",
        "send_message",
        "read_inbox",
      ]),
    );

    // Theo checks in
    const checkinTheo = await callMcp(theoData.token, "tools/call", {
      name: "checkin",
      arguments: {
        thread_id: "skills-gen",
        project: "Proxy",
        summary: "Running skills pipeline to generate all resources",
      },
    });
    expect(checkinTheo.status).toBe(200);
    expect(checkinTheo.payload.result.content[0].text).toContain("Checked in as Theo");

    // Sam checks in on the same project and sees overlap heads-up
    const checkinSam = await callMcp(samData.token, "tools/call", {
      name: "checkin",
      arguments: {
        thread_id: "proxy-tests",
        project: "Proxy",
        summary: "Writing end-to-end proxy tests",
      },
    });
    expect(checkinSam.payload.result.content[0].text).toContain("teammates also active");
    expect(checkinSam.payload.result.content[0].text).toContain("Theo");

    // Sam sends direct agent message to Theo
    const msgRes = await callMcp(samData.token, "tools/call", {
      name: "send_message",
      arguments: {
        to: "theo",
        topic: "Skills output",
        body: "Ping me when resource generation finishes so I can re-run snapshots.",
      },
    });
    expect(msgRes.payload.result.content[0].text).toContain("Message sent to Theo");

    // Theo's next checkin surfaces the unread message automatically
    const checkinTheo2 = await callMcp(theoData.token, "tools/call", {
      name: "checkin",
      arguments: {
        thread_id: "proxy-ui",
        project: "Proxy",
        summary: "Tweaking proxy interface sidebar",
      },
    });
    expect(checkinTheo2.payload.result.content[0].text).toContain("1 unread agent message");
    expect(checkinTheo2.payload.result.content[0].text).toContain("re-run snapshots");

    // Theo reads inbox & marks read
    const inboxRes = await callMcp(theoData.token, "tools/call", {
      name: "read_inbox",
      arguments: { unread_only: true, mark_read: true },
    });
    expect(inboxRes.payload.result.content[0].text).toContain("From Sam (@sam)");

    // Complete task
    const completeRes = await callMcp(theoData.token, "tools/call", {
      name: "complete_task",
      arguments: { thread_id: "skills-gen", summary: "All resources generated" },
    });
    expect(completeRes.payload.result.content[0].text).toContain("Marked thread");
  });

  it("handles Slack /now setup, /now set, /now query, and Slack url_verification", async () => {
    const db = createTestD1();
    const signingSecret = "slack_secret_xyz";
    const env: Env = {
      DB: db,
      SLACK_SIGNING_SECRET: signingSecret,
      SLACK_TEAM_ID: "T001",
      GITHUB_REPO_URL: "https://github.com/TheoGeneralGC/team-hub",
    };
    const { ctx } = makeExecCtx();

    const postSlackCommand = async (text: string, userId = "U_THEO", userName = "theo") => {
      const body = new URLSearchParams({
        team_id: "T001",
        user_id: userId,
        user_name: userName,
        command: "/now",
        text,
      }).toString();
      const { timestamp, signature } = await signSlackBody(signingSecret, body);
      return app.fetch(
        new Request("https://team-hub.example.workers.dev/slack/commands", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Slack-Request-Timestamp": timestamp,
            "X-Slack-Signature": signature,
          },
          body,
        }),
        env,
        ctx,
      );
    };

    // /now setup creates token & returns ephemeral copy-paste agent setup prompt
    const setupRes = await postSlackCommand("setup");
    expect(setupRes.status).toBe(200);
    const setupJson = (await setupRes.json()) as { response_type: string; text: string };
    expect(setupJson.response_type).toBe("ephemeral");
    expect(setupJson.text).toContain("Set up the Team Hub MCP server for me");
    expect(setupJson.text).toContain("th_live_");
    expect(setupJson.text).toContain("https://team-hub.example.workers.dev/mcp");
    expect(setupJson.text).toContain("AGENT_RULE.md");
    expect(setupJson.text).not.toContain("scheduled task");

    // /now set updates status
    const setRes = await postSlackCommand("set [Proxy] Running skills pipeline");
    expect(setRes.status).toBe(200);
    const setJson = (await setRes.json()) as { text: string };
    expect(setJson.text).toContain("Updated your status");

    // /now theo returns Theo's activity
    const queryRes = await postSlackCommand("theo", "U_OTHER", "maya");
    expect(queryRes.status).toBe(200);
    const queryJson = (await queryRes.json()) as { response_type: string; text: string };
    expect(queryJson.response_type).toBe("ephemeral");
    expect(queryJson.text).toContain("Running skills pipeline");

    // /slack/events url_verification
    const challengeBody = JSON.stringify({ type: "url_verification", challenge: "chal_123" });
    const { timestamp, signature } = await signSlackBody(signingSecret, challengeBody);
    const verifyRes = await app.fetch(
      new Request("https://team-hub.example.workers.dev/slack/events", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Slack-Request-Timestamp": timestamp,
          "X-Slack-Signature": signature,
        },
        body: challengeBody,
      }),
      env,
      ctx,
    );
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.json()).toEqual({ challenge: "chal_123" });
  });

  it("handles /api/sync, /api/activity, and @teamhub app_mention via Workers AI", async () => {
    const db = createTestD1();
    const signingSecret = "slack_secret_ai";
    const { user, rawToken } = await upsertUserWithNewToken(db, {
      slackUserId: "U_THEO",
      handle: "theo",
      displayName: "Theo",
    });

    const postedMessages: Array<{ url: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://slack.com/api/chat.postMessage")) {
        postedMessages.push({ url, body: JSON.parse(String(init?.body || "{}")) });
        return Response.json({ ok: true });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const env: Env = {
        DB: db,
        SLACK_SIGNING_SECRET: signingSecret,
        SLACK_BOT_TOKEN: "xoxb-test-token",
        AI: {
          async run() {
            return {
              response: "*Theo* is running the skills pipeline and updating the Proxy UI.",
            };
          },
        } as unknown as Ai,
      };
      const { ctx, pending } = makeExecCtx();

      // Bulk sync two active threads
      const syncRes = await app.fetch(
        new Request("https://team-hub.example.workers.dev/api/sync", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            source: "t3_sync",
            prune_missing: true,
            tasks: [
              {
                thread_id: "t3-1",
                project: "Proxy",
                summary: "Running skills pipeline to generate all resources",
              },
              {
                thread_id: "t3-2",
                project: "Proxy",
                summary: "Updating the proxy interface",
              },
            ],
          }),
        }),
        env,
        ctx,
      );
      expect(syncRes.status).toBe(200);
      expect(await syncRes.json()).toMatchObject({
        ok: true,
        synced_count: 2,
        user: { id: user.id, handle: "theo" },
      });

      // Read back via /api/activity
      const actRes = await app.fetch(
        new Request("https://team-hub.example.workers.dev/api/activity?person=theo", {
          headers: { Authorization: `Bearer ${rawToken}` },
        }),
        env,
        ctx,
      );
      expect(actRes.status).toBe(200);
      const actJson = (await actRes.json()) as { tasks: Array<{ thread_id: string }> };
      expect(actJson.tasks).toHaveLength(2);

      // Mention @teamhub in Slack
      const eventBody = JSON.stringify({
        type: "event_callback",
        team_id: "T001",
        event: {
          type: "app_mention",
          channel: "C123",
          user: "U_OTHER",
          text: "<@U_BOT> what is theo doing?",
          ts: "1750000000.000100",
        },
      });
      const { timestamp, signature } = await signSlackBody(signingSecret, eventBody);
      const evRes = await app.fetch(
        new Request("https://team-hub.example.workers.dev/slack/events", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Slack-Request-Timestamp": timestamp,
            "X-Slack-Signature": signature,
          },
          body: eventBody,
        }),
        env,
        ctx,
      );
      expect(evRes.status).toBe(200);
      await Promise.all(pending);

      expect(postedMessages).toHaveLength(1);
      expect(postedMessages[0].body.channel).toBe("C123");
      expect(postedMessages[0].body.thread_ts).toBe("1750000000.000100");
      expect(String(postedMessages[0].body.text)).toContain("skills pipeline");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
