/**
 * How often a quiet event stream says something (KAM-320). A proxy in front of the server, such as a Cloudflare
 * Tunnel, closes a connection that has been silent for about 100 seconds, and a run waiting on a slow model call or
 * an approval can be quiet for longer. A comment line keeps it open and is ignored by `EventSource`.
 */
export const HEARTBEAT_MS = 25_000;

interface Writable {
  write(chunk: string): unknown;
  writableEnded: boolean;
}

/** Writes an SSE comment every {@link HEARTBEAT_MS}. Call the returned function to stop. */
export function startHeartbeat(res: Writable): () => void {
  const timer = setInterval(() => {
    if (!res.writableEnded) res.write(": keep-alive\n\n");
  }, HEARTBEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}
