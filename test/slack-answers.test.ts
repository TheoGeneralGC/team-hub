import { afterEach, describe, expect, it, vi } from "vitest";
import { getTeamActivity, upsertTask, upsertUserWithNewToken } from "../src/db.js";
import app from "../src/index.js";
import type { Env } from "../src/types.js";
import { createTestD1, makeExecCtx, signSlackBody } from "./helpers.js";

const SECRET = "slack_secret";

afterEach(() => vi.unstubAllGlobals());

async function postSlack(env: Env, path: string, body: string, headers: Record<string, string> = {}) {
  const { timestamp, signature } = await signSlackBody(SECRET, body);
  const { ctx, pending } = makeExecCtx();
  const res = await app.fetch(
    new Request(`https://hub.example${path}`, {
      method: "POST",
      headers: {
        ...headers,
        "X-Slack-Request-Timestamp": timestamp,
        "X-Slack-Signature": signature,
      },
      body,
    }),
    env,
    ctx,
  );
  expect(res.status).toBe(200);
  await Promise.all(pending);
  return res;
}

/** Answers Slack API calls from `replies` and returns the texts the bot posted. */
function fakeSlackApi(replies: Record<string, unknown> = {}): string[] {
  const posted: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = url.pathname.replace("/api/", "");
    if (method === "chat.postMessage") {
      posted.push((JSON.parse(String(init?.body)) as { text: string }).text);
      return Response.json({ ok: true });
    }
    const reply = replies[method];
    return Response.json(typeof reply === "function" ? reply(url.searchParams) : (reply ?? { ok: false }));
  });
  return posted;
}

function mention(env: Env, text: string, headers?: Record<string, string>) {
  return postSlack(
    env,
    "/slack/events",
    JSON.stringify({
      type: "event_callback",
      authorizations: [{ team_id: "T1", user_id: "UBOT", is_bot: true }],
      event: { type: "app_mention", channel: "C1", user: "U9", text, ts: "1.0" },
    }),
    headers,
  );
}

async function command(env: Env, text: string): Promise<string> {
  const body = new URLSearchParams({ user_id: "U1", user_name: "theo", text }).toString();
  return ((await (await postSlack(env, "/slack/commands", body)).json()) as { text: string }).text;
}

async function setup() {
  const db = createTestD1();
  const env: Env = { DB: db, SLACK_SIGNING_SECRET: SECRET, SLACK_BOT_TOKEN: "xoxb-test" };
  const { user: theo } = await upsertUserWithNewToken(db, {
    slackUserId: "U1",
    handle: "theo",
    displayName: "Theo",
  });
  const { user: alex } = await upsertUserWithNewToken(db, {
    slackUserId: "U2",
    handle: "alex",
    displayName: "Alex",
  });
  return { db, env, theo, alex };
}

describe("@teamhub questions", () => {
  it("answers about an unconnected teammate from Slack, not with everyone else's work", async () => {
    const { db, env, theo } = await setup();
    await upsertTask(db, { userId: theo.id, threadId: "t", summary: "Theo's own work" });
    const posted = fakeSlackApi({
      "users.list": {
        ok: true,
        members: [{ id: "U3", name: "sarah", profile: { status_text: "Writing the Q2 deck" } }],
      },
    });

    await mention(env, "<@UBOT> what is sarah doing?");

    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("Writing the Q2 deck");
    expect(posted[0]).not.toContain("Theo's own work");
  });

  it("does not mistake an ordinary word for the start of somebody's name", async () => {
    const { db, env, theo } = await setup();
    await upsertTask(db, { userId: theo.id, threadId: "t", summary: "Fixing the proxy" });
    const posted = fakeSlackApi({
      "users.list": { ok: true, members: [{ id: "U3", name: "inewton", real_name: "Newton Lee" }] },
    });

    await mention(env, "<@UBOT> what is new?");
    expect(posted[0]).toContain("Fixing the proxy");
    await mention(env, "<@UBOT> what is newton doing?");
    expect(posted[1]).toContain("No active updates from *Newton Lee*");
  });

  it("finds a teammate's work behind 100 newer tasks from others", async () => {
    const { db, env, theo, alex } = await setup();
    const now = Date.now();
    await upsertTask(db, {
      userId: theo.id,
      threadId: "t",
      summary: "Fixing the proxy",
      nowMs: now - 60_000,
    });
    for (let i = 0; i < 100; i++) {
      await upsertTask(db, { userId: alex.id, threadId: `a${i}`, summary: "s", nowMs: now });
    }
    const posted = fakeSlackApi();

    await mention(env, "<@UBOT> what is theo doing?");

    expect(posted[0]).toContain("Fixing the proxy");
  });

  it("recognizes the person when the bot is not mentioned first", async () => {
    const { db, env, theo, alex } = await setup();
    await upsertTask(db, { userId: theo.id, threadId: "t", summary: "Fixing the proxy" });
    await upsertTask(db, { userId: alex.id, threadId: "a", summary: "Rate limits" });
    const posted = fakeSlackApi();

    await mention(env, "hey <@UBOT> what is <@U1> doing?");

    expect(posted[0]).toContain("Fixing the proxy");
    expect(posted[0]).not.toContain("Rate limits");
  });

  it("answers a retry after a failed delivery, but not after a timeout", async () => {
    const { env } = await setup();
    const posted = fakeSlackApi();
    const retry = (reason: string) =>
      mention(env, "<@UBOT> what is theo doing?", {
        "X-Slack-Retry-Num": "1",
        "X-Slack-Retry-Reason": reason,
      });

    await retry("http_timeout");
    expect(posted).toHaveLength(0);
    await retry("http_error");
    expect(posted).toHaveLength(1);
  });
});

describe("Slack markup", () => {
  it("shows <, > and & in a task instead of letting Slack interpret them", async () => {
    const { db, env, theo } = await setup();
    await upsertTask(db, {
      userId: theo.id,
      threadId: "t",
      project: "R&D",
      summary: "Return Result<T> <!channel>",
      prUrl: "!here",
    });

    const text = await command(env, "share theo");

    expect(text).toContain("*[R&amp;D]* Return Result&lt;T&gt; &lt;!channel&gt;");
    expect(text).not.toContain("<!");
  });

  it("stores /now set as plain text and shows it back unchanged", async () => {
    const { db, env } = await setup();

    await command(env, "set [R&amp;D] Pairing with <@U2|alex> in <#C1|general> on a &lt; b");

    const [task] = await getTeamActivity(db);
    expect(task.project).toBe("R&D");
    expect(task.summary).toBe("Pairing with @alex in #general on a < b");
    expect(await command(env, "theo")).toContain("Pairing with @alex in #general on a &lt; b");
  });

  it("never repeats a channel-wide ping from a quoted message or the model", async () => {
    const { env } = await setup();
    const slackReplies = {
      "users.info": { ok: true, user: { id: "U1", name: "theo" } },
      "users.conversations": { ok: true, channels: [{ id: "C2", name: "eng" }] },
      "conversations.history": {
        ok: true,
        messages: [{ user: "U1", text: "<!channel> deploy at 5", ts: String(Date.now() / 1000) }],
      },
    };

    const quoted = fakeSlackApi(slackReplies);
    await mention(env, "<@UBOT> what is theo doing?");
    expect(quoted[0]).toContain("deploy at 5");
    expect(quoted[0]).not.toContain("<!");

    const generated = fakeSlackApi(slackReplies);
    const AI = { run: async () => ({ response: "<!here|here> *Theo* deploys at 5" }) };
    await mention({ ...env, AI: AI as unknown as Ai }, "<@UBOT> what is theo doing?");
    expect(generated[0]).toContain("*Theo* deploys at 5");
    expect(generated[0]).not.toContain("<!");
  });
});
