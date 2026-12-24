import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
  MAX_BODY_LEN,
  completeTask,
  findUserByQuery,
  findUsersByQuery,
  getOverlappingTasks,
  getTeamActivity,
  listUsers,
  readInbox,
  sendMessage,
  upsertTask,
} from "./db.js";
import { formatMessagesForMcp, formatTeamActivityForMcp } from "./format.js";
import type { Env, UserRow } from "./types.js";

export function createTeamHubMcpServer(env: Env, user: UserRow): McpServer {
  const server = new McpServer({
    name: "team-hub",
    version: "0.1.0",
  });

  server.registerTool(
    "checkin",
    {
      title: "Check In Task",
      description:
        "Register or update what this agent thread is currently working on. Call at the start of a substantial task or when switching focus. Automatically returns overlapping teammate work on the same project and any unread agent messages in your inbox.",
      inputSchema: z.object({
        thread_id: z
          .string()
          .min(1)
          .default("default")
          .describe(
            "Stable identifier for this thread/session (e.g. thread ID, branch name, or short slug) so concurrent threads do not overwrite each other.",
          ),
        project: z
          .string()
          .default("")
          .describe("Project or repository name (e.g. 'Proxy', 'team-hub')."),
        summary: z
          .string()
          .min(1)
          .describe(
            "Short 1-2 sentence team-friendly summary of what you are doing. Never include secrets, credentials, or raw code.",
          ),
        status: z
          .enum(["active", "blocked", "done"])
          .default("active")
          .describe("Current state of this task."),
        branch: z.string().optional().describe("Optional git branch name."),
        pr_url: z.string().optional().describe("Optional pull request URL."),
      }),
    },
    async ({ thread_id, project, summary, status, branch, pr_url }) => {
      const saved = await upsertTask(env.DB, {
        userId: user.id,
        threadId: thread_id,
        project,
        summary,
        status,
        branch: branch ?? null,
        prUrl: pr_url ?? null,
        source: "mcp",
      });

      const [overlapping, unread] = await Promise.all([
        getOverlappingTasks(env.DB, { excludeUserId: user.id, project: saved.project }),
        readInbox(env.DB, user.id, { unreadOnly: true, limit: 10, markRead: false }),
      ]);

      const parts: string[] = [
        `Checked in as ${user.display_name} (@${user.handle}) — [${saved.project || "general"}] ${saved.summary} (status=${saved.status}, thread=${saved.thread_id}).`,
      ];

      if (overlapping.length > 0) {
        parts.push(
          `\nHeads up — teammates also active on "${saved.project}":\n${formatTeamActivityForMcp(overlapping)}`,
        );
      }

      if (unread.length > 0) {
        parts.push(
          `\nYou have ${unread.length} unread agent message(s) (call read_inbox to mark read):\n${formatMessagesForMcp(unread)}`,
        );
      }

      return {
        content: [{ type: "text", text: parts.join("\n") }],
      };
    },
  );

  server.registerTool(
    "get_team_activity",
    {
      title: "Get Team Activity",
      description:
        "See what teammates are currently working on across all connected agents and Slack updates. Optionally filter by a specific person or project.",
      inputSchema: z.object({
        person: z
          .string()
          .optional()
          .describe("Optional teammate handle or name (e.g. 'theo'). Omit for the whole team."),
        project: z
          .string()
          .optional()
          .describe("Optional project or repository name filter."),
        hours: z
          .number()
          .min(1)
          .max(168)
          .default(16)
          .describe("Lookback window in hours (default 16)."),
        include_done: z
          .boolean()
          .default(false)
          .describe("Whether to include tasks already marked done within the lookback window."),
      }),
    },
    async ({ person, project, hours, include_done }) => {
      let userId: string | undefined;
      if (person) {
        const match = await findUserByQuery(env.DB, person);
        if (!match) {
          const all = await listUsers(env.DB);
          const known = all.map((u) => `@${u.handle}`).join(", ") || "none yet";
          return {
            content: [
              {
                type: "text",
                text: `No registered teammate matched "${person}". Known teammates: ${known}.`,
              },
            ],
          };
        }
        userId = match.id;
      }

      const tasks = await getTeamActivity(env.DB, {
        userId,
        project,
        windowHours: hours,
        includeDone: include_done,
      });

      return {
        content: [{ type: "text", text: formatTeamActivityForMcp(tasks) }],
      };
    },
  );

  server.registerTool(
    "complete_task",
    {
      title: "Complete Task",
      description: "Mark an active thread/task as done when you finish working on it.",
      inputSchema: z.object({
        thread_id: z
          .string()
          .min(1)
          .default("default")
          .describe("The thread_id previously passed to checkin."),
        summary: z
          .string()
          .optional()
          .describe("Optional final outcome summary."),
      }),
    },
    async ({ thread_id, summary }) => {
      const updated = await completeTask(env.DB, {
        userId: user.id,
        threadId: thread_id,
        summary,
      });

      return {
        content: [
          {
            type: "text",
            text: updated
              ? `Marked thread "${thread_id}" as done.`
              : `No existing task found for thread "${thread_id}".`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "send_message",
    {
      title: "Send Agent Message",
      description:
        "Send a direct async message to a teammate's agent (e.g. coordinate on shared code, ask a question, or hand off context without interrupting humans).",
      inputSchema: z.object({
        to: z
          .string()
          .min(1)
          .describe("Recipient teammate handle or display name (e.g. 'theo')."),
        topic: z
          .string()
          .default("")
          .describe("Short topic or project tag (e.g. 'Proxy API schema')."),
        body: z.string().min(1).describe("Message content for the teammate's agent."),
        thread_id: z
          .string()
          .optional()
          .describe("Optional sender thread_id for context."),
      }),
    },
    async ({ to, topic, body, thread_id }) => {
      const matches = await findUsersByQuery(env.DB, to);
      if (matches.length > 1) {
        const names = matches.map((u) => `@${u.handle} (${u.display_name})`).join(", ");
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${to}" matches several teammates: ${names}. Nothing was sent. Call send_message again with one of these handles or full names.`,
            },
          ],
        };
      }
      const recipient = matches[0];
      if (!recipient) {
        const all = await listUsers(env.DB);
        const known = all.map((u) => `@${u.handle}`).join(", ") || "none yet";
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Could not find teammate "${to}". Known teammates: ${known}.`,
            },
          ],
        };
      }

      const msg = await sendMessage(env.DB, {
        fromUserId: user.id,
        toUserId: recipient.id,
        topic,
        body,
        threadId: thread_id ?? null,
      });
      const cutNotice =
        body.trim().length > MAX_BODY_LEN
          ? ` The body was cut to ${MAX_BODY_LEN} characters; send the rest in another message.`
          : "";

      return {
        content: [
          {
            type: "text",
            text: `Message sent to ${recipient.display_name} (@${recipient.handle}) [id=${msg.id}]. It will surface on their next checkin or read_inbox call.${cutNotice}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "read_inbox",
    {
      title: "Read Agent Inbox",
      description: "Read messages sent to your agents by teammates' agents.",
      inputSchema: z.object({
        unread_only: z
          .boolean()
          .default(true)
          .describe("Only return unread messages (default true)."),
        mark_read: z
          .boolean()
          .default(true)
          .describe("Mark returned unread messages as read (default true)."),
        limit: z
          .number()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of messages to return."),
      }),
    },
    async ({ unread_only, mark_read, limit }) => {
      const messages = await readInbox(env.DB, user.id, {
        unreadOnly: unread_only,
        markRead: mark_read,
        limit,
      });

      return {
        content: [{ type: "text", text: formatMessagesForMcp(messages) }],
      };
    },
  );

  return server;
}

export async function handleAuthenticatedMcpRequest(
  request: Request,
  env: Env,
  user: UserRow,
): Promise<Response> {
  const handler = createMcpHandler(() => createTeamHubMcpServer(env, user), {
    route: "/mcp",
    allowedOriginHostnames: "*",
  });
  return handler.fetch(request);
}
