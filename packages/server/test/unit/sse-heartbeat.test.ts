import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startHeartbeat, HEARTBEAT_MS } from "../../src/run/sse.js";

// KAM-320: a proxy in front of the server (Cloudflare Tunnel) drops a connection that is silent for about 100 s. A
// run waiting on a slow model call or an approval says nothing for longer, so the stream sends a comment line.

describe("startHeartbeat", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("writes an SSE comment on a timer, well inside the proxy's 100 s", () => {
    const written: string[] = [];
    const stop = startHeartbeat({ write: (s: string) => written.push(s), writableEnded: false });
    expect(HEARTBEAT_MS).toBeLessThanOrEqual(30_000);
    vi.advanceTimersByTime(HEARTBEAT_MS * 3);
    expect(written).toEqual([": keep-alive\n\n", ": keep-alive\n\n", ": keep-alive\n\n"]);
    stop();
  });

  it("stops writing once stopped", () => {
    const written: string[] = [];
    const stop = startHeartbeat({ write: (s: string) => written.push(s), writableEnded: false });
    stop();
    vi.advanceTimersByTime(HEARTBEAT_MS * 5);
    expect(written).toEqual([]);
  });

  it("does not write to a response that has ended", () => {
    const written: string[] = [];
    const res = { write: (s: string) => written.push(s), writableEnded: true };
    const stop = startHeartbeat(res);
    vi.advanceTimersByTime(HEARTBEAT_MS * 2);
    expect(written).toEqual([]);
    stop();
  });
});
