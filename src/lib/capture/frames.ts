import type { Page } from "playwright";
import { extractPageData, type ExtractArgs, type ExtractResult } from "./extract";

/**
 * Many site builders put real page content in iframes (Wix and Squarespace
 * code embeds, HubSpot/Typeform/JotForm forms). Extract each content iframe the
 * same way as the page and merge it in at its on-page position, so headlines,
 * CTAs and forms inside embeds are seen by the measured checks.
 */

// Embeds that are never the page's own content.
const SKIP_HOSTS =
  /youtube|youtu\.be|vimeo|wistia|google\.com\/maps|maps\.google|recaptcha|hcaptcha|challenges\.cloudflare|doubleclick|googletagmanager|googlesyndication|facebook\.com\/plugins|instagram\.com\/embed|intercom|tawk\.to|crisp\.chat|drift\.com|zendesk|livechat|tidio|visitor-analytics|hotjar|clarity\.ms/i;
const MAX_FRAMES = 10;
const FRAME_TIMEOUT_MS = 8000;

type Item = Record<string, unknown>;

/** Returns how many content frames were merged. */
export async function mergeContentFrames(page: Page, data: ExtractResult, args: ExtractArgs): Promise<number> {
  const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY })).catch(() => ({ x: 0, y: 0 }));
  let merged = 0;

  for (const frame of page.frames()) {
    if (frame === page.mainFrame() || merged >= MAX_FRAMES) continue;
    if (SKIP_HOSTS.test(frame.url())) continue;
    const el = await frame.frameElement().catch(() => null);
    const fb = el ? await el.boundingBox().catch(() => null) : null;
    if (!fb || fb.width < 200 || fb.height < 80) continue; // pixels, badges, hidden frames

    const left = fb.x + scroll.x;
    const top = fb.y + scroll.y;
    let origin = args.origin;
    try {
      origin = new URL(frame.url()).origin;
    } catch {
      /* about:blank / srcdoc: keep the page origin */
    }
    const sub = await Promise.race([
      frame
        .evaluate(extractPageData, { ...args, origin, foldHeight: args.foldHeight - top })
        .catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), FRAME_TIMEOUT_MS)),
    ]);
    if (!sub) continue;
    mergeInto(data, sub, left, top);
    merged++;
  }

  if (merged) {
    // Back in page order, so the hero's buttons come before the footer's.
    (data.ctas as Item[]).sort((a, b) => y(a) - y(b) || x(a) - x(b));
  }
  return merged;
}

const y = (i: Item) => Number((i.box as Item | undefined)?.y ?? 0);
const x = (i: Item) => Number((i.box as Item | undefined)?.x ?? 0);

function shift(items: unknown[], left: number, top: number) {
  return (items as Item[]).map((i) => {
    const box = i.box as Item | undefined;
    return box ? { ...i, box: { ...box, x: Number(box.x) + left, y: Number(box.y) + top } } : i;
  });
}

function mergeInto(main: ExtractResult, sub: ExtractResult, left: number, top: number) {
  for (const k of ["ctas", "headings", "forms", "images", "tapTargetIssues", "contrastIssues"] as const) {
    main[k] = [...main[k], ...shift(sub[k], left, top)];
  }

  // Counts add up, yes/no flags combine, text lists merge without repeats.
  mergeFields(main.trust, sub.trust);

  const mc = main.copy as Item;
  const sc = sub.copy as Item;
  const mw = Number(mc.wordCount) || 0;
  const sw = Number(sc.wordCount) || 0;
  mc.avgSentenceWords =
    mw + sw > 0 ? Math.round(((Number(mc.avgSentenceWords) || 0) * mw + (Number(sc.avgSentenceWords) || 0) * sw) / (mw + sw)) : 0;
  const mwe = (mc.weWeRatio as { we: number; you: number }) ?? { we: 0, you: 0 };
  const swe = (sc.weWeRatio as { we: number; you: number }) ?? { we: 0, you: 0 };
  mc.weWeRatio = { we: mwe.we + swe.we, you: mwe.you + swe.you };
  mc.aboveFoldText = [mc.aboveFoldText, sc.aboveFoldText].filter(Boolean).join(" ").trim();
  mergeFields(mc, sc, ["avgSentenceWords", "weWeRatio", "aboveFoldText"]);

  // Friction is mostly page-level (nav, overlays); only take what an embed can add.
  const mf = main.friction as Item;
  const sf = sub.friction as Item;
  for (const k of ["autoplayVideo", "carouselLikely", "captchaLikely"]) mf[k] = Boolean(mf[k]) || Boolean(sf[k]);
  if (typeof sf.scrollDepthToFirstCta === "number") {
    const fromFrame = sf.scrollDepthToFirstCta + top;
    mf.scrollDepthToFirstCta =
      typeof mf.scrollDepthToFirstCta === "number" ? Math.min(mf.scrollDepthToFirstCta, fromFrame) : fromFrame;
  }

  // An H1 inside an embed is still the page's H1.
  const mm = main.meta as Item;
  mm.h1Count = (Number(mm.h1Count) || 0) + (Number((sub.meta as Item).h1Count) || 0);
}

function mergeFields(into: Item, from: Item, skip: string[] = []) {
  for (const [k, v] of Object.entries(from)) {
    if (skip.includes(k)) continue;
    const cur = into[k];
    if (typeof v === "number" && typeof cur === "number") into[k] = cur + v;
    else if (typeof v === "boolean") into[k] = Boolean(cur) || v;
    else if (Array.isArray(v) && Array.isArray(cur)) into[k] = [...new Set([...cur, ...v].map((s) => JSON.stringify(s)))].map((s) => JSON.parse(s));
  }
}
