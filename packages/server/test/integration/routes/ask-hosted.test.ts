import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { runMigrations } from "../../../src/db/migrate.js";
import { createDbClient, type DbClient } from "../../../src/db/client.js";
import { createServer } from "../../../src/server.js";
import { workspaces } from "../../../src/db/schema.js";

// ADR-0069 / KAM-367: a model step on the `ask` provider waits on the hosted server for a workspace member to
// answer it in the canvas. Against a real Postgres; skips without DATABASE_URL and runs in CI.

const DATABASE_URL = process.env["DATABASE_URL"];

const SPEC = `version: "1.1"
agent:
  id: asker
  name: "Asker"
  role: "r"
  goal: "g"
  model:
    provider: ask
    name: person
  workflow:
    - step: first
      action: name a colour
`;

describe.skipIf(!DATABASE_URL)("ask model provider on the hosted server (KAM-367)", () => {
  let db: DbClient;
  let pool: Pool;
  const apps: FastifyInstance[] = [];
  const createdWorkspaceIds: string[] = [];

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    await runMigrations(DATABASE_URL);
    ({ db, pool } = createDbClient(DATABASE_URL));
    process.env["BETTER_AUTH_SECRET"] = "integration-test-secret-not-for-prod-0123456789";
    process.env["BETTER_AUTH_URL"] = "http://localhost:3000";
    process.env["BYOK_ROOT_KEY"] ??= Buffer.alloc(32, 7).toString("base64");
  });

  afterAll(async () => {
    if (!DATABASE_URL) return;
    for (const id of createdWorkspaceIds) {
      await db.delete(workspaces).where(eq(workspaces.id, id));
    }
    for (const app of apps) await app.close();
    await pool?.end();
  });

  async function setup(run: { askTimeoutMs?: number; limits?: { maxConcurrent?: number } } = {}) {
    const app = createServer({ db, run: { askPollMs: 25, ...run } });
    await app.ready();
    apps.push(app);
    const signUp = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      payload: {
        email: `ask-${randomUUID()}@example.com`,
        password: "correct-horse-battery-staple",
        name: "T",
      },
    });
    const setCookie = signUp.headers["set-cookie"];
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)!.split(";")[0]!;
    const org = await app.inject({
      method: "POST",
      url: "/api/auth/organization/create",
      headers: { cookie, origin: "http://localhost:3000" },
      payload: { name: "WS", slug: `ws-${randomUUID()}` },
    });
    createdWorkspaceIds.push(org.json().id);
    const created = await app.inject({
      method: "POST",
      url: "/api/specs",
      headers: { cookie },
      payload: { name: "asker", source: SPEC },
    });
    const specId = created.json().id as string;
    const start = () =>
      app.inject({
        method: "POST",
        url: `/api/specs/${specId}/runs`,
        headers: { cookie },
        payload: { input: "go" },
      });
    return { app, cookie, start };
  }

  async function until<T>(read: () => Promise<T | undefined>, ms = 10_000): Promise<T> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const value = await read();
      if (value !== undefined) return value;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("timed out");
  }

  it("parks the model step, takes the answer from a member, and completes the run", async () => {
    const { app, cookie, start } = await setup({ limits: { maxConcurrent: 1 } });
    const started = await start();
    expect(started.statusCode, started.body).toBe(201);
    const id = started.json().id as string;

    // A run waiting for a person holds no concurrency slot: a second one may start.
    const waiting = await until(async () => {
      const res = await app.inject({
        method: "GET",
        url: `/api/runs/${id}/question`,
        headers: { cookie },
      });
      return res.json().question ?? undefined;
    });
    expect(waiting.prompt).toContain("name a colour");
    const second = await start();
    expect(second.statusCode, second.body).toBe(201);

    const empty = await app.inject({
      method: "POST",
      url: `/api/runs/${id}/answer`,
      headers: { cookie },
      payload: { answer: " " },
    });
    expect(empty.statusCode).toBe(400);
    const answered = await app.inject({
      method: "POST",
      url: `/api/runs/${id}/answer`,
      headers: { cookie },
      payload: { answer: "green" },
    });
    expect(answered.json()).toEqual({ success: true });

    const state = await until(async () => {
      const res = await app.inject({ method: "GET", url: `/api/runs/${id}`, headers: { cookie } });
      const s = res.json().state as { status: string };
      return s.status === "completed" ? s : undefined;
    });
    expect(JSON.stringify(state)).toContain("green");

    const again = await app.inject({
      method: "POST",
      url: `/api/runs/${id}/answer`,
      headers: { cookie },
      payload: { answer: "blue" },
    });
    expect(again.statusCode).toBe(409);

    // Let the second run finish too, so nothing keeps polling after the test.
    const secondId = second.json().id as string;
    await until(async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/runs/${secondId}/answer`,
        headers: { cookie },
        payload: { answer: "red" },
      });
      return res.statusCode === 200 ? true : undefined;
    });
    await until(async () => {
      const res = await app.inject({
        method: "GET",
        url: `/api/runs/${secondId}`,
        headers: { cookie },
      });
      return res.json().state.status === "completed" ? true : undefined;
    });
  }, 30_000);

  it("fails the run visibly when nobody answers in time", async () => {
    const { app, cookie, start } = await setup({ askTimeoutMs: 300 });
    const id = (await start()).json().id as string;
    const state = await until(async () => {
      const res = await app.inject({ method: "GET", url: `/api/runs/${id}`, headers: { cookie } });
      const s = res.json().state as { status: string; error?: string };
      return s.status === "failed" ? s : undefined;
    });
    expect(state.error).toMatch(/Nobody answered/);
  }, 30_000);
});
