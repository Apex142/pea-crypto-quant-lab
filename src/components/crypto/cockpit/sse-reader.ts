/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Parses a Server-Sent Events (SSE) ReadableStream into typed event callbacks.
 */
export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  handlers: {
    onProgress: (payload: any) => void;
    onResult: (payload: any) => Promise<void> | void;
    onError: (message: string) => void;
  }
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const events = buf.split("\n\n");
    buf = events.pop() ?? "";
    for (const ev of events) {
      const evName = /event: (\w+)/.exec(ev)?.[1];
      const dataLine = /data: (.*)/s.exec(ev)?.[1];
      if (!evName || !dataLine) continue;
      const payload = JSON.parse(dataLine);
      if (evName === "progress") {
        handlers.onProgress(payload);
      } else if (evName === "result") {
        await handlers.onResult(payload);
      } else if (evName === "error") {
        handlers.onError(payload.error || "Erreur Agent Autonome");
      }
    }
  }
}
