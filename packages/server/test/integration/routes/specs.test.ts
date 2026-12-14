import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { runMigrations } from "../../../src/db/migrate.js";
import { createDbClient, type DbClient } from "../../../src/db/client.js";
import { createServer } from "../../../src/server.js";
import { workspaces } from "../../../src/db/schema.js";

// KAN-1227 (ADR-0014/ADR-0015/ADR-0019): the authenticated, workspace-scoped
// spec-CRUD routes (src/routes/specs.ts) exercised end to end through the
// server's own Fastify `inject()` against a real Postgres -- Better Auth
// sign-up/org-create for a real session cookie, then the /api/specs surface
// under it, with RLS doing the tenant isolation. Follows the same
// skip-without-DATABASE_URL pattern as the sibling db/* integration suites.
//
// To run this locally (mirrors those suites' instructions, but note the
// non-superuser role KAN-1388/CI also uses -- a superuser bypasses FORCE RLS
// and makes the isolation assertions below vacuous):
//   docker run --rm -d --name kampong-pg-test -p 15433:5432 \
//     -e POSTGRES_PASSWORD=postgres postgres:18
//   docker exec kampong-pg-test psql -U postgres \
//     -c "CREATE ROLE app_test LOGIN PASSWORD 'app_test' NOSUPERUSER NOBYPASSRLS;" \
//     -c "CREATE DATABASE kampong_test OWNER app_test;"
//   DATABASE_URL=postgres://app_test:app_test@localhost:15433/kampong_test \
//     npm run test:integration --workspace=packages/server
//   docker stop kampong-pg-test

const DATABASE_URL = process.env["DATABASE_URL"];

const VALID_SPEC = `version: "1.0"
agent:
  id: greeter
  name: "Greeter"
  role: "Front desk"
  goal: "Greet visitors."
  workflow:
    - step: greet
      action: say_hello
`;

describe.skipIf(!DATABASE_URL)("Authenticated spec-CRUD routes against a real Postgres", () => {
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

    app = createServer({ db });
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

  function uniqueEmail(): string {
    return `spec-routes-${randomUUID()}@example.com`;
  }

  /**
   * Signs up a fresh user and creates a workspace through Better Auth's own
   * endpoints -- org-create sets the new workspace active on the session, so
   * the returned cookie is already scoped to it for the /api/specs routes.
   */
  async function newUserWithWorkspace(): Promise<{
    cookie: string;
    userId: string;
    workspaceId: string;
  }> {
    const signUp = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      payload: { email: uniqueEmail(), password: "correct-horse-battery-staple", name: "T" },
    });
    const setCookie = signUp.headers["set-cookie"];
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    if (!cookieHeader) throw new Error("sign-up did not issue a session cookie");
    const cookie = cookieHeader.split(";")[0]!;
    const userId = signUp.json().user.id;

    const create = await app.inject({
      method: "POST",
      url: "/api/auth/organization/create",
      headers: { cookie, origin: "http://localhost:3000" },
      payload: { name: "WS", slug: `ws-${randomUUID()}` },
    });
    expect(create.statusCode).toBe(200);
    const workspaceId = create.json().id;
    createdWorkspaceIds.push(workspaceId);
    return { cookie, userId, workspaceId };
  }

  async function createSpec(cookie: string, name: string, source = VALID_SPEC) {
    return app.inject({
      method: "POST",
      url: "/api/specs",
      headers: { cookie },
      payload: { name, source },
    });
  }

  describe("authentication gate", () => {
    it("rejects an unauthenticated request with 401, not a silent empty result", async () => {
      const response = await app.inject({ method: "GET", url: "/api/specs" });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ success: false, error: expect.stringMatching(/auth/i) });
    });

    it("rejects a session with no active workspace with 403", async () => {
      // Sign up but do NOT create/select a workspace -- activeOrganizationId
      // stays null, so there is nothing to scope to.
      const signUp = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        payload: { email: uniqueEmail(), password: "correct-horse-battery-staple", name: "T" },
      });
      const setCookie = signUp.headers["set-cookie"];
      const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)!.split(";")[0]!;

      const response = await app.inject({ method: "GET", url: "/api/specs", headers: { cookie } });
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toMatch(/active workspace/i);
    });
  });

  describe("CRUD within a workspace", () => {
    it("creates, lists, reads, and patches a spec", async () => {
      const { cookie } = await newUserWithWorkspace();

      const created = await createSpec(cookie, "greeter");
      expect(created.statusCode).toBe(201);
      const specId = created.json().id;
      expect(specId).toMatch(/^[0-9a-f]{8}-/i);

      const list = await app.inject({ method: "GET", url: "/api/specs", headers: { cookie } });
      expect(list.statusCode).toBe(200);
      expect(list.json().specs).toEqual([{ id: specId, name: "greeter" }]);

      const read = await app.inject({
        method: "GET",
        url: `/api/specs/${specId}`,
        headers: { cookie },
      });
      expect(read.statusCode).toBe(200);
      expect(read.json().success).toBe(true);
      expect(read.json().source).toBe(VALID_SPEC);

      const patched = await app.inject({
        method: "PUT",
        url: `/api/specs/${specId}`,
        headers: { cookie },
        payload: { ops: [{ op: "set", path: ["agent", "goal"], value: "Greet everyone." }] },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json().success).toBe(true);

      const reread = await app.inject({
        method: "GET",
        url: `/api/specs/${specId}`,
        headers: { cookie },
      });
      expect(reread.json().source).toContain("Greet everyone.");
      // KAM-183: the load carries the row's version, the token every write returns, for Undo's stale guard.
      expect(reread.json().revision).toBe(patched.json().revision);
    });

    it("rejects creating a spec with invalid YAML source (422), persisting nothing", async () => {
      const { cookie } = await newUserWithWorkspace();
      const bad = await createSpec(cookie, "broken", "version: 1.0\nagent: {}\n");
      expect(bad.statusCode).toBe(422);
      expect(bad.json().success).toBe(false);
      expect(Array.isArray(bad.json().errors)).toBe(true);

      const list = await app.inject({ method: "GET", url: "/api/specs", headers: { cookie } });
      expect(list.json().specs).toEqual([]);
    });

    it("stores a new workflow with no steps yet and opens it as unfinished, but never runs it (KAM-227)", async () => {
      const { cookie } = await newUserWithWorkspace();
      const empty = VALID_SPEC.replace(/ {2}workflow:[\s\S]*$/, "  workflow: []\n");
      expect(empty).toContain("workflow: []");
      const created = await createSpec(cookie, "empty", empty);
      expect(created.statusCode, created.body).toBe(201);
      const id = created.json().id as string;

      const loaded = await app.inject({
        method: "GET",
        url: `/api/specs/${id}`,
        headers: { cookie },
      });
      expect(loaded.statusCode).toBe(200);
      expect(loaded.json().source).toBe(empty);

      const run = await app.inject({
        method: "POST",
        url: `/api/specs/${id}/runs`,
        headers: { cookie },
        payload: { input: "go" },
      });
      expect(run.statusCode).toBe(422);
    });

    it("rejects an invalid patch with 422 without bumping the stored spec", async () => {
      const { cookie } = await newUserWithWorkspace();
      const specId = (await createSpec(cookie, "greeter")).json().id;

      const bad = await app.inject({
        method: "PUT",
        url: `/api/specs/${specId}`,
        headers: { cookie },
        payload: { ops: [{ op: "set", path: ["agent", "id"], value: "" }] },
      });
      expect(bad.statusCode).toBe(422);

      const read = await app.inject({
        method: "GET",
        url: `/api/specs/${specId}`,
        headers: { cookie },
      });
      expect(read.json().source).toBe(VALID_SPEC);
    });

    // KAM-186 (ADR-0061): a dragged node is pinned in the layouts table and kept across a reload.
    it("PUT /api/specs/:id/layout pins a dragged node, and a reload keeps it", async () => {
      const { cookie } = await newUserWithWorkspace();
      const specId = (await createSpec(cookie, "greeter")).json().id;
      const get = () =>
        app.inject({ method: "GET", url: `/api/specs/${specId}`, headers: { cookie } });
      const before = (await get()).json().layout;

      const pinned = await app.inject({
        method: "PUT",
        url: `/api/specs/${specId}/layout`,
        headers: { cookie },
        payload: { positions: { "workflow:greet": { x: 640, y: 222 } } },
      });
      expect(pinned.statusCode).toBe(200);
      expect(pinned.json().layout["workflow:greet"]).toEqual({ x: 640, y: 222, pinned: true });

      const after = (await get()).json().layout;
      expect(after["workflow:greet"]).toEqual({ x: 640, y: 222, pinned: true });
      expect(after["agent:greeter"]).toEqual(before["agent:greeter"]);

      const bad = await app.inject({
        method: "PUT",
        url: `/api/specs/${specId}/layout`,
        headers: { cookie },
        payload: { positions: "nope" },
      });
      expect(bad.statusCode).toBe(400);
      const missing = await app.inject({
        method: "PUT",
        url: `/api/specs/${randomUUID()}/layout`,
        headers: { cookie },
        payload: { positions: {} },
      });
      expect(missing.statusCode).toBe(404);
    });

    // KAM-170 (ADR-0055): step operations, the refusal shapes and the revision token on the hosted route.
    describe("step operations", () => {
      const put = (cookie: string, specId: string, payload: unknown) =>
        app.inject({
          method: "PUT",
          url: `/api/specs/${specId}`,
          headers: { cookie },
          payload: payload as object,
        });

      it("renames a step: 200 with the revision and the changes, the stored source rewritten", async () => {
        const { cookie } = await newUserWithWorkspace();
        const specId = (await createSpec(cookie, "greeter")).json().id;

        const renamed = await put(cookie, specId, {
          ops: [{ op: "step.rename", step: "greet", to: "hello" }],
        });
        expect(renamed.statusCode).toBe(200);
        expect(renamed.json().revision).toBe("2");
        expect(renamed.json().changes.renamed).toEqual([
          { kind: "step", from: "greet", to: "hello" },
        ]);
        const read = await app.inject({
          method: "GET",
          url: `/api/specs/${specId}`,
          headers: { cookie },
        });
        expect(read.json().source).toBe(VALID_SPEC.replace("step: greet", "step: hello"));
      });

      it("refuses a delete that would leave a read dangling: 422 with the references", async () => {
        const { cookie } = await newUserWithWorkspace();
        const source = `version: "1.1"
agent:
  id: greeter
  name: "Greeter"
  role: "Front desk"
  goal: "Greet visitors."
  workflow:
    - step: greet
      action: say_hello
    - step: again
      action: "{{ greet.text }} again"
`;
        const specId = (await createSpec(cookie, "g11", source)).json().id;
        const refused = await put(cookie, specId, { ops: [{ op: "step.remove", step: "greet" }] });
        expect(refused.statusCode).toBe(422);
        const error = refused.json().errors[0];
        expect(error.code).toBe("has_references");
        expect(error.references[0]).toMatchObject({ kind: "template", line: 11 });
        expect(refused.json().revision).toBe("1");
      });

      it("answers 409 for a stale baseRevision and applies the current one", async () => {
        const { cookie } = await newUserWithWorkspace();
        const specId = (await createSpec(cookie, "greeter")).json().id;
        const goal = (value: string) => ({ ops: [{ op: "set", path: ["agent", "goal"], value }] });

        expect((await put(cookie, specId, { ...goal("One"), baseRevision: "1" })).statusCode).toBe(
          200,
        );
        const stale = await put(cookie, specId, { ...goal("Two"), baseRevision: "1" });
        expect(stale.statusCode).toBe(409);
        expect(stale.json()).toMatchObject({ success: false, revision: "2" });
        expect(
          (await put(cookie, specId, { ...goal("Three"), baseRevision: "2" })).statusCode,
        ).toBe(200);
      });

      it("serialises two concurrent saves instead of losing one (the row is read FOR UPDATE)", async () => {
        const { cookie } = await newUserWithWorkspace();
        const specId = (await createSpec(cookie, "greeter")).json().id;

        const [a, b] = await Promise.all([
          put(cookie, specId, { ops: [{ op: "set", path: ["agent", "goal"], value: "From A" }] }),
          put(cookie, specId, { ops: [{ op: "set", path: ["agent", "role"], value: "From B" }] }),
        ]);
        expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
        expect([a.json().revision, b.json().revision].sort()).toEqual(["2", "3"]);
        const read = await app.inject({
          method: "GET",
          url: `/api/specs/${specId}`,
          headers: { cookie },
        });
        expect(read.json().source).toContain("From A");
        expect(read.json().source).toContain("From B");
      });
    });

    // KAM-207 (ADR-0054): import replaces the stored text; the text read back is the text exported.
    describe("import", () => {
      const putSource = (cookie: string, specId: string, payload: unknown) =>
        app.inject({
          method: "PUT",
          url: `/api/specs/${specId}/source`,
          headers: { cookie },
          payload: payload as object,
        });
      const NEW_SOURCE = VALID_SPEC.replace("Greet visitors.", "Greet visitors warmly, always.");

      it("replaces the stored text byte for byte, and import(export) changes nothing", async () => {
        const { cookie } = await newUserWithWorkspace();
        const specId = (await createSpec(cookie, "greeter")).json().id;

        const imported = await putSource(cookie, specId, { source: NEW_SOURCE });
        expect(imported.statusCode).toBe(200);
        expect(imported.json()).toMatchObject({ success: true, revision: "2" });
        const read = await app.inject({
          method: "GET",
          url: `/api/specs/${specId}`,
          headers: { cookie },
        });
        expect(read.json().source).toBe(NEW_SOURCE);

        const again = await putSource(cookie, specId, { source: read.json().source });
        expect(again.json().revision).toBe("2");
      });

      it("refuses an invalid file with line numbers and a stale revision with 409, writing nothing", async () => {
        const { cookie } = await newUserWithWorkspace();
        const specId = (await createSpec(cookie, "greeter")).json().id;

        const bad = await putSource(cookie, specId, {
          source: VALID_SPEC.replace("id: greeter", "id: [unclosed"),
        });
        expect(bad.statusCode).toBe(422);
        expect(bad.json().errors[0].line).toBeGreaterThan(0);
        expect((await putSource(cookie, specId, {})).statusCode).toBe(400);

        await putSource(cookie, specId, { source: NEW_SOURCE });
        const stale = await putSource(cookie, specId, { source: VALID_SPEC, baseRevision: "1" });
        expect(stale.statusCode).toBe(409);
        const read = await app.inject({
          method: "GET",
          url: `/api/specs/${specId}`,
          headers: { cookie },
        });
        expect(read.json().source).toBe(NEW_SOURCE);
      });
    });

    it("returns 404 for a spec id that does not exist in the workspace", async () => {
      const { cookie } = await newUserWithWorkspace();
      const response = await app.inject({
        method: "GET",
        url: `/api/specs/${randomUUID()}`,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(404);
    });
  });

  // KAM-351: this server has no injected model client, so a spec that asks the model but names none (VALID_SPEC)
  // must be a 422 the author can act on, at deploy and on a run, not a 500 from the model client.
  describe("a spec with no agent.model that asks the model", () => {
    it("is refused with a 422 on deploy and on a run", async () => {
      const { cookie } = await newUserWithWorkspace();
      const id = (await createSpec(cookie, "nomodel")).json().id;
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
    });
  });

  describe("cross-tenant isolation (RLS)", () => {
    it("one workspace cannot read, list, or patch another workspace's spec", async () => {
      const a = await newUserWithWorkspace();
      const b = await newUserWithWorkspace();

      const specId = (await createSpec(a.cookie, "a-secret")).json().id;

      // B lists: A's spec is invisible.
      const listB = await app.inject({
        method: "GET",
        url: "/api/specs",
        headers: { cookie: b.cookie },
      });
      expect(listB.json().specs).toEqual([]);

      // B reads A's spec id directly: RLS hides it -> 404, not 200.
      const readB = await app.inject({
        method: "GET",
        url: `/api/specs/${specId}`,
        headers: { cookie: b.cookie },
      });
      expect(readB.statusCode).toBe(404);

      // B patches A's spec id: also 404, and A's spec is unchanged.
      const patchB = await app.inject({
        method: "PUT",
        url: `/api/specs/${specId}`,
        headers: { cookie: b.cookie },
        payload: { ops: [{ op: "set", path: ["agent", "goal"], value: "hijacked" }] },
      });
      expect(patchB.statusCode).toBe(404);

      const readA = await app.inject({
        method: "GET",
        url: `/api/specs/${specId}`,
        headers: { cookie: a.cookie },
      });
      expect(readA.json().source).toBe(VALID_SPEC);
    });

    it("a session whose active workspace is one the user does not belong to is rejected (403), even though RLS alone keys only on the id", async () => {
      // ADR-0019's load-bearing check: RLS on specs keys purely on
      // `app.workspace_id`, NOT on membership. Forge exactly that gap by
      // pointing user A's session at workspace B (which A is not a member of)
      // directly in the session row -- the app-layer membership check in
      // resolveWorkspaceContext must still refuse it.
      const a = await newUserWithWorkspace();
      const b = await newUserWithWorkspace();
      const specId = (await createSpec(b.cookie, "b-secret")).json().id;

      await pool.query(`UPDATE "session" SET active_organization_id = $1 WHERE user_id = $2`, [
        b.workspaceId,
        a.userId,
      ]);

      const forged = await app.inject({
        method: "GET",
        url: `/api/specs/${specId}`,
        headers: { cookie: a.cookie },
      });
      expect(forged.statusCode).toBe(403);
      expect(forged.json().error).toMatch(/not a member/i);
    });
  });
});
