// Self-check for the audit cache, daily limits, spend stats and cost meter,
// against a throwaway SQLite file. Run: npx tsx src/lib/db.check.ts
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";

// Fresh throwaway database in the OS temp folder (SQLite keeps it locked while open).
process.env.CRO_DATA_DIR = path.join(tmpdir(), `cro-dbcheck-${Date.now()}`);
delete process.env.DATABASE_URL;

(async () => {
  const db = await import("./db");
  const { UsageMeter } = await import("./analyze/cost");

  // Cost: Sonnet 10k in / 5k out + 2 searches, Haiku 2k in / 1k out.
  const m = new UsageMeter();
  m.add("claude-sonnet-5", { input_tokens: 10000, output_tokens: 5000, server_tool_use: { web_search_requests: 2 } } as never);
  m.add("claude-haiku-4-5", { input_tokens: 2000, output_tokens: 1000 } as never);
  assert.equal(m.costUsd.toFixed(4), "0.1320");
  assert.equal(m.webSearches, 2);

  // Cache: a full AI report is served again; a checks-only run is not cached.
  const url = "https://example.com/";
  assert.equal(await db.findCachedReport(url), null);
  const id = await db.startAuditRun(url, "1.1.1.1");
  await db.finishAuditRun(id, { aiOk: true, costUsd: 0.132, inputTokens: 12000, outputTokens: 6000, webSearches: 2, report: '{"hello":"report"}' });
  assert.equal(JSON.parse((await db.findCachedReport(url))!).hello, "report");
  const id2 = await db.startAuditRun("https://other.com/", "1.1.1.1");
  await db.finishAuditRun(id2, { aiOk: false, costUsd: 0, inputTokens: 0, outputTokens: 0, webSearches: 0, report: null });
  assert.equal(await db.findCachedReport("https://other.com/"), null);

  // Limits: cache hits don't count; counts are per IP and site-wide.
  await db.logCachedHit(url, "1.1.1.1");
  assert.equal(await db.freshRunsByIpToday("1.1.1.1"), 2);
  assert.equal(await db.freshRunsByIpToday("9.9.9.9"), 0);
  assert.equal(await db.freshRunsToday(), 2);

  // Stats (reuses placeholders, which caught a binding bug once).
  const s = await db.auditStats();
  assert.deepEqual([s.today, s.fresh7, s.cached7, s.recent.length], [3, 2, 1, 3]);
  assert.equal(s.cost7.toFixed(3), "0.132");
  assert.equal(s.cost30.toFixed(3), "0.132");
  assert.equal(s.avgAiCost!.toFixed(3), "0.132");

  console.log("db.check: cost meter, cache, limits and stats all pass");
  process.exit(0);
})().catch((e) => {
  console.error("db.check FAILED:", e);
  process.exit(1);
});
