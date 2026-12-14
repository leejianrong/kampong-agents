import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { EXIT_EXECUTION_FAILURE, EXIT_SUCCESS, runCli } from "../../src/cli.js";
import { createDevServer } from "../../src/server.js";
import { capture, capturePipedStdin } from "../unit/test-helpers.js";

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

describe("kampong questions / kampong answer", () => {
  let dir: string;
  let app: FastifyInstance;
  let url: string;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "kampong-ask-cli-"));
    const specPath = join(dir, "agent.yaml");
    writeFileSync(specPath, SOURCE);
    app = createDevServer({ specPath, layoutPath: join(dir, "layout.json") });
    await app.listen({ port: 0, host: "127.0.0.1" });
    url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists a waiting question and answers it from stdin, so a coding agent can drive a run", async () => {
    const empty = capture();
    expect(await runCli(["questions", "--url", url], empty.io)).toBe(EXIT_SUCCESS);
    expect(empty.out.join("\n")).toContain("Nothing is waiting");

    const start = await fetch(`${url}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "go" }),
    });
    const id = ((await start.json()) as { id: string }).id;

    const listed = await until(async () => {
      const c = capture();
      await runCli(["questions", "--url", url, "--json"], c.io);
      const rows = JSON.parse(c.out.join("")) as { runId: string }[];
      return rows.length > 0 ? rows : undefined;
    });
    expect(listed[0]!.runId).toBe(id);
    const human = capture();
    await runCli(["questions", "--url", url], human.io);
    expect(human.out.join("\n")).toContain("name a colour");

    const piped = capturePipedStdin("green\n");
    expect(await runCli(["answer", id, "--url", url], piped.io)).toBe(EXIT_SUCCESS);

    const done = await until(async () => {
      const res = await fetch(`${url}/api/runs/${id}`);
      const s = ((await res.json()) as { state: { status: string } }).state;
      return s.status === "completed" ? s : undefined;
    });
    expect(JSON.stringify(done)).toContain("green");

    const again = capture();
    expect(await runCli(["answer", id, "--text", "blue", "--url", url], again.io)).toBe(
      EXIT_EXECUTION_FAILURE,
    );
    expect(again.err.join("\n")).toContain("no question waiting");
  });

  it("says plainly when the server cannot be reached", async () => {
    const c = capture();
    expect(await runCli(["answer", "x", "--text", "y", "--url", "http://127.0.0.1:1"], c.io)).toBe(
      EXIT_EXECUTION_FAILURE,
    );
    expect(c.err.join("\n")).toContain("could not reach");
  });
});
