import { runAudit, CaptureError, RateLimitError, UrlValidationError } from "@/lib/audit";
import type { ProgressEvent } from "@/lib/types";

/**
 * Best-effort visitor IP. X-Real-IP is set by the hosting proxy; otherwise take
 * the last X-Forwarded-For hop (the one our proxy appended, not one a client
 * could forge at the front). Forgery can only dodge the per-visitor limit, not
 * the site-wide daily cap, which is the hard stop on spend.
 */
function visitorIp(request: Request): string {
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const hops = request.headers.get("x-forwarded-for")?.split(",").map((s) => s.trim()).filter(Boolean);
  return hops?.length ? hops[hops.length - 1] : "unknown";
}

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let url: string;
  try {
    const body = (await request.json()) as { url?: unknown };
    if (typeof body.url !== "string") throw new Error("bad body");
    url = body.url;
  } catch {
    return Response.json({ error: "Send a JSON body of the form { url: string }." }, { status: 400 });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: ProgressEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        } catch {
          closed = true;
        }
      };

      // Keeps proxies from buffering the response into one chunk.
      const heartbeat = setInterval(() => {
        if (!closed) {
          try {
            controller.enqueue(encoder.encode("\n"));
          } catch {
            closed = true;
          }
        }
      }, 15_000);

      try {
        const report = await runAudit({ url, ip: visitorIp(request), onProgress: send });
        send({ type: "report", report });
      } catch (err) {
        // Our own messages are written for visitors; anything else is internal
        // and goes to the server log, not the page.
        const known =
          err instanceof UrlValidationError || err instanceof CaptureError || err instanceof RateLimitError;
        if (!known) console.error("Audit failed:", err);
        send({
          type: "error",
          message: known ? (err as Error).message : "Something went wrong running the audit. Please try again in a few minutes.",
        });
      } finally {
        clearInterval(heartbeat);
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
