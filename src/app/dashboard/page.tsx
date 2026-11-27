"use client";

import { Fragment, useEffect, useState } from "react";

interface Lead {
  id: number;
  name: string;
  email: string;
  phone: string | null;
  company: string | null;
  message: string | null;
  auditUrl: string | null;
  auditScore: number | null;
  source: string | null;
  forwarded: number;
  forwardError: string | null;
  createdAt: string;
}

interface AuditStats {
  today: number;
  fresh7: number;
  cached7: number;
  cost7: number;
  cost30: number;
  avgAiCost: number | null;
  recent: Array<{
    id: number;
    url: string;
    cached: number;
    aiOk: number;
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    webSearches: number;
    createdAt: string;
  }>;
}

interface Stats {
  total: number;
  last7: number;
  forwarded: number;
}

export default function Dashboard() {
  const [phase, setPhase] = useState<"loading" | "unconfigured" | "login" | "ready">("loading");

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch("/api/admin/auth");
        const d = (await res.json()) as { configured: boolean; authed: boolean };
        if (!active) return;
        if (!d.configured) setPhase("unconfigured");
        else if (d.authed) setPhase("ready");
        else setPhase("login");
      } catch {
        if (active) setPhase("login");
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  if (phase === "loading") {
    return <Centered>Loading…</Centered>;
  }
  if (phase === "unconfigured") {
    return (
      <Centered>
        <div className="panel max-w-md p-8 text-center">
          <h1 className="text-lg font-semibold text-ink-100">Dashboard not configured</h1>
          <p className="mt-3 text-sm leading-relaxed text-ink-400">
            Set an <code className="rounded bg-ink-800 px-1.5 py-0.5 text-ink-200">ADMIN_PASSWORD</code>{" "}
            environment variable on the server and restart, then reload this page to log in.
          </p>
        </div>
      </Centered>
    );
  }
  if (phase === "login") {
    return <Login onSuccess={() => setPhase("ready")} />;
  }
  return <DashboardBody onLogout={() => setPhase("login")} />;
}

function Login({ onSuccess }: { onSuccess: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const d = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(d?.error ?? "Login failed.");
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Centered>
      <form onSubmit={submit} className="panel w-full max-w-sm p-8">
        <h1 className="text-lg font-semibold text-ink-100">Admin dashboard</h1>
        <p className="mt-1 text-sm text-ink-300">Enter the admin password to continue.</p>
        <label htmlFor="admin-password" className="mt-5 mb-1.5 block text-sm text-ink-300">
          Password
        </label>
        <input
          id="admin-password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
          autoComplete="current-password"
          className="cta-input"
        />
        {error && (
          <p role="alert" className="mt-3 text-sm text-critical">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy || !password}
          className="btn-primary mt-4 min-h-12 w-full px-5 text-sm"
        >
          {busy ? "Checking…" : "Log in"}
        </button>
      </form>
    </Centered>
  );
}

function DashboardBody({ onLogout }: { onLogout: () => void }) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [audits, setAudits] = useState<AuditStats | null>(null);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  // Bumped to trigger a reload; the fetch lives in the effect so it stays out of
  // synchronous effect execution (React's set-state-in-effect rule).
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch("/api/admin/leads");
        if (res.status === 401) {
          if (active) onLogout();
          return;
        }
        if (!res.ok) {
          // Usually the database: a missing or wrong DATABASE_URL lands here,
          // and must not be shown as "no leads yet".
          if (active)
            setLoadError(
              `Leads could not be loaded (HTTP ${res.status}). Check the database connection (DATABASE_URL) in your host's settings, then refresh.`
            );
          return;
        }
        const d = (await res.json()) as { stats: Stats; leads: Lead[]; audits: AuditStats };
        if (!active) return;
        setLoadError(null);
        setStats(d.stats);
        setAudits(d.audits);
        setLeads(d.leads);
      } catch {
        if (active) setLoadError("Leads could not be loaded: the server did not respond. Check your connection, then refresh.");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [reloadTick, onLogout]);

  async function logout() {
    await fetch("/api/admin/auth", { method: "DELETE" });
    onLogout();
  }

  return (
    <main className="mx-auto w-full max-w-6xl px-5 py-10 sm:px-8">
      <header className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-sm text-ink-400">Admin</p>
          <h1 className="mt-1 text-2xl font-semibold text-ink-100">Leads dashboard</h1>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              setReloadTick((t) => t + 1);
            }}
            className="btn-quiet min-h-11 px-4 text-sm"
          >
            Refresh
          </button>
          <button type="button" onClick={logout} className="btn-quiet min-h-11 px-4 text-sm">
            Log out
          </button>
        </div>
      </header>

      <div className="mb-8 grid gap-3 sm:grid-cols-3">
        <StatCard label="Total leads" value={stats?.total ?? "…"} />
        <StatCard label="Last 7 days" value={stats?.last7 ?? "…"} />
        <StatCard label="Sent to Go High Level" value={stats?.forwarded ?? "…"} />
      </div>

      {audits && <AuditSpend audits={audits} />}

      <WebhookSettings />

      <section className="panel mt-8 overflow-hidden">
        <div className="flex items-center justify-between border-b border-ink-700/60 px-5 py-4">
          <h2 className="text-base font-semibold text-ink-100">Leads</h2>
          <span className="text-sm text-ink-400">{leads.length} shown</span>
        </div>

        {loading ? (
          <div className="p-10 text-center text-sm text-ink-300">Loading leads…</div>
        ) : loadError ? (
          <div role="alert" className="p-10 text-center text-sm leading-relaxed text-ink-200">
            <span className="font-semibold text-critical">Something went wrong. </span>
            {loadError}
          </div>
        ) : leads.length === 0 ? (
          <div className="p-10 text-center text-sm text-ink-400">
            No leads yet. They&apos;ll appear here as people submit the contact form at the end of an audit.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="border-b border-ink-700 text-left text-xs text-ink-400">
                  <th className="px-5 py-3 font-medium">When</th>
                  <th className="px-5 py-3 font-medium">Name</th>
                  <th className="px-5 py-3 font-medium">Contact</th>
                  <th className="px-5 py-3 font-medium">Audited page</th>
                  <th className="px-5 py-3 font-medium">Score</th>
                  <th className="px-5 py-3 font-medium">GHL</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-800">
                {leads.map((l) => (
                  <Fragment key={l.id}>
                    <tr className="transition-colors hover:bg-ink-850/60">
                      <td className="whitespace-nowrap px-5 py-3 text-ink-300">
                        {new Date(l.createdAt).toLocaleString()}
                      </td>
                      <td className="px-5 py-3 font-medium text-ink-100">
                        {l.name}
                        {l.company && <span className="block text-xs font-normal text-ink-400">{l.company}</span>}
                        {l.message && (
                          <button
                            type="button"
                            aria-expanded={expanded === l.id}
                            onClick={() => setExpanded(expanded === l.id ? null : l.id)}
                            className="mt-1 block text-xs font-normal text-brand-400 underline-offset-2 hover:underline"
                          >
                            {expanded === l.id ? "Hide message" : "Show message"}
                          </button>
                        )}
                      </td>
                      <td className="px-5 py-3 text-ink-300">
                        <a href={`mailto:${l.email}`} className="text-brand-400 underline-offset-2 hover:underline">
                          {l.email}
                        </a>
                        {l.phone && <span className="block text-xs text-ink-400">{l.phone}</span>}
                      </td>
                      <td className="max-w-[220px] truncate px-5 py-3 text-ink-300">
                        {l.auditUrl ? (
                          <a
                            href={l.auditUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="underline-offset-2 hover:text-ink-100 hover:underline"
                          >
                            {l.auditUrl}
                          </a>
                        ) : (
                          <span className="text-ink-400">None</span>
                        )}
                      </td>
                      <td className="px-5 py-3 text-ink-300">
                        {l.auditScore ?? <span className="text-ink-400">None</span>}
                      </td>
                      <td className="px-5 py-3">
                        <ForwardBadge lead={l} />
                      </td>
                    </tr>
                    {expanded === l.id && l.message && (
                      <tr className="bg-ink-850/60">
                        <td colSpan={6} className="px-5 py-3 text-sm text-ink-200">
                          <span className="text-xs font-medium text-ink-400">Message: </span>
                          {l.message}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}

const usd = (n: number) => (n < 1 ? `${(n * 100).toFixed(1)}¢` : `$${n.toFixed(2)}`);

/** What the tool is costing: measured tokens per run, priced at list rates. */
function AuditSpend({ audits }: { audits: AuditStats }) {
  const total7 = audits.fresh7 + audits.cached7;
  return (
    <section className="panel mb-8 p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-ink-100">Audits and AI spend</h2>
        <span className="text-xs text-ink-400">Measured tokens × list prices, so a close estimate of your bill</span>
      </div>
      <dl className="mt-4 grid gap-4 sm:grid-cols-4">
        {[
          ["Audits, last 24h", String(audits.today)],
          [
            "Last 7 days",
            total7 ? `${audits.fresh7} fresh, ${audits.cached7} saved` : "None yet",
          ],
          ["AI spend, 7 / 30 days", `${usd(audits.cost7)} / ${usd(audits.cost30)}`],
          ["Average per AI audit", audits.avgAiCost === null ? "No AI audits yet" : usd(audits.avgAiCost)],
        ].map(([term, value]) => (
          <div key={term}>
            <dt className="text-sm text-ink-400">{term}</dt>
            <dd className="mt-1 font-display text-lg font-semibold tabular-nums text-ink-100">{value}</dd>
          </div>
        ))}
      </dl>

      {audits.recent.length > 0 && (
        <div className="mt-6 overflow-x-auto">
          <table className="w-full min-w-[680px] text-sm">
            <thead>
              <tr className="border-b border-ink-700 text-left text-xs text-ink-400">
                <th className="py-2 pr-4 font-medium">When</th>
                <th className="py-2 pr-4 font-medium">Page</th>
                <th className="py-2 pr-4 font-medium">Result</th>
                <th className="py-2 pr-4 text-right font-medium">Tokens in / out</th>
                <th className="py-2 pr-4 text-right font-medium">Searches</th>
                <th className="py-2 text-right font-medium">Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ink-800">
              {audits.recent.map((r) => (
                <tr key={r.id}>
                  <td className="whitespace-nowrap py-2 pr-4 text-ink-300">
                    {new Date(r.createdAt).toLocaleString()}
                  </td>
                  <td className="max-w-[240px] truncate py-2 pr-4 text-ink-200">{r.url}</td>
                  <td className="py-2 pr-4 text-ink-300">
                    {r.cached ? "Saved copy (free)" : r.aiOk ? "Full AI audit" : "Checks only"}
                  </td>
                  <td className="py-2 pr-4 text-right tabular-nums text-ink-300">
                    {r.cached ? "" : `${r.inputTokens.toLocaleString()} / ${r.outputTokens.toLocaleString()}`}
                  </td>
                  <td className="py-2 pr-4 text-right tabular-nums text-ink-300">
                    {r.cached ? "" : r.webSearches}
                  </td>
                  <td className="py-2 text-right tabular-nums text-ink-100">{r.cached ? "Free" : usd(r.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ForwardBadge({ lead }: { lead: Lead }) {
  if (lead.forwarded)
    return <span className="chip border-good/30 bg-good/10 text-good">Sent</span>;
  if (lead.forwardError)
    return (
      <span className="chip border-critical/30 bg-critical/10 text-critical" title={lead.forwardError}>
        Failed
      </span>
    );
  return <span className="chip border-ink-600 text-ink-400">Not sent</span>;
}

function WebhookSettings() {
  const [url, setUrl] = useState("");
  const [initial, setInitial] = useState("");
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [testState, setTestState] = useState<"idle" | "testing" | "ok" | "fail">("idle");
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/admin/settings")
      .then((r) => r.json())
      .then((d: { ghlWebhookUrl?: string }) => {
        setUrl(d.ghlWebhookUrl ?? "");
        setInitial(d.ghlWebhookUrl ?? "");
      })
      .catch(() => {});
  }, []);

  async function save() {
    setState("saving");
    setMsg(null);
    try {
      const res = await fetch("/api/admin/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ghlWebhookUrl: url }),
      });
      const d = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(d?.error ?? "Could not save.");
      setInitial(url);
      setState("saved");
      setTimeout(() => setState("idle"), 2000);
    } catch (err) {
      setState("error");
      setMsg(err instanceof Error ? err.message : "Could not save.");
    }
  }

  async function test() {
    setTestState("testing");
    setMsg(null);
    try {
      const res = await fetch("/api/admin/test-webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ghlWebhookUrl: url }),
      });
      const d = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(d?.error ?? "Test failed.");
      setTestState("ok");
      setMsg("Test lead sent. Check your Go High Level account.");
      setTimeout(() => setTestState("idle"), 3000);
    } catch (err) {
      setTestState("fail");
      setMsg(err instanceof Error ? err.message : "Test failed.");
    }
  }

  return (
    <section className="panel p-6">
      <h2 className="text-base font-semibold text-ink-100">Go High Level webhook</h2>
      <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-ink-400">
        Paste an inbound webhook URL from Go High Level (Automation → Workflows → add a{" "}
        <em>Inbound Webhook</em> trigger, then copy its URL). Every new lead is sent there as JSON with
        name, email, phone, company, the audited page and its score.
      </p>
      <label htmlFor="ghl-webhook" className="mt-4 mb-1.5 block text-sm text-ink-300">
        Webhook URL
      </label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          id="ghl-webhook"
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://services.leadconnectorhq.com/hooks/…"
          className="cta-input min-h-11 flex-1"
        />
        <div className="flex gap-2">
          <button
            type="button"
            onClick={save}
            disabled={state === "saving" || url === initial}
            className="btn-primary min-h-11 px-5 text-sm"
          >
            {state === "saving" ? "Saving…" : state === "saved" ? "Saved" : "Save"}
          </button>
          <button
            type="button"
            onClick={test}
            disabled={testState === "testing" || !url}
            className="btn-quiet min-h-11 px-4 text-sm"
          >
            {testState === "testing" ? "Sending…" : "Send test"}
          </button>
        </div>
      </div>
      {msg && (
        <p
          className={`mt-3 text-sm ${
            testState === "fail" || state === "error" ? "text-critical" : "text-good"
          }`}
        >
          {msg}
        </p>
      )}
    </section>
  );
}

function StatCard({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="panel p-5">
      <div className="text-sm text-ink-400">{label}</div>
      <div className="mt-2 font-display text-3xl font-semibold tabular-nums text-ink-100">{value}</div>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex flex-1 items-center justify-center px-5 py-16 text-sm text-ink-400">
      {children}
    </main>
  );
}
