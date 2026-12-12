import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";

// KAM-354-era flake in serve-sigterm.test.ts: `kampong serve` printed "running" and only then awaited its start-up
// checks, installing its SIGTERM handler after them. A SIGTERM sent in between (an orchestrator stopping a pod that
// is still starting; a slow CI runner) hit the default action and killed the process (exit by signal, not 0).
// Here the start-up check is held open, so the window is as long as the test wants.

const SPEC = `version: "1.1"
agent:
  id: ticker
  name: "Ticker"
  role: "R"
  goal: "G"
  model:
    provider: ollama
    name: llama3
  trigger:
    type: schedule
    every: 6h
  workflow:
    - step: shape
      type: transform
      set:
        ok: "true"
`;

describe("kampong serve stops on SIGTERM while its start-up checks are still running", () => {
  let dir: string;
  let before: Set<unknown>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kampong-serve-early-"));
    writeFileSync(join(dir, "agent.yaml"), SPEC);
    before = new Set(process.listeners("SIGTERM"));
  });
  afterEach(() => {
    for (const l of process.listeners("SIGTERM")) {
      if (!before.has(l)) process.removeListener("SIGTERM", l as () => void);
    }
    for (const l of process.listeners("SIGINT")) process.removeListener("SIGINT", l as () => void);
    rmSync(dir, { recursive: true, force: true });
  });

  it("exits 0 when SIGTERM arrives before the start-up checks finish", async () => {
    let release: () => void = () => {};
    const stalled = new Promise<undefined>((r) => (release = () => r(undefined)));
    let running: () => void = () => {};
    const sawRunning = new Promise<void>((r) => (running = r));
    const io = {
      stdout: (line: string) => {
        if (line.includes("kampong serve running")) running();
      },
      stderr: () => {},
    };
    const exit = runCli(
      [
        "serve",
        join(dir, "agent.yaml"),
        "--port",
        String(21000 + Math.floor(Math.random() * 20000)),
        "--host",
        "127.0.0.1",
      ],
      io,
      { connect: () => stalled },
    );
    await sawRunning;
    // The start-up check is still waiting on the connect; this is the moment a real SIGTERM can land.
    process.emit("SIGTERM");
    const code = await Promise.race([
      exit,
      new Promise<"hung">((r) => setTimeout(() => r("hung"), 5000)),
    ]);
    release();
    expect(code).toBe(0);
  }, 20_000);
});
