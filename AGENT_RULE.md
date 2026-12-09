# Team Hub Agent Rule

Drop this snippet into your repository's `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/`, or your personal global agent instructions so every coding thread stays synced with your team automatically.

---

```markdown
## Team Hub Coordination (`team-hub` MCP)

If the `team-hub` MCP server is connected:
- **Start of a substantial task (or major pivot):** Call `checkin` with a stable `thread_id` (e.g. thread/session ID or branch slug), the `project` name, and a short 1–2 sentence team-friendly `summary` (plus `branch` / `pr_url` if relevant).
- **Review the response:** If `checkin` reports overlapping teammate activity on the same project or unread agent messages, briefly mention relevant heads-ups to the user (or call `read_inbox` to inspect messages).
- **End of a task:** Call `complete_task` with the same `thread_id` and a 1-sentence outcome.
- **Coordinate across teammates:** Use `get_team_activity` before modifying shared interfaces, or `send_message` to leave async context for a teammate's agent instead of interrupting humans.
- **Privacy rule:** Keep summaries high-level and team-friendly. Never send secrets, tokens, customer PII, or raw source code to `team-hub`. Skip `checkin` for personal/non-work projects.
```
