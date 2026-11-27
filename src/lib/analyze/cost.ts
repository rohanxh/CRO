import type Anthropic from "@anthropic-ai/sdk";

/**
 * Tallies what one audit actually used, from the `usage` block Anthropic returns
 * on every response, and prices it at list rates. The token counts are measured;
 * the dollar figure is those counts times the prices below (update them here if
 * Anthropic's pricing changes).
 */

// US$ per million tokens: [model prefix, input, output]
const PRICES: Array<[string, number, number]> = [
  ["claude-haiku-4-5", 1, 5],
  ["claude-sonnet-5", 3, 15],
  ["claude-opus-5", 5, 25],
];
const WEB_SEARCH_USD = 0.01; // $10 per 1,000 searches

export class UsageMeter {
  inputTokens = 0;
  outputTokens = 0;
  webSearches = 0;
  costUsd = 0;

  add(model: string, usage: Anthropic.Usage) {
    // Unknown model: price as Sonnet so the estimate errs high, not low.
    const [, inPrice, outPrice] = PRICES.find(([p]) => model.startsWith(p)) ?? PRICES[1];
    const cacheWrite = usage.cache_creation_input_tokens ?? 0;
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const searches = usage.server_tool_use?.web_search_requests ?? 0;

    this.inputTokens += usage.input_tokens + cacheWrite + cacheRead;
    this.outputTokens += usage.output_tokens; // includes thinking tokens
    this.webSearches += searches;
    this.costUsd +=
      (usage.input_tokens * inPrice +
        cacheWrite * inPrice * 1.25 +
        cacheRead * inPrice * 0.1 +
        usage.output_tokens * outPrice) /
        1e6 +
      searches * WEB_SEARCH_USD;
  }
}
