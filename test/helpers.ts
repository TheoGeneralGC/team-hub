import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS_DIR = join(import.meta.dirname, "../migrations");

/** D1-compatible wrapper over Node's built-in SQLite, with every migration applied. */
export function createTestD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  for (const file of readdirSync(MIGRATIONS_DIR).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }

  const runNow = (sql: string, bound: unknown[]) => {
    const info = sqlite.prepare(sql).run(...(bound as never[]));
    return { results: [], success: true, meta: { changes: Number(info.changes) } };
  };

  const makeStatement = (sql: string, bound: unknown[] = []) => ({
    sql,
    bound,
    bind: (...params: unknown[]) => makeStatement(sql, params),
    first: async () => sqlite.prepare(sql).get(...(bound as never[])) ?? null,
    all: async () => ({
      results: sqlite.prepare(sql).all(...(bound as never[])),
      success: true,
      meta: {},
    }),
    run: async () => runNow(sql, bound),
  });

  return {
    prepare: (sql: string) => makeStatement(sql),
    batch: async (statements: Array<{ sql: string; bound: unknown[] }>) => {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((s) => runNow(s.sql, s.bound));
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;
}

export async function signSlackBody(
  secret: string,
  body: string,
  ts?: number,
): Promise<{ timestamp: string; signature: string }> {
  const timestamp = String(ts ?? Math.floor(Date.now() / 1000));
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${timestamp}:${body}`));
  const hex = Array.from(new Uint8Array(sigBuf), (b) => b.toString(16).padStart(2, "0")).join("");
  return { timestamp, signature: `v0=${hex}` };
}

export function makeExecCtx(): { ctx: ExecutionContext; pending: Promise<unknown>[] } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return { ctx, pending };
}
