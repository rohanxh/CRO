/**
 * Three steps, all run by Sonnet so every judgement in the report is made by
 * the same, stronger model. There is deliberately no user-facing choice.
 *
 * - RESEARCHER: web-searches the business (services, reviews, local presence)
 *   while the page is being captured.
 * - ASSESSOR: the CRO judgement. Follows the SOP in
 *   prompts/cro-assessment-sop.md and writes every finding in full.
 * - REPORTER: the report wrap-up: executive summary, top priorities, and
 *   replacement copy for wording fixes.
 *
 * Each model can be overridden with an env var without a code change (e.g. set
 * CRO_RESEARCH_MODEL=claude-haiku-4-5 to trade some quality for cost).
 */

export const RESEARCHER = process.env.CRO_RESEARCH_MODEL ?? "claude-sonnet-5";
export const ASSESSOR = process.env.CRO_ASSESS_MODEL ?? "claude-sonnet-5";
export const REPORTER = process.env.CRO_REPORT_MODEL ?? "claude-sonnet-5";

/**
 * Haiku 4.5 predates adaptive thinking, the effort setting and the newer web
 * search tool; everything newer supports them. Lets each step use the best
 * request shape for whichever model it is configured with.
 */
export const isLegacyModel = (model: string) => model.startsWith("claude-haiku-4-5");

/** Shown on the report so people know how it was produced. */
export const PIPELINE_LABEL = "Claude Sonnet";
