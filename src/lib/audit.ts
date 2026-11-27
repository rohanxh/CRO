import { capture, CaptureError } from "./capture";
import { validateTargetUrl, UrlValidationError } from "./capture/url";
import { runHeuristics } from "./heuristics";
import { assessPage, isAiConfigured } from "./analyze/claude";
import { runResearch, type ResearchBrief } from "./analyze/research";
import { writeReport } from "./analyze/report";
import { PIPELINE_LABEL } from "./analyze/models";
import { UsageMeter } from "./analyze/cost";
import { computeScores, pointsPerFix, sortIssues } from "./score";
import {
  findCachedReport,
  finishAuditRun,
  freshRunsByIpToday,
  freshRunsToday,
  logCachedHit,
  startAuditRun,
} from "./db";
import type { AuditReport, HeuristicSignal, Issue, ProgressEvent } from "./types";

export { CaptureError, UrlValidationError };

/** Shown to the visitor as-is when they hit the daily limit. */
export class RateLimitError extends Error {}

// Fresh audits per visitor (IP) per 24 hours. Repeat audits of a page served
// from the cache don't count. 0 disables the limit.
const DAILY_AUDITS_PER_IP = Number(process.env.CRO_DAILY_AUDITS_PER_IP ?? 3);
// Fresh audits across the whole site per 24 hours: the hard stop on spend,
// since a visitor's IP can be faked but this count can't. 0 disables it.
const DAILY_AUDITS_SITE_WIDE = Number(process.env.CRO_DAILY_AUDITS_SITE_WIDE ?? 20);
export { isAiConfigured } from "./analyze/claude";

const EFFORT_BY_SEVERITY: Record<HeuristicSignal["severity"], Issue["effort"]> = {
  critical: "moderate",
  high: "moderate",
  medium: "quick-win",
  low: "quick-win",
};

const IMPACT_BY_SEVERITY: Record<HeuristicSignal["severity"], Issue["expectedImpact"]> = {
  critical: "high",
  high: "high",
  medium: "medium",
  low: "low",
};

function signalsToIssues(signals: HeuristicSignal[]): Issue[] {
  return signals.map((s) => ({
    id: `rule-${s.id}`,
    title: s.title,
    category: s.category,
    severity: s.severity,
    platform: s.platform,
    location: "",
    observation: s.evidence,
    whyItMatters: "",
    recommendation: s.detail,
    exampleCopy: null,
    effort: EFFORT_BY_SEVERITY[s.severity],
    expectedImpact: IMPACT_BY_SEVERITY[s.severity],
    confidence: "medium",
    source: "rule",
  }));
}

function fallbackSummary(signals: HeuristicSignal[]) {
  const critical = signals.filter((s) => s.severity === "critical").length;
  const high = signals.filter((s) => s.severity === "high").length;
  const parts = [
    `${signals.length} automated conversion checks flagged an issue on this page.`,
  ];
  if (critical) parts.push(`${critical} of them block or actively lose conversions right now.`);
  if (high) parts.push(`${high} represent a material loss worth fixing next.`);
  parts.push(
    "AI analysis was unavailable for this run, so this report covers measurable technical and structural issues only, not messaging or visual judgement."
  );
  return parts.join(" ");
}

export interface RunAuditOptions {
  url: string;
  /** The visitor's IP, for the daily limit. */
  ip?: string;
  onProgress?: (event: ProgressEvent) => void;
}

type Emit = (step: string, message: string, pct: number) => void;

export async function runAudit({ url, ip = "unknown", onProgress }: RunAuditOptions): Promise<AuditReport> {
  const started = Date.now();
  const emit: Emit = (step, message, pct) => onProgress?.({ type: "status", step, message, pct });

  emit("validate", "Checking the URL…", 3);
  const targetUrl = await validateTargetUrl(url);
  const pageKey = targetUrl.split("#")[0];

  // 1. Audited in the last 7 days: serve the saved report, at no cost.
  //    Database trouble must never block an audit, so failures fall through.
  const saved = await findCachedReport(pageKey).catch(() => null);
  if (saved) {
    await logCachedHit(pageKey, ip).catch(() => {});
    emit("score", "Loading this page's audit from the last 7 days…", 95);
    return { ...(JSON.parse(saved) as AuditReport), fromCache: true };
  }

  // 2. Daily limits, so a public free tool can't run up the bill.
  if (DAILY_AUDITS_SITE_WIDE > 0 && (await freshRunsToday().catch(() => 0)) >= DAILY_AUDITS_SITE_WIDE) {
    throw new RateLimitError(
      "We've reached today's limit for free audits. Please try again tomorrow."
    );
  }
  if (DAILY_AUDITS_PER_IP > 0 && (await freshRunsByIpToday(ip).catch(() => 0)) >= DAILY_AUDITS_PER_IP) {
    throw new RateLimitError(
      `You've run ${DAILY_AUDITS_PER_IP} free audits in the last 24 hours, which is the daily limit. Please try again tomorrow.`
    );
  }

  // 3. Fresh audit, recorded with its measured token use and estimated cost.
  const runId = await startAuditRun(pageKey, ip).catch(() => null);
  const meter = new UsageMeter();
  let report: AuditReport | null = null;
  try {
    report = await freshAudit(targetUrl, started, emit, meter);
    return report;
  } finally {
    if (runId !== null) {
      const aiOk = !!report && report.aiEnabled && !report.aiError;
      await finishAuditRun(runId, {
        aiOk,
        costUsd: meter.costUsd,
        inputTokens: meter.inputTokens,
        outputTokens: meter.outputTokens,
        webSearches: meter.webSearches,
        // Only full AI reports are worth serving again; a fallback report would
        // otherwise stick for a week after the AI comes back.
        report: aiOk ? JSON.stringify(report) : null,
      }).catch((err) => console.error("Could not record audit run:", err));
    }
  }
}

async function freshAudit(
  targetUrl: string,
  started: number,
  emit: Emit,
  meter: UsageMeter
): Promise<AuditReport> {
  const aiEnabled = isAiConfigured();

  // Kick off off-page business research NOW, so it runs concurrently with the
  // (slow) page capture instead of adding to the critical path. Best-effort.
  const researchPromise: Promise<ResearchBrief | null> = aiEnabled
    ? runResearch(targetUrl, meter).catch((err) => {
        console.error("Research failed:", err);
        return null;
      })
    : Promise.resolve(null);

  emit("capture", "Opening the page in a real browser…", 8);
  const cap = await capture({
    url: targetUrl,
    onProgress: (m) => emit("capture", m, 10),
  });

  emit("heuristics", "Running conversion checks…", 55);
  const signals = runHeuristics(cap);

  let issues: Issue[];
  let understanding: AuditReport["understanding"] = null;
  let summary: string;
  let topOpportunities: string[] = [];
  let aiError: string | null = null;
  let brief: ResearchBrief | null = null;

  if (aiEnabled) {
    // Research was started before capture; await whatever it produced.
    emit("strategy", "Researching the business…", 58);
    brief = await researchPromise;

    emit("analyze", "Assessing conversion issues…", 64);
    try {
      const assessment = await assessPage(cap, signals, targetUrl, brief, meter);
      issues = assessment.issues;
      understanding = assessment.understanding;

      emit("report", "Writing your report…", 86);
      try {
        const wrap = await writeReport(
          cap,
          assessment.understanding,
          issues,
          assessment.wordingFixes,
          brief,
          meter
        );
        summary = wrap.summary || understanding.clarityVerdict;
        topOpportunities = wrap.topOpportunities;
        issues = issues.map((i, n) => ({ ...i, exampleCopy: wrap.copyByIssue.get(n) ?? null }));
      } catch (err) {
        // The assessment is the valuable part; a failed wrap-up shouldn't lose it.
        console.error("Report step failed:", err);
        summary = understanding.clarityVerdict;
        topOpportunities = issues.slice(0, 3).map((i) => i.recommendation);
      }

      // Keep measured critical/high findings the model chose to omit.
      const covered = new Set(
        issues.map((i) => i.title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 24))
      );
      const missed = signals
        .filter((s) => s.severity === "critical" || s.severity === "high")
        .filter(
          (s) => !covered.has(s.title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 24))
        );
      if (missed.length) issues = [...issues, ...signalsToIssues(missed)];
    } catch (err) {
      // Visitors see a neutral message; the real cause (billing, rate limit,
      // outage) goes to the server log for us, not into a public report.
      console.error("AI analysis failed:", err);
      aiError = "Please try again in a little while.";
      issues = signalsToIssues(signals);
      summary = fallbackSummary(signals);
    }
  } else {
    issues = signalsToIssues(signals);
    summary = fallbackSummary(signals);
    console.error("AI analysis skipped: ANTHROPIC_API_KEY is not set.");
    aiError = "Please try again in a little while.";
  }

  emit("score", "Scoring and prioritising…", 92);
  const ordered = sortIssues(issues);
  const scores = computeScores(ordered);
  const points = pointsPerFix(ordered, scores.overallScore);
  const sorted = ordered.map((issue, i) => ({ ...issue, points: points[i] }));

  return {
    url: targetUrl,
    finalUrl: cap.desktop.meta.finalUrl,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    ...scores,
    understanding,
    summary,
    topOpportunities,
    issues: sorted,
    metrics: { desktop: cap.desktop.perf, mobile: cap.mobile.perf },
    screenshots: {
      desktopFold: cap.desktop.foldScreenshot,
      mobileFold: cap.mobile.foldScreenshot,
    },
    meta: cap.desktop.meta,
    aiEnabled,
    aiError,
    model: { id: "haiku-sonnet", label: PIPELINE_LABEL },
    research:
      brief && (brief.businessContext || brief.localPresence)
        ? { businessContext: brief.businessContext, localPresence: brief.localPresence }
        : null,
  };
}
