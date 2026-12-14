import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServeServer } from "../../src/serve-server.js";

// ADR-0069 / KAM-366: `kampong serve` parks a model step on the `ask` provider and takes the answer over HTTP.

const SOURCE = `version: "1.1"
agent:
  id: asker
  name: "Asker"
  role: "R"
  goal: "G"
  model:
    provider: ask
    name: person
  trigger:
    type: webhook
  workflow:
    - step: first
      action: name a colour
`;

describe("kampong serve with model.provider: ask", () => {
  let dir: string;
  let app: FastifyInstance;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kampong-serve-ask-"));
    const specPath = join(dir, "agent.yaml");
    writeFileSync(specPath, SOURCE);
    app = createServeServer({ specPath });
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists the waiting question and finishes the run when it is answered", async () => {
    const hook = await app.inject({ method: "POST", url: "/webhook", payload: { x: 1 } });
    const id = hook.json().id as string;
    let question: { runId: string } | undefined;
    for (let i = 0; i < 100 && !question; i++) {
      question = (await app.inject({ method: "GET", url: "/api/questions" })).json().questions[0];
      if (!question) await new Promise((r) => setTimeout(r, 20));
    }
    expect(question?.runId).toBe(id);

    const bad = await app.inject({
      method: "POST",
      url: `/api/runs/${id}/answer`,
      payload: { answer: "" },
    });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({
      method: "POST",
      url: `/api/runs/${id}/answer`,
      payload: { answer: "green" },
    });
    expect(ok.json()).toEqual({ success: true });
    let status = "running";
    for (let i = 0; i < 100 && status === "running"; i++) {
      status = (await app.inject({ method: "GET", url: `/runs/${id}` })).json().state.status;
      if (status === "running") await new Promise((r) => setTimeout(r, 20));
    }
    expect(status).toBe("completed");
  });
});
