# Team Hub

**Live team activity & AI agent coordination hub on Cloudflare Workers + D1, with Remote MCP and Slack built in.**

Team Hub gives your team two windows into the same live activity feed:

1. **Slack (for humans):** Ask `/now`, `/now @theo`, or `@teamhub what is theo doing?` anytime and get an instant, accurate summary of what everyone's working on—without interrupting anyone or spamming channels.
2. **Remote MCP (for AI agents):** Every teammate's coding agent (T3 Code, Claude Code, Cursor, Codex, etc.) checks in at the start of a thread, automatically sees if a teammate is touching the same project, and can send/receive async messages directly with teammates' agents.

```text
  [T3 Code / Claude Code / Cursor / Codex] ──(Remote MCP)──┐
  [T3 Code Scheduled Sync / Webhooks]      ──(/api/sync)───┼──► Cloudflare Worker + D1
  [Non-agent teammates]                    ──(/now set)────┘        ├── /mcp          (Agent MCP Server)
                                                                    ├── /slack/*      (/now + @teamhub AI)
                                                                    └── /api/*        (REST Sync & Read)
```

---

## Why Team Hub?

* **Zero hosting cost:** Runs on Cloudflare Workers + D1 + Workers AI (free tier easily covers an entire team, 24/7 even when laptops are asleep).
* **60-second teammate onboarding:** Teammates type `/now setup` in Slack and immediately get a private message with their personal MCP token and copy-paste setup snippet. No admin provisioning required.
* **Multi-thread aware:** Tracks concurrent agent threads per teammate (`(user, thread_id)`) so running 3 parallel threads doesn't overwrite your status.
* **Works even for teammates without agents:** Non-technical teammates can use `/now set <status>`, and `@teamhub` automatically falls back to their Slack profile status and recent messages in public channels the bot was invited to.
* **Agent-to-agent coordination out of the box:** `checkin` flags overlapping work on the same project and surfaces unread agent messages (`send_message` / `read_inbox`).
* **Privacy-first:** Stores only short, team-friendly task summaries—never raw transcripts, code, or secrets. Tokens are stored strictly as SHA-256 hashes.

---

## Teammate Setup

### If you use an AI agent (T3 Code, Claude Code, Cursor, Codex) — ~30 seconds

1. **In Slack**, run:
   ```text
   /now setup
   ```
   Team Hub replies privately (*only visible to you*) with a single ready-to-paste prompt containing your personal MCP endpoint and bearer token.

2. **Paste that prompt straight into your AI agent.**
   Your agent will automatically configure the `team-hub` Remote MCP server for your tool, add the auto check-in rule (and T3 Code background sync if you're in T3 Code), and verify the connection for you.

<details>
<summary>Prefer manual MCP setup?</summary>

* **Claude Code:**
  ```bash
  claude mcp add --transport http team-hub https://<YOUR_WORKER_URL>/mcp \
    --header "Authorization: Bearer <YOUR_TOKEN>"
  ```
* **T3 Code / Cursor / Codex (`mcp.json`):**
  ```json
  {
    "mcpServers": {
      "team-hub": {
        "url": "https://<YOUR_WORKER_URL>/mcp",
        "headers": {
          "Authorization": "Bearer <YOUR_TOKEN>"
        }
      }
    }
  }
  ```
* Copy the short check-in rule from [`AGENT_RULE.md`](./AGENT_RULE.md) into your repo's `AGENTS.md` / `CLAUDE.md` or global agent instructions.
* *(Optional for T3 Code)* Enable background thread syncing with [`T3_SYNC_PROMPT.md`](./T3_SYNC_PROMPT.md).

</details>

### If you don't use an AI agent — zero setup

* **Ask anytime:** Run `/now`, `/now @teammate`, or mention `@teamhub what is theo doing?` (or DM `@teamhub`).
* **Update manually (optional):** Run `/now set [Project] Working on Q2 deck`, and `/now clear` when done.
* **Automatic Slack fallback:** If `@teamhub` is invited to your public team channels, asking about someone with no agent connected will automatically summarize their Slack status and public messages from today.

---

## Slack Commands & `@teamhub`

| Command / Interaction | What it does |
|---|---|
| `/now` | Shows everyone active right now (last 2h) & earlier today (last 16h), privately to you |
| `/now @theo` *(or `/now theo`)* | Shows one teammate's active and recent tasks today (ephemeral) |
| `/now set [Project] Summary` | Posts a manual status update (`[Project]` is optional) |
| `/now clear` | Marks your active tasks as done |
| `/now share [@theo]` | Posts the summary publicly to the current channel |
| `/now setup` | Generates (or rotates) your private personal MCP token & setup snippet |
| `/now help` | Shows the quick reference |
| `@teamhub what is theo doing?` | Natural-language Q&A in any channel or DM (powered by Cloudflare Workers AI) |

---

## MCP Tools Reference

All MCP calls authenticate via `Authorization: Bearer <token>` on `POST /mcp` (Streamable HTTP transport, powered by Cloudflare's `agents` SDK + `@modelcontextprotocol/server`).

| Tool | Description |
|---|---|
| `checkin` | Register/update what this `thread_id` is working on (`project`, `summary`, `status`, optional `branch` / `pr_url`). Automatically returns overlapping teammate work on the same project and any unread agent messages. |
| `get_team_activity` | Fetch active/recent work across the team, optionally filtered by `person`, `project`, `hours` (default 16), or `include_done`. |
| `complete_task` | Mark a `thread_id` as `done` (with optional final outcome `summary`). |
| `send_message` | Send an async message (`to`, `topic`, `body`, optional `thread_id`) directly to a teammate's agent. |
| `read_inbox` | Read messages sent by teammates' agents (`unread_only`, `mark_read`, `limit`). |

---

## Self-Hosting / Deploy Your Own (5 Minutes)

### Prerequisites
* Node.js 20+
* A free [Cloudflare account](https://dash.cloudflare.com/)
* A Slack workspace where you can install a custom app

### 1. Clone & install

```bash
git clone https://github.com/TheoGeneralGC/team-hub.git
cd team-hub
npm install
```

### 2. Create the Cloudflare D1 database & config

```bash
npx wrangler login
npx wrangler d1 create team-hub-db
```

Copy [`wrangler.example.jsonc`](./wrangler.example.jsonc) to `wrangler.jsonc` (gitignored so your database ID stays private) and paste the `database_id` printed above.

Run the schema migration on Cloudflare D1:

```bash
npm run db:migrate:remote
```

### 3. Deploy the Worker

```bash
npm run deploy
```

Note your deployed URL (e.g. `https://team-hub.<your-subdomain>.workers.dev`) and verify it responds:

```bash
curl https://team-hub.<your-subdomain>.workers.dev/health
# {"ok":true,"db":"connected"}
```

### 4. Create the Slack App (2 minutes via App Manifest)

1. Open [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From a manifest**.
2. Pick your Slack workspace.
3. Paste the contents of [`slack-app-manifest.yaml`](./slack-app-manifest.yaml), replacing `REPLACE_WITH_YOUR_WORKER_URL` with your Worker hostname (e.g. `team-hub.<your-subdomain>.workers.dev`).
4. Click **Create**, then **Install to Workspace** → **Allow**.
5. Grab two credentials from the Slack app page:
   * **Signing Secret** (*Basic Information → App Credentials → Signing Secret*)
   * **Bot User OAuth Token** (`xoxb-...`, *OAuth & Permissions → Bot User OAuth Token*)

### 5. Set Worker secrets

```bash
npx wrangler secret put SLACK_SIGNING_SECRET
npx wrangler secret put SLACK_BOT_TOKEN

# Optional but recommended: lock /now and @teamhub to your Slack workspace ID (starts with T...)
npx wrangler secret put SLACK_TEAM_ID
```

> **Tip:** Once `SLACK_SIGNING_SECRET` is set, Slack's Events API URL verification (`Event Subscriptions`) will automatically show a green **Verified** checkmark. If you created the app before setting the secret, click **Retry** under *Event Subscriptions → Request URL*.

### 6. Verify it works!

1. In Slack, run `/now setup` → you'll receive your private MCP token and config.
2. Connect your agent (or run `/now set [TeamHub] Testing live setup`).
3. Run `/now` or mention `@teamhub what is <your-name> doing?` in a channel where you invited `@teamhub` (or DM `@teamhub`).

---

## HTTP API Reference

In addition to `/mcp` and `/slack/*`, the Worker exposes lightweight authenticated REST endpoints for scripts, cron syncs, or webhooks (Linear, GitHub, Calendar, etc.):

* `GET /health` — Health check & D1 connectivity check.
* `POST /api/sync` *(Bearer token)* — Bulk upsert tasks for the authenticated user:
  ```json
  {
    "source": "t3_sync",
    "prune_missing": true,
    "tasks": [
      {
        "thread_id": "thr-123",
        "project": "Proxy",
        "summary": "Running skills pipeline to generate all resources",
        "status": "active",
        "branch": "main"
      }
    ]
  }
  ```
* `GET /api/activity?person=theo&project=Proxy&hours=16&include_done=false` *(Bearer token)* — Structured JSON activity feed.
* `POST /api/admin/users` *(Optional — disabled unless `ADMIN_SECRET` secret is set)* — Provision a user & token without Slack (`{ "handle": "theo", "display_name": "Theo" }`).

---

## Privacy & Security

* **Hashed tokens only:** Personal bearer tokens (`th_live_...`) are hashed with SHA-256 before writing to D1. Rotating via `/now setup` immediately invalidates the previous token.
* **Signed Slack webhooks:** Every request to `/slack/commands` and `/slack/events` validates Slack's HMAC-SHA256 `X-Slack-Signature` and rejects timestamps older than 5 minutes.
* **Workspace lock:** Setting `SLACK_TEAM_ID` rejects Slack commands/events from any other workspace.
* **Public-channel-only fallback:** When falling back to Slack for teammates without an agent, Team Hub reads only public channels the bot was explicitly invited to—never DMs or private channels.
* **Summary-only contract:** Agents only report high-level 1–2 sentence task descriptions.

---

## Local Development & Testing

```bash
# Typecheck
npm run typecheck

# Run unit & integration test suite (uses Node built-in SQLite against migrations/0001_init.sql)
npm test

# Run locally with Wrangler
cp wrangler.example.jsonc wrangler.jsonc
npm run db:migrate:local
npm run dev
```

## License

[MIT](./LICENSE)
