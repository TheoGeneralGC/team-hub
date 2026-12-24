import { describe, expect, it } from "vitest";
import {
  completeTask,
  findUserByQuery,
  getOverlappingTasks,
  getTeamActivity,
  getUserBySlackId,
  getUserByToken,
  readInbox,
  sendMessage,
  syncUserTasks,
  upsertTask,
  upsertUserWithNewToken,
} from "../src/db.js";
import app from "../src/index.js";
import type { Env, TaskStatus } from "../src/types.js";
import { createTestD1, makeExecCtx, signSlackBody } from "./helpers.js";

const SECRET = "slack_secret";

async function slackCommand(env: Env, text: string, userId: string, userName: string) {
  const body = new URLSearchParams({ user_id: userId, user_name: userName, text }).toString();
  const { timestamp, signature } = await signSlackBody(SECRET, body);
  const res = await app.fetch(
    new Request("https://hub.example/slack/commands", {
      method: "POST",
      headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": signature },
      body,
    }),
    env,
    makeExecCtx().ctx,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { text: string }).text;
}

async function callTool(env: Env, token: string, name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("https://hub.example/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    env,
    makeExecCtx().ctx,
  );
  const raw = await res.text();
  const data = raw.split("\n").find((line) => line.startsWith("data:"));
  const { result } = JSON.parse(data ? data.slice(5) : raw) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return { isError: result.isError ?? false, text: result.content[0].text };
}

const addUser = (db: D1Database, handle: string, displayName: string, slackUserId?: string) =>
  upsertUserWithNewToken(db, { handle, displayName, slackUserId });

describe("accounts", () => {
  it("does not hand one Slack user's account to another with the same handle", async () => {
    const db = createTestD1();
    const env: Env = { DB: db, SLACK_SIGNING_SECRET: SECRET };
    const { user: first, rawToken } = await addUser(db, "jos", "José", "U1");
    const { user: sender } = await addUser(db, "alex", "Alex", "U9");
    await sendMessage(db, { fromUserId: sender.id, toUserId: first.id, body: "private" });

    // "josé" normalizes to the handle "jos"
    await slackCommand(env, "setup", "U2", "josé");

    expect((await getUserByToken(db, rawToken))?.id).toBe(first.id);
    const second = await getUserBySlackId(db, "U2");
    expect(second?.id).not.toBe(first.id);
    expect(second?.handle).toBe("jos-2");
    expect(await readInbox(db, second!.id)).toHaveLength(0);

    await slackCommand(env, "setup", "U2", "josé");
    expect((await getUserBySlackId(db, "U2"))?.handle).toBe("jos-2");
  });

  it("lets a user set up again after their old row was moved to another Slack user", async () => {
    const db = createTestD1();
    const env: Env = { DB: db, SLACK_SIGNING_SECRET: SECRET };
    await db
      .prepare("INSERT INTO users VALUES ('U1', 'U2', 'jos', 'Jos', 'hash', 0, 0)")
      .run();

    await slackCommand(env, "setup", "U1", "jos");

    expect((await getUserBySlackId(db, "U1"))?.handle).toBe("jos-2");
    expect((await getUserBySlackId(db, "U2"))?.id).toBe("U1");
  });

  it("/now set links an account made without Slack and keeps its token working", async () => {
    const db = createTestD1();
    const env: Env = { DB: db, SLACK_SIGNING_SECRET: SECRET };
    const { user, rawToken } = await addUser(db, "theo", "Theo");

    await slackCommand(env, "set [Proxy] Reviewing", "U1", "theo");

    expect((await getUserBySlackId(db, "U1"))?.id).toBe(user.id);
    expect((await getUserByToken(db, rawToken))?.id).toBe(user.id);
  });
});

describe("finding a teammate", () => {
  it("matches nobody for a wildcard or an empty mention", async () => {
    const db = createTestD1();
    await addUser(db, "theo", "Theo", "U1");

    for (const query of ["%", "_", "@", "t%o"]) {
      expect(await findUserByQuery(db, query), query).toBeNull();
    }
  });

  it("ignores case in accented names", async () => {
    const db = createTestD1();
    const { user } = await addUser(db, "ed", "Élodie Martin", "U1");

    expect((await findUserByQuery(db, "Élodie Martin"))?.id).toBe(user.id);
    expect((await findUserByQuery(db, "élodie"))?.id).toBe(user.id);
  });

  it("refuses to send a message when several teammates match", async () => {
    const db = createTestD1();
    const env: Env = { DB: db };
    const { rawToken } = await addUser(db, "theo", "Theo", "U1");
    const { user: samir } = await addUser(db, "samir", "Samir", "U2");
    const { user: samantha } = await addUser(db, "samantha", "Samantha", "U3");

    const ambiguous = await callTool(env, rawToken, "send_message", { to: "sam", body: "hi" });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain("@samir");
    expect(ambiguous.text).toContain("@samantha");
    expect(await readInbox(db, samir.id)).toHaveLength(0);
    expect(await readInbox(db, samantha.id)).toHaveLength(0);

    const unique = await callTool(env, rawToken, "send_message", { to: "saman", body: "hi" });
    expect(unique.isError).toBe(false);
    expect(await readInbox(db, samantha.id)).toHaveLength(1);
  });
});

describe("tasks and messages", () => {
  it("tells the sender when a long message was cut", async () => {
    const db = createTestD1();
    const env: Env = { DB: db };
    const { rawToken } = await addUser(db, "theo", "Theo", "U1");

    const long = await callTool(env, rawToken, "send_message", { to: "theo", body: "x".repeat(2001) });
    expect(long.text).toContain("cut to 2000 characters");
    const short = await callTool(env, rawToken, "send_message", { to: "theo", body: "x".repeat(2000) });
    expect(short.text).not.toContain("cut to");
  });

  it("completes a task whose thread_id is longer than the stored limit", async () => {
    const db = createTestD1();
    const { user } = await addUser(db, "theo", "Theo", "U1");
    const threadId = "feature/".padEnd(150, "x");
    await upsertTask(db, { userId: user.id, threadId, summary: "Working" });

    expect(await completeTask(db, { userId: user.id, threadId })).toBe(true);
  });

  it("treats _ and % in a project filter as plain characters", async () => {
    const db = createTestD1();
    const { user } = await addUser(db, "theo", "Theo", "U1");
    await upsertTask(db, { userId: user.id, threadId: "a", project: "team-hub", summary: "s" });
    await upsertTask(db, { userId: user.id, threadId: "b", project: "Team_Hub", summary: "s" });

    const tasks = await getTeamActivity(db, { project: "team_hub" });
    expect(tasks.map((t) => t.thread_id)).toEqual(["b"]);
  });

  it("finds overlap on a project name that starts with an accented capital", async () => {
    const db = createTestD1();
    const { user: theo } = await addUser(db, "theo", "Theo", "U1");
    const { user: alex } = await addUser(db, "alex", "Alex", "U2");
    await upsertTask(db, { userId: theo.id, threadId: "a", project: "Éclair", summary: "s" });

    const overlap = await getOverlappingTasks(db, { excludeUserId: alex.id, project: "Éclair" });
    expect(overlap).toHaveLength(1);
  });

  it("writes a sync completely or not at all", async () => {
    const db = createTestD1();
    const { user } = await addUser(db, "theo", "Theo", "U1");

    await expect(
      syncUserTasks(db, {
        userId: user.id,
        source: "t3_sync",
        tasks: [
          { thread_id: "good", summary: "s" },
          { thread_id: "bad", summary: "s", status: "nonsense" as TaskStatus },
        ],
      }),
    ).rejects.toThrow();

    expect(await getTeamActivity(db, { userId: user.id })).toHaveLength(0);
  });

  it("keeps a thread active when it checks in at any moment during a pruning sync", async () => {
    for (let step = 0; step < 6; step++) {
      const db = createTestD1();
      const { user } = await addUser(db, "theo", "Theo", "U1");
      const thread = { userId: user.id, threadId: "thr", summary: "s" };
      await upsertTask(db, { ...thread, source: "t3_sync" });

      let calls = 0;
      const interrupted = beforeEachQuery(db, async () => {
        if (calls++ === step) await upsertTask(db, { ...thread, source: "mcp" });
      });
      await syncUserTasks(interrupted, {
        userId: user.id,
        source: "t3_sync",
        pruneMissing: true,
        tasks: [{ thread_id: "other", summary: "s" }],
      });
      if (calls <= step) await upsertTask(db, { ...thread, source: "mcp" });

      const active = await getTeamActivity(db, { userId: user.id });
      expect(active.map((t) => t.thread_id).sort(), `step ${step}`).toEqual(["other", "thr"]);
    }
  });

  it("rejects oversized bodies before reading a token or signature", async () => {
    const env: Env = { DB: createTestD1(), SLACK_SIGNING_SECRET: SECRET };
    for (const path of ["/slack/events", "/slack/commands", "/api/sync", "/mcp"]) {
      const res = await app.fetch(
        new Request(`https://hub.example${path}`, { method: "POST", body: "x".repeat(2 ** 20 + 1) }),
        env,
        makeExecCtx().ctx,
      );
      expect(res.status, path).toBe(413);
    }
  });
});

/** Wraps a database so that `hook` finishes before every query it runs. */
function beforeEachQuery(db: D1Database, hook: () => Promise<void>): D1Database {
  const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, key: "bind" | "first" | "all" | "run") {
        const value = target[key] as unknown;
        if (key === "bind") return (...args: unknown[]) => wrapStatement(target.bind(...args));
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          await hook();
          return value.apply(target, args);
        };
      },
    });
  return {
    prepare: (sql: string) => wrapStatement(db.prepare(sql)),
    batch: async (statements: D1PreparedStatement[]) => {
      await hook();
      return db.batch(statements);
    },
  } as unknown as D1Database;
}
