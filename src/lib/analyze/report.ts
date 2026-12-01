import Anthropic from "@anthropic-ai/sdk";
import { isLegacyModel, REPORTER } from "./models";
import type { ResearchBrief } from "./research";
import type { UsageMeter } from "./cost";
import type { CaptureResult } from "../capture";
import type { Issue, SiteUnderstanding } from "../types";

/**
 * The report step. The assessment has already judged the page and written each
 * finding; this turns it into the parts a business owner reads
 * first (executive summary, top priorities) and writes replacement copy for the
 * findings whose fix is new wording.
 */

// strict: the API guarantees the arguments match this schema exactly. Without
// it, a thinking model occasionally leaked its tool-call markup into a field
// (a list arrived as one string). Strict schemas can't carry item counts, so
// those limits are applied in code below.
const REPORT_TOOL: Anthropic.Tool = {
  name: "write_report",
  description: "Write the report wrap-up for a completed CRO assessment.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      summary: {
        type: "string",
        description:
          "Three to five sentences for the business owner: the state of this page as a conversion asset, what already works, and the single biggest thing holding it back. Specific to this page.",
      },
      topOpportunities: {
        type: "array",
        items: { type: "string" },
        description:
          "The three to five highest-leverage changes, each one sentence phrased as an instruction, ordered by expected impact. Drawn from the findings.",
      },
      exampleCopy: {
        type: "array",
        description: "Replacement wording for each finding listed as needing new copy.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            finding: { type: "integer", description: "The finding number given in the input." },
            copy: { type: "string", description: "Ready-to-use replacement wording." },
          },
          required: ["finding", "copy"],
        },
      },
    },
    required: ["summary", "topOpportunities", "exampleCopy"],
  },
};

const SYSTEM = `You write the client-facing wrap-up of a conversion audit. A senior consultant has already assessed the page and written the findings; do not re-assess, add or contradict them.

- The summary is for a busy business owner: plain English, specific to this page, no jargon, no praise, no filler.
- Top opportunities come from the findings, highest impact first, each a single clear instruction. Give three to five.
- Don't use em dashes; use commas, colons, full stops or brackets.
- Replacement copy must sound like this business (use the page's own wording below as a guide to its voice) and must not invent facts. Where a fact is needed that you do not have, use a clearly marked placeholder such as [years in business].

Call write_report exactly once.`;

export interface ReportWrapUp {
  summary: string;
  topOpportunities: string[];
  copyByIssue: Map<number, string>;
}

export async function writeReport(
  cap: CaptureResult,
  understanding: SiteUnderstanding,
  issues: Issue[],
  wordingFixes: number[],
  brief: ResearchBrief | null,
  meter?: UsageMeter
): Promise<ReportWrapUp> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set.");
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 120_000 });

  const findings = issues
    .map(
      (i, n) =>
        `${n + 1}. [${i.severity}, ${i.platform}] ${i.title}\n   Now: ${i.observation}\n   Fix: ${i.recommendation}`
    )
    .join("\n");

  const voice = {
    title: cap.desktop.meta.title,
    headings: cap.desktop.headings.slice(0, 12).map((h) => h.text),
    buttons: [...new Set(cap.desktop.ctas.map((c) => c.text))].slice(0, 12),
    aboveTheFold: cap.desktop.copy.aboveFoldText.slice(0, 1200),
  };

  const text = `PAGE UNDERSTANDING
${JSON.stringify(understanding, null, 1)}
${brief?.businessContext ? `\nBUSINESS RESEARCH\n${brief.businessContext}\n` : ""}
FINDINGS (already final, most impactful first)
${findings}

FINDINGS NEEDING REPLACEMENT COPY: ${
    wordingFixes.length ? wordingFixes.map((i) => i + 1).join(", ") : "none"
  }

THE PAGE'S OWN WORDING (for its voice)
${JSON.stringify(voice, null, 1)}`;

  // Newer models think before writing, which improves the summary and the
  // replacement copy. Thinking can't be combined with a forced tool call, so the
  // prompt asks for the tool instead; a missing call throws, and the audit then
  // keeps the assessment with a simple summary. Haiku 4.5 keeps the forced call.
  const response = await client.messages.create({
    model: REPORTER,
    max_tokens: 8000,
    system: SYSTEM,
    tools: [REPORT_TOOL],
    messages: [{ role: "user", content: text }],
    ...(isLegacyModel(REPORTER)
      ? { tool_choice: { type: "tool" as const, name: REPORT_TOOL.name } }
      : { thinking: { type: "adaptive" as const }, output_config: { effort: "medium" as const } }),
  });
  meter?.add(REPORTER, response.usage);

  const toolUse = response.content.find(
    (b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === REPORT_TOOL.name
  );
  if (!toolUse) throw new Error(`The report step returned no report (stop_reason: ${response.stop_reason}).`);

  const raw = toolUse.input as {
    summary?: string;
    topOpportunities?: string[];
    exampleCopy?: Array<{ finding: number; copy: string }>;
  };

  const copyByIssue = new Map<number, string>();
  for (const c of raw.exampleCopy ?? []) {
    const idx = c.finding - 1;
    // Only accept copy for findings that asked for it.
    if (wordingFixes.includes(idx) && c.copy?.trim()) copyByIssue.set(idx, c.copy.trim());
  }

  return {
    summary: raw.summary ?? "",
    topOpportunities: (raw.topOpportunities ?? []).slice(0, 5),
    copyByIssue,
  };
}
