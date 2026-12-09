# Optional: T3 Code Background Auto-Sync

In addition to connecting the `team-hub` Remote MCP directly, T3 Code users can set up a lightweight recurring scheduled task (every 15–20 minutes, `freshSession: true`) as a safety net that automatically summarizes active T3 Code threads and syncs them to `POST /api/sync`.

## 1. Save your personal token locally (once)

Run `/now setup` in Slack to get your personal `th_live_...` token, then save it outside any git repository with strict permissions:

```bash
cat <<'EOF' > ~/.team-hub-env
TEAM_HUB_URL="https://YOUR_WORKER_URL"
TEAM_HUB_TOKEN="th_live_YOUR_TOKEN"
EOF
chmod 600 ~/.team-hub-env
```

## 2. Create a T3 Code scheduled task

Ask T3 Code to schedule the following prompt every **20 minutes** with **`freshSession: true`**:

```text
Sync my currently active T3 Code work to Team Hub:
1. Call `t3_thread_list` with `allProjects: true`, `settled: false`, `limit: 20`.
2. Filter to threads updated in the last 90 minutes (skip this scheduled sync thread itself and any personal/non-work projects).
3. For each active/recent thread (up to 6), read its latest messages with `t3_thread_read` if the title alone is unclear, and write a clean 1-sentence, team-friendly summary (never include secrets, API keys, PII, or raw code).
4. Load `~/.team-hub-env` in a shell command and POST the tasks array to `"$TEAM_HUB_URL/api/sync"` with header `Authorization: Bearer $TEAM_HUB_TOKEN`, `source: "t3_sync"`, and `prune_missing: true` (if no threads were updated in the last 90 minutes, skip the request).
5. Reply briefly with how many threads were synced (and surface any unread agent messages reported).
```
