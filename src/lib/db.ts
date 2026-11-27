import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

/**
 * Lead + settings storage with two interchangeable backends:
 *
 * - If DATABASE_URL is set, use Postgres (works with Neon, Supabase, Railway, or
 *   any Postgres) — the right choice for a deployed, shared, persistent store.
 * - Otherwise fall back to Node's built-in SQLite (node:sqlite) in a local file,
 *   so local dev needs zero setup.
 *
 * Same async API either way; callers don't care which is in use. created_at is
 * stored as an ISO string in both, so behaviour is identical.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const usePg = !!DATABASE_URL;

export const SETTING_GHL_WEBHOOK = "ghl_webhook_url";

export interface LeadInput {
  name: string;
  email: string;
  phone?: string | null;
  company?: string | null;
  message?: string | null;
  auditUrl?: string | null;
  auditScore?: number | null;
  source?: string | null;
  userAgent?: string | null;
}

export interface Lead extends LeadInput {
  id: number;
  forwarded: number;
  forwardError: string | null;
  createdAt: string;
}

// ---- backend singletons, initialised once ----

let sqlite: DatabaseSync | null = null;
let pgPool: Pool | null = null;
let ready: Promise<void> | null = null;

function sqliteDb(): DatabaseSync {
  if (sqlite) return sqlite;
  const dir = process.env.CRO_DATA_DIR ?? path.join(process.cwd(), "data");
  mkdirSync(dir, { recursive: true });
  const conn = new DatabaseSync(path.join(dir, "cro.db"));
  conn.exec("PRAGMA journal_mode = WAL;");
  conn.exec(`
    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT, company TEXT, message TEXT,
      audit_url TEXT, audit_score INTEGER, source TEXT, user_agent TEXT,
      forwarded INTEGER NOT NULL DEFAULT 0, forward_error TEXT, created_at TEXT NOT NULL
    );
  `);
  conn.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  conn.exec(auditsTable("INTEGER PRIMARY KEY AUTOINCREMENT", "REAL"));
  sqlite = conn;
  return conn;
}

async function pg(): Promise<Pool> {
  if (pgPool) return pgPool;
  const { Pool } = await import("pg");
  pgPool = new Pool({ connectionString: DATABASE_URL, max: 5 });
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS leads (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT, company TEXT, message TEXT,
      audit_url TEXT, audit_score INTEGER, source TEXT, user_agent TEXT,
      forwarded INTEGER NOT NULL DEFAULT 0, forward_error TEXT, created_at TEXT NOT NULL
    );
  `);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  await pgPool.query(auditsTable("BIGSERIAL PRIMARY KEY", "DOUBLE PRECISION"));
  return pgPool;
}

function ensure(): Promise<void> {
  if (!ready) ready = usePg ? pg().then(() => undefined) : Promise.resolve(sqliteDb() && undefined);
  return ready;
}

// ---- settings ----

export async function getSetting(key: string): Promise<string | null> {
  await ensure();
  if (usePg) {
    const { rows } = await (await pg()).query("SELECT value FROM settings WHERE key = $1", [key]);
    return rows[0]?.value ?? null;
  }
  const row = sqliteDb().prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await ensure();
  const sql =
    "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value";
  if (usePg) {
    await (await pg()).query(sql, [key, value]);
    return;
  }
  sqliteDb().prepare(sql.replace("$1", "?").replace("$2", "?")).run(key, value);
}

// ---- leads ----

export async function insertLead(input: LeadInput): Promise<number> {
  await ensure();
  const vals = [
    input.name,
    input.email,
    input.phone ?? null,
    input.company ?? null,
    input.message ?? null,
    input.auditUrl ?? null,
    input.auditScore ?? null,
    input.source ?? null,
    input.userAgent ?? null,
    new Date().toISOString(),
  ];
  if (usePg) {
    const { rows } = await (await pg()).query(
      `INSERT INTO leads (name,email,phone,company,message,audit_url,audit_score,source,user_agent,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      vals
    );
    return Number(rows[0].id);
  }
  const info = sqliteDb()
    .prepare(
      `INSERT INTO leads (name,email,phone,company,message,audit_url,audit_score,source,user_agent,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    )
    .run(...vals);
  return Number(info.lastInsertRowid);
}

export async function markLeadForwarded(id: number, ok: boolean, error?: string): Promise<void> {
  await ensure();
  const args = [ok ? 1 : 0, ok ? null : (error ?? "unknown error"), id];
  if (usePg) {
    await (await pg()).query("UPDATE leads SET forwarded = $1, forward_error = $2 WHERE id = $3", args);
    return;
  }
  sqliteDb().prepare("UPDATE leads SET forwarded = ?, forward_error = ? WHERE id = ?").run(...args);
}

interface LeadRow {
  id: number | string;
  name: string;
  email: string;
  phone: string | null;
  company: string | null;
  message: string | null;
  audit_url: string | null;
  audit_score: number | null;
  source: string | null;
  forwarded: number;
  forward_error: string | null;
  created_at: string;
}

function rowToLead(r: LeadRow): Lead {
  return {
    id: Number(r.id),
    name: r.name,
    email: r.email,
    phone: r.phone,
    company: r.company,
    message: r.message,
    auditUrl: r.audit_url,
    auditScore: r.audit_score,
    source: r.source,
    forwarded: Number(r.forwarded),
    forwardError: r.forward_error,
    createdAt: r.created_at,
  };
}

const SELECT_LEADS =
  "SELECT id,name,email,phone,company,message,audit_url,audit_score,source,forwarded,forward_error,created_at FROM leads ORDER BY id DESC LIMIT";

export async function listLeads(limit = 200): Promise<Lead[]> {
  await ensure();
  if (usePg) {
    const { rows } = await (await pg()).query(`${SELECT_LEADS} $1`, [limit]);
    return (rows as LeadRow[]).map(rowToLead);
  }
  const rows = sqliteDb().prepare(`${SELECT_LEADS} ?`).all(limit) as unknown as LeadRow[];
  return rows.map(rowToLead);
}

export async function leadStats(): Promise<{ total: number; last7: number; forwarded: number }> {
  await ensure();
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  if (usePg) {
    const pool = await pg();
    const total = Number((await pool.query("SELECT COUNT(*) c FROM leads")).rows[0].c);
    const last7 = Number(
      (await pool.query("SELECT COUNT(*) c FROM leads WHERE created_at >= $1", [since])).rows[0].c
    );
    const forwarded = Number(
      (await pool.query("SELECT COUNT(*) c FROM leads WHERE forwarded = 1")).rows[0].c
    );
    return { total, last7, forwarded };
  }
  const db = sqliteDb();
  const total = Number((db.prepare("SELECT COUNT(*) c FROM leads").get() as { c: number }).c);
  const last7 = Number(
    (db.prepare("SELECT COUNT(*) c FROM leads WHERE created_at >= ?").get(since) as { c: number }).c
  );
  const forwarded = Number(
    (db.prepare("SELECT COUNT(*) c FROM leads WHERE forwarded = 1").get() as { c: number }).c
  );
  return { total, last7, forwarded };
}

// ---- audits: 7-day result cache, per-visitor rate limit, and cost log ----
// One row per audit request. Fresh runs store their tokens and estimated cost;
// successful AI reports also keep the report JSON for 7 days so a repeat audit
// of the same page costs nothing. Cache hits are logged as cached = 1.

function auditsTable(idType: string, realType: string) {
  return `
    CREATE TABLE IF NOT EXISTS audits (
      id ${idType},
      url TEXT NOT NULL,
      ip TEXT,
      cached INTEGER NOT NULL DEFAULT 0,
      ai_ok INTEGER NOT NULL DEFAULT 0,
      cost_usd ${realType} NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      web_searches INTEGER NOT NULL DEFAULT 0,
      report TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audits_url_time ON audits (url, created_at);
    CREATE INDEX IF NOT EXISTS audits_ip_time ON audits (ip, created_at);`;
}

// Small helpers so each query is written once with $n placeholders. SQLite gets
// them as numbered ?n, which (like Postgres) binds the same value on reuse.
async function exec(sql: string, args: unknown[] = []): Promise<void> {
  await ensure();
  if (usePg) await (await pg()).query(sql, args);
  else sqliteDb().prepare(sql.replace(/\$(\d+)/g, "?$1")).run(...(args as never[]));
}
async function rows<T>(sql: string, args: unknown[] = []): Promise<T[]> {
  await ensure();
  if (usePg) return (await (await pg()).query(sql, args)).rows as T[];
  return sqliteDb().prepare(sql.replace(/\$(\d+)/g, "?$1")).all(...(args as never[])) as unknown as T[];
}
async function insertId(sql: string, args: unknown[]): Promise<number> {
  await ensure();
  if (usePg) return Number((await (await pg()).query(`${sql} RETURNING id`, args)).rows[0].id);
  return Number(sqliteDb().prepare(sql.replace(/\$(\d+)/g, "?$1")).run(...(args as never[])).lastInsertRowid);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();

export function startAuditRun(url: string, ip: string): Promise<number> {
  return insertId("INSERT INTO audits (url, ip, cached, created_at) VALUES ($1, $2, 0, $3)", [
    url,
    ip,
    new Date().toISOString(),
  ]);
}

export async function finishAuditRun(
  id: number,
  r: { aiOk: boolean; costUsd: number; inputTokens: number; outputTokens: number; webSearches: number; report: string | null }
): Promise<void> {
  await exec(
    `UPDATE audits SET ai_ok = $1, cost_usd = $2, input_tokens = $3, output_tokens = $4, web_searches = $5, report = $6
     WHERE id = $7`,
    [r.aiOk ? 1 : 0, r.costUsd, r.inputTokens, r.outputTokens, r.webSearches, r.report, id]
  );
  // Reports are large (screenshots); keep them only as long as they can be served.
  await exec("UPDATE audits SET report = NULL WHERE report IS NOT NULL AND created_at < $1", [isoAgo(7 * DAY_MS)]);
}

export function logCachedHit(url: string, ip: string): Promise<void> {
  return exec("INSERT INTO audits (url, ip, cached, created_at) VALUES ($1, $2, 1, $3)", [
    url,
    ip,
    new Date().toISOString(),
  ]);
}

/** The newest stored report for this exact page, if it is under 7 days old. */
export async function findCachedReport(url: string): Promise<string | null> {
  const r = await rows<{ report: string }>(
    `SELECT report FROM audits WHERE url = $1 AND report IS NOT NULL AND created_at >= $2
     ORDER BY id DESC LIMIT 1`,
    [url, isoAgo(7 * DAY_MS)]
  );
  return r[0]?.report ?? null;
}

/** Fresh (non-cached) audits this visitor started in the last 24 hours. */
export async function freshRunsByIpToday(ip: string): Promise<number> {
  const r = await rows<{ c: number | string }>(
    "SELECT COUNT(*) AS c FROM audits WHERE ip = $1 AND cached = 0 AND created_at >= $2",
    [ip, isoAgo(DAY_MS)]
  );
  return Number(r[0]?.c ?? 0);
}

/** Fresh audits across the whole site in the last 24 hours. */
export async function freshRunsToday(): Promise<number> {
  const r = await rows<{ c: number | string }>(
    "SELECT COUNT(*) AS c FROM audits WHERE cached = 0 AND created_at >= $1",
    [isoAgo(DAY_MS)]
  );
  return Number(r[0]?.c ?? 0);
}

export interface AuditRunRow {
  id: number;
  url: string;
  cached: number;
  aiOk: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  webSearches: number;
  createdAt: string;
}

export async function auditStats() {
  const since7 = isoAgo(7 * DAY_MS);
  const since30 = isoAgo(30 * DAY_MS);
  const [agg] = await rows<Record<string, number | string | null>>(
    `SELECT
       SUM(CASE WHEN created_at >= $1 THEN 1 ELSE 0 END) AS today,
       SUM(CASE WHEN created_at >= $2 AND cached = 0 THEN 1 ELSE 0 END) AS fresh7,
       SUM(CASE WHEN created_at >= $2 AND cached = 1 THEN 1 ELSE 0 END) AS cached7,
       SUM(CASE WHEN created_at >= $2 THEN cost_usd ELSE 0 END) AS cost7,
       SUM(CASE WHEN created_at >= $3 THEN cost_usd ELSE 0 END) AS cost30,
       SUM(CASE WHEN created_at >= $3 AND cached = 0 AND ai_ok = 1 THEN 1 ELSE 0 END) AS aiRuns30,
       SUM(CASE WHEN created_at >= $3 AND cached = 0 AND ai_ok = 1 THEN cost_usd ELSE 0 END) AS aiCost30
     FROM audits`,
    [isoAgo(DAY_MS), since7, since30]
  );
  const n = (k: string) => Number(agg?.[k] ?? agg?.[k.toLowerCase()] ?? 0);
  const recent = await rows<Record<string, number | string>>(
    `SELECT id, url, cached, ai_ok, cost_usd, input_tokens, output_tokens, web_searches, created_at
     FROM audits ORDER BY id DESC LIMIT 25`
  );
  return {
    today: n("today"),
    fresh7: n("fresh7"),
    cached7: n("cached7"),
    cost7: n("cost7"),
    cost30: n("cost30"),
    avgAiCost: n("aiRuns30") > 0 ? n("aiCost30") / n("aiRuns30") : null,
    recent: recent.map(
      (r): AuditRunRow => ({
        id: Number(r.id),
        url: String(r.url),
        cached: Number(r.cached),
        aiOk: Number(r.ai_ok),
        costUsd: Number(r.cost_usd),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        webSearches: Number(r.web_searches),
        createdAt: String(r.created_at),
      })
    ),
  };
}
