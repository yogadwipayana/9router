import { getUsageStats, statsEmitter, getActiveRequests, getActiveProviders } from "@/lib/db/index.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const signal = request?.signal;
  const encoder = new TextEncoder();
  const state = { closed: false, keepalive: null, onAbort: null, send: null, sendActivity: null };
  const cleanup = () => {
    if (state.closed) return;
    state.closed = true;
    signal?.removeEventListener("abort", state.onAbort);
    if (state.send) {
      statsEmitter.off("update", state.send);
      statsEmitter.off("pending", state.send);
    }
    if (state.sendActivity) statsEmitter.off("activity", state.sendActivity);
    clearInterval(state.keepalive);
  };

  const stream = new ReadableStream({
    async start(controller) {
      // Next.js can signal a disconnect without calling the stream's cancel().
      state.onAbort = () => {
        if (state.closed) return;
        cleanup();
        controller.close();
      };
      if (signal?.aborted) return state.onAbort();
      signal?.addEventListener("abort", state.onAbort, { once: true });

      const fail = (error) => {
        if (state.closed) return;
        cleanup();
        controller.error(error);
      };
      // The small activity frame must not wait for batched usage totals.
      state.sendActivity = () => {
        if (state.closed) return;
        try {
          controller.enqueue(encoder.encode(`event: activity\ndata: ${JSON.stringify(getActiveProviders())}\n\n`));
        } catch (error) {
          fail(error);
        }
      };
      statsEmitter.on("activity", state.sendActivity);
      state.sendActivity();

      // Live-activity push. The dashboard client only merges activeRequests /
      // recentRequests / errorProvider / pending from SSE messages (period
      // totals come from the REST /api/usage/stats fetch), so events send the
      // lightweight payload instead of recomputing full stats per request.
      state.send = async () => {
        if (state.closed) return;
        try {
          const light = await getActiveRequests();
          if (state.closed) return;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(light)}\n\n`));
        } catch (error) {
          fail(error);
        }
      };

      // One full snapshot on connect (keeps the payload shape for any consumer
      // that reads totals from the stream), then lightweight-only events.
      try {
        const stats = await getUsageStats();
        if (!state.closed) controller.enqueue(encoder.encode(`data: ${JSON.stringify(stats)}\n\n`));
      } catch {}
      // The client may have disconnected while the snapshot was computed.
      if (state.closed) return;

      statsEmitter.on("update", state.send);
      statsEmitter.on("pending", state.send);

      state.keepalive = setInterval(() => {
        if (state.closed) { clearInterval(state.keepalive); return; }
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch (error) {
          fail(error);
        }
      }, 25000);
    },

    cancel: cleanup,
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
