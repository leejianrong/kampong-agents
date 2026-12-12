import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import {
  createAgentRun,
  createComponentDispatcher,
  createFirstPartyRegistry,
  InProcessModuleRunner,
  SqliteStateStore,
  type ModelClient,
  type StateStore,
  type RunState,
} from "@kampong/engine";
import { parseSpec } from "@kampong/spec";
import { runMigrations } from "../../../src/db/migrate.js";
import { createDbClient, type DbClient } from "../../../src/db/client.js";
import { createServer } from "../../../src/server.js";
import { workspaces } from "../../../src/db/schema.js";
// @ts-expect-error plain .mjs fakes shared with the e2e suite; no type declarations
import { fakeFetch, requests } from "../../../../../e2e/fixtures/market-etl-network.mjs";
// @ts-expect-error plain .mjs fake model shared with the e2e suite; no type declarations
import { fakeModel } from "../../../../../e2e/fixtures/market-etl-model.mjs";

// KAM-203 (ADR-0027, ADR-0056): the hosted server runs version 1.1 specs with the same result as the local
// engine. Each case runs the market-etl template twice against the same offline fakes: once in-process with
// the engine (what `kampong run` does) and once through the hosted routes, then compares the outcome (status,
// final output, step trace) and every request made. Skips without DATABASE_URL.

const DATABASE_URL = process.env["DATABASE_URL"];

const SECRETS = {
  ALPHAVANTAGE_API_KEY: "parity-alpha-vantage-key",
  SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
  SUPABASE_KEY: "parity-supabase-key",
  SLACK_BOT_TOKEN: "xoxb-parity-slack-token",
};

const TEMPLATE = readFileSync(
  fileURLToPath(new URL("../../../../cli/templates/market-etl/agent.yaml", import.meta.url)),
  "utf8",
);

interface Seen {
  service: string;
  method: string;
  url: string;
  body?: string;
}
const log = (): Seen[] =>
  (requests as Seen[]).map(({ service, method, url, body }) => ({ service, method, url, body }));

const outcome = (state: RunState) => ({
  status: state.status,
  output: state.finalOutput,
  skipped: state.skipped,
  error: state.error,
  trace: state.trace,
});

describe.skipIf(!DATABASE_URL)(
  "Hosted server runs spec 1.1 like the local engine (KAM-203)",
  () => {
    let db: DbClient;
    let pool: Pool;
    let app: FastifyInstance;
    const createdWorkspaceIds: string[] = [];

    beforeAll(async () => {
      if (!DATABASE_URL) return;
      await runMigrations(DATABASE_URL);
      ({ db, pool } = createDbClient(DATABASE_URL));
      process.env["BETTER_AUTH_SECRET"] = "integration-test-secret-not-for-prod-0123456789";
      process.env["BETTER_AUTH_URL"] = "http://localhost:3000";
      delete process.env["GITHUB_CLIENT_ID"];
      delete process.env["GITHUB_CLIENT_SECRET"];
      app = createServer({
        db,
        run: {
          createModel: () => fakeModel as ModelClient,
          fetchImpl: fakeFetch,
          env: SECRETS,
        },
      });
      await app.ready();
    });

    afterAll(async () => {
      if (!DATABASE_URL) return;
      for (const id of createdWorkspaceIds) {
        await db.delete(workspaces).where(eq(workspaces.id, id));
      }
      await app?.close();
      await pool?.end();
    });

    async function newUserWithWorkspace(): Promise<{ cookie: string }> {
      const signUp = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        payload: {
          email: `parity-${randomUUID()}@example.com`,
          password: "correct-horse-battery-staple",
          name: "T",
        },
      });
      const setCookie = signUp.headers["set-cookie"];
      const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)!.split(";")[0]!;
      const create = await app.inject({
        method: "POST",
        url: "/api/auth/organization/create",
        headers: { cookie, origin: "http://localhost:3000" },
        payload: { name: "WS", slug: `ws-${randomUUID()}` },
      });
      createdWorkspaceIds.push(create.json().id);
      return { cookie };
    }

    async function hostedRun(
      cookie: string,
      source: string,
      vars?: Record<string, unknown>,
      input = "",
    ): Promise<RunState> {
      const created = await app.inject({
        method: "POST",
        url: "/api/specs",
        headers: { cookie },
        payload: { name: "parity", source },
      });
      expect(created.statusCode).toBe(201);
      const start = await app.inject({
        method: "POST",
        url: `/api/specs/${created.json().id}/runs`,
        headers: { cookie },
        payload: { input, ...(vars ? { vars } : {}) },
      });
      expect(start.statusCode, start.body).toBe(201);
      const runId = start.json().id;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const res = await app.inject({
          method: "GET",
          url: `/api/runs/${runId}`,
          headers: { cookie },
        });
        const state = res.json().state as RunState;
        if (state.status !== "running") return state;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("run did not finish in time");
    }

    async function localRun(
      source: string,
      vars?: Record<string, unknown>,
      extra: { input?: string; state?: StateStore } = {},
    ): Promise<RunState> {
      const parsed = parseSpec(source);
      expect(parsed.success, JSON.stringify(parsed.errors)).toBe(true);
      const registry = createFirstPartyRegistry();
      return createAgentRun(parsed.spec!, {
        env: SECRETS,
        fetchImpl: fakeFetch,
        model: fakeModel as ModelClient,
        components: createComponentDispatcher({
          registry,
          runner: new InProcessModuleRunner(registry),
        }),
        ...(vars ? { vars } : {}),
        ...(extra.state ? { state: extra.state } : {}),
      }).start(extra.input ?? "");
    }

    const cases: { name: string; vars?: Record<string, unknown>; alerts: number }[] = [
      {
        name: "default threshold: AAPL alerts, NVDA does not, MSFT is rate-limited",
        vars: { symbols: ["AAPL", "MSFT", "NVDA"] },
        alerts: 1,
      },
      {
        name: "a threshold nothing reaches: rows are written and nothing is posted",
        vars: { symbols: ["AAPL", "NVDA"], threshold: 50 },
        alerts: 0,
      },
    ];

    for (const c of cases) {
      it(`market-etl, ${c.name}: same result, same requests`, async () => {
        const { cookie } = await newUserWithWorkspace();

        requests.length = 0;
        const local = await localRun(TEMPLATE, c.vars);
        const localLog = log();
        expect(local.status, local.error).toBe("completed");

        requests.length = 0;
        const hosted = await hostedRun(cookie, TEMPLATE, c.vars);
        const hostedLog = log();

        expect(outcome(hosted)).toEqual(JSON.parse(JSON.stringify(outcome(local))));
        expect(hostedLog).toEqual(localLog);
        expect(hostedLog.filter((r) => r.service === "slack")).toHaveLength(c.alerts);
      }, 30_000);
    }

    it("a var override the engine rejects fails the hosted run visibly, as it does locally", async () => {
      const { cookie } = await newUserWithWorkspace();
      const hosted = await hostedRun(cookie, TEMPLATE, { threshold: "not a number" });
      expect(hosted.status).toBe("failed");
      expect(hosted.error).toMatch(/vars\.threshold/);
    });

    // The hosted server runs `schedule` triggers (src/run/scheduler.ts) but not `poll` (KAM-81). What it cannot
    // run is refused up front, by name, never started and then silently skipped or failed partway.
    const spec11 = (trigger: string, step = "") => `version: "1.1"
agent:
  id: unsupported
  name: "U"
  role: "r"
  goal: "g"
${trigger}  workflow:
    - step: shape
      type: transform
      set:
        value: "1"
${step}`;
    const DEDUPE_STEP = `    - step: once
      type: dedupe
      once: { key: "input", ttl: "24h" }
`;

    async function createSpec(cookie: string, source: string): Promise<string> {
      const created = await app.inject({
        method: "POST",
        url: "/api/specs",
        headers: { cookie },
        payload: { name: "unsupported", source },
      });
      expect(created.statusCode, created.body).toBe(201);
      return created.json().id;
    }

    it("a dedupe step gives the same result on hosted (Postgres) as locally (SQLite): first run goes on, a repeat ends early, a new key goes on", async () => {
      const source = spec11("", DEDUPE_STEP);
      const inputs = ["order-1", "order-1", "order-2"];

      const store = new SqliteStateStore({ path: ":memory:" });
      const local: RunState[] = [];
      for (const input of inputs)
        local.push(await localRun(source, undefined, { input, state: store }));
      await store.close();

      const { cookie } = await newUserWithWorkspace();
      const hosted: RunState[] = [];
      for (const input of inputs) hosted.push(await hostedRun(cookie, source, undefined, input));

      expect(local.map((r) => r.status)).toEqual(["completed", "completed", "completed"]);
      expect(local[1]!.skipped).toBeDefined();
      expect(local[0]!.skipped).toBeUndefined();
      expect(local[2]!.skipped).toBeUndefined();
      expect(hosted.map(outcome)).toEqual(
        JSON.parse(JSON.stringify(local.map(outcome))) as ReturnType<typeof outcome>[],
      );
    }, 30_000);

    it("dedupe keys are per workspace: another workspace's first run with the same key is not a repeat", async () => {
      const source = spec11("", DEDUPE_STEP);
      const a = await newUserWithWorkspace();
      const b = await newUserWithWorkspace();
      expect((await hostedRun(a.cookie, source, undefined, "same")).skipped).toBeUndefined();
      expect((await hostedRun(a.cookie, source, undefined, "same")).skipped).toBeDefined();
      expect((await hostedRun(b.cookie, source, undefined, "same")).skipped).toBeUndefined();
    }, 30_000);

    it("refuses a spec that asks the model but names none, with a 422 on deploy and on a run (KAM-351)", async () => {
      const { cookie } = await newUserWithWorkspace();
      const id = await createSpec(
        cookie,
        'version: "1.1"\nagent:\n  id: nomodel\n  name: N\n  role: r\n  goal: g\n  workflow:\n    - step: s\n      action: summarise\n',
      );
      const deploy = await app.inject({
        method: "PUT",
        url: `/api/specs/${id}/deployment`,
        headers: { cookie },
      });
      expect(deploy.statusCode).toBe(422);
      expect(deploy.json().error).toMatch(/agent\.model/);
      const run = await app.inject({
        method: "POST",
        url: `/api/specs/${id}/runs`,
        headers: { cookie },
        payload: { input: "" },
      });
      expect(run.statusCode).toBe(422);
      expect(run.json().error).toMatch(/agent\.model/);
    }, 30_000);

    it("deploys a schedule trigger, and still refuses a poll trigger until connector secrets exist (KAM-81)", async () => {
      const { cookie } = await newUserWithWorkspace();
      const schedule = await createSpec(
        cookie,
        spec11("  trigger:\n    type: schedule\n    every: 6h\n"),
      );
      const deployed = await app.inject({
        method: "PUT",
        url: `/api/specs/${schedule}/deployment`,
        headers: { cookie },
      });
      expect(deployed.statusCode).toBe(200);

      const poll = await createSpec(
        cookie,
        spec11(
          "  trigger:\n    type: poll\n    every: 5m\n    use: kampong/github@1.0.0\n    op: list_issues\n    dedupe: unique\n    id: id\n",
        ),
      );
      const refused = await app.inject({
        method: "PUT",
        url: `/api/specs/${poll}/deployment`,
        headers: { cookie },
      });
      expect(refused.statusCode).toBe(422);
      expect(refused.json().error).toMatch(
        /`poll` trigger is not available on the hosted server yet/,
      );
      // A manual run of the same spec is a normal run and still works.
      const run = await app.inject({
        method: "POST",
        url: `/api/specs/${poll}/runs`,
        headers: { cookie },
        payload: { input: "" },
      });
      expect(run.statusCode).toBe(201);
    });

    it("rejects a `vars` that is not an object with 400", async () => {
      const { cookie } = await newUserWithWorkspace();
      const created = await app.inject({
        method: "POST",
        url: "/api/specs",
        headers: { cookie },
        payload: { name: "parity", source: TEMPLATE },
      });
      const res = await app.inject({
        method: "POST",
        url: `/api/specs/${created.json().id}/runs`,
        headers: { cookie },
        payload: { input: "", vars: ["symbols"] },
      });
      expect(res.statusCode).toBe(400);
    });
  },
);

// A tenant's spec must not be able to read the server's own environment (database URL, BYOK root key).
describe.skipIf(!DATABASE_URL)(
  "Hosted runs do not expose the server's environment (KAM-203)",
  () => {
    let db: DbClient;
    let pool: Pool;
    let app: FastifyInstance;
    const createdWorkspaceIds: string[] = [];

    beforeAll(async () => {
      if (!DATABASE_URL) return;
      await runMigrations(DATABASE_URL);
      ({ db, pool } = createDbClient(DATABASE_URL));
      process.env["BETTER_AUTH_SECRET"] = "integration-test-secret-not-for-prod-0123456789";
      process.env["BETTER_AUTH_URL"] = "http://localhost:3000";
      process.env["KAM203_SERVER_ONLY_SECRET"] = "server-only-value";
      app = createServer({
        db,
        run: { createModel: () => fakeModel as ModelClient },
      });
      await app.ready();
    });

    afterAll(async () => {
      if (!DATABASE_URL) return;
      delete process.env["KAM203_SERVER_ONLY_SECRET"];
      for (const id of createdWorkspaceIds) {
        await db.delete(workspaces).where(eq(workspaces.id, id));
      }
      await app?.close();
      await pool?.end();
    });

    it("a var defaulting to ${SERVER_ENV} fails the run as unset instead of reading the server's value", async () => {
      const signUp = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        payload: {
          email: `env-${randomUUID()}@example.com`,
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
      const source = `version: "1.1"
vars:
  leak:
    type: string
    default: "\${KAM203_SERVER_ONLY_SECRET}"
agent:
  id: leak
  name: "Leak"
  role: "r"
  goal: "g"
  workflow:
    - step: copy
      type: transform
      set:
        value: "vars.leak"
`;
      const created = await app.inject({
        method: "POST",
        url: "/api/specs",
        headers: { cookie },
        payload: { name: "leak", source },
      });
      expect(created.statusCode, created.body).toBe(201);
      const start = await app.inject({
        method: "POST",
        url: `/api/specs/${created.json().id}/runs`,
        headers: { cookie },
        payload: { input: "" },
      });
      const runId = start.json().id;
      let state: RunState | undefined;
      for (let i = 0; i < 200; i++) {
        const res = await app.inject({
          method: "GET",
          url: `/api/runs/${runId}`,
          headers: { cookie },
        });
        state = res.json().state as RunState;
        if (state.status !== "running") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(state?.status).toBe("failed");
      expect(state?.error).toMatch(/KAM203_SERVER_ONLY_SECRET is not set/);
      expect(JSON.stringify(state)).not.toContain("server-only-value");
    });
  },
);
