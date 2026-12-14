import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createDevServer } from "../../src/server.js";

// ADR-0069 / KAM-365: `kampong dev` parks a model step on the `ask` provider and takes its answer over HTTP, the
// way the canvas does it (and a coding agent could).

const SOURCE = `version: "1.1"
agent:
  id: asker
  name: "Asker"
  role: "R"
  goal: "G"
  model:
    provider: ask
    name: person
  workflow:
    - step: first
      action: name a colour
`;

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
}

describe("ask provider over the dev server", () => {
  let dir: string;
  let app: FastifyInstance;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kampong-ask-http-"));
    const specPath = join(dir, "agent.yaml");
    writeFileSync(specPath, SOURCE);
    app = createDevServer({ specPath, layoutPath: join(dir, "layout.json") });
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists the question, takes the answer, and completes the run", async () => {
    await app.ready();
    const start = await app.inject({ method: "POST", url: "/api/runs", payload: { input: "go" } });
    expect(start.json().success).toBe(true);
    const id = start.json().id as string;

    const question = await until(async () => {
      const res = await app.inject({ method: "GET", url: "/api/questions" });
      return (res.json().questions as { runId: string; prompt: string }[])[0];
    });
    expect(question.runId).toBe(id);
    expect(question.prompt).toContain("name a colour");

    const pending = await app.inject({ method: "GET", url: "/api/runs/pending" });
    expect(pending.json().runs.map((r: { id: string }) => r.id)).toEqual([id]);

    const empty = await app.inject({
      method: "POST",
      url: `/api/runs/${id}/answer`,
      payload: { answer: "  " },
    });
    expect(empty.statusCode).toBe(400);

    const answered = await app.inject({
      method: "POST",
      url: `/api/runs/${id}/answer`,
      payload: { answer: "green" },
    });
    expect(answered.json()).toEqual({ success: true });

    const state = await until(async () => {
      const res = await app.inject({ method: "GET", url: `/api/runs/${id}` });
      const s = res.json().state as { status: string };
      return s.status === "completed" ? s : undefined;
    });
    expect(JSON.stringify(state)).toContain("green");

    const again = await app.inject({
      method: "POST",
      url: `/api/runs/${id}/answer`,
      payload: { answer: "blue" },
    });
    expect(again.statusCode).toBe(409);
  });
});
