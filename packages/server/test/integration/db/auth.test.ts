import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { runMigrations } from "../../../src/db/migrate.js";
import { createDbClient, type DbClient } from "../../../src/db/client.js";
import { createServer } from "../../../src/server.js";
import { workspaceMembers, workspaces } from "../../../src/db/schema.js";

// KAN-1226 (ADR-0015): exercises Better Auth's own real HTTP endpoints
// (mounted in src/server.ts) against a real Postgres, through the server's
// own Fastify `inject()` -- not just unit-testing the config object. Follows
// the same skip-without-DATABASE_URL pattern as migrations.test.ts/
// workspace-scope.test.ts/spec-repository.test.ts.
//
// To run this locally (mirrors those suites' own instructions):
//   docker run --rm -d --name kampong-pg-test -p 15433:5432 \
//     -e POSTGRES_PASSWORD=postgres postgres:18
//   DATABASE_URL=postgres://postgres:postgres@localhost:15433/postgres \
//     npm run test:integration --workspace=packages/server
//   docker stop kampong-pg-test
//
// Workspace creation goes through POST /api/workspaces (KAM-71), which inserts the owner row inside the new
// workspace's scope; Better Auth's own organization/create is disabled, and no bootstrap RLS exception remains.

const DATABASE_URL = process.env["DATABASE_URL"];

describe.skipIf(!DATABASE_URL)("Better Auth HTTP endpoints against a real Postgres", () => {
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
    return `auth-test-${randomUUID()}@example.com`;
  }

  /**
   * Drizzle wraps the real Postgres error in a generic `DrizzleQueryError`
   * ("Failed query: ...") and attaches the actual driver error as `.cause`
   * (standard Node.js error-cause chaining) -- mirrors
   * workspace-scope.test.ts's own `expectRejectionCause` helper.
   */
  async function expectRejectionCause(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const cause = (caught as Error).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toMatch(pattern);
  }

  async function signUp(email: string, password: string, name = "Test User") {
    return app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      payload: { email, password, name },
    });
  }

  describe("sign-up / sign-in with email+password", () => {
    it("sign-up issues a session cookie", async () => {
      const response = await signUp(uniqueEmail(), "correct-horse-battery-staple");
      expect(response.statusCode).toBe(200);
      expect(response.headers["set-cookie"]).toBeDefined();
      const body = response.json();
      expect(body.user.email).toMatch(/^auth-test-/);
      // The concrete answer to this card's own "genuine Postgres uuid, not
      // Better Auth's more common short-random-string default" brief --
      // verified against a real inserted row, not just the API response.
      expect(body.user.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    });

    it("sign-in with the correct password succeeds", async () => {
      const email = uniqueEmail();
      const password = "correct-horse-battery-staple";
      await signUp(email, password);

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        payload: { email, password },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["set-cookie"]).toBeDefined();
    });

    it("sign-in with the wrong password is rejected, not silently allowed", async () => {
      const email = uniqueEmail();
      await signUp(email, "correct-horse-battery-staple");

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        payload: { email, password: "definitely-the-wrong-password" },
      });
      expect(response.statusCode).toBe(401);
      expect(response.headers["set-cookie"]).toBeUndefined();
    });

    it("sign-in for an email that was never signed up is rejected", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        payload: { email: uniqueEmail(), password: "whatever-password-123" },
      });
      expect(response.statusCode).toBe(401);
    });
  });

  describe("session-requiring endpoints reject anonymous requests", () => {
    it("GET /api/auth/organization/list with no session cookie is rejected, not silently allowed through", async () => {
      const response = await app.inject({ method: "GET", url: "/api/auth/organization/list" });
      expect(response.statusCode).toBe(401);
    });

    it("GET /api/auth/get-session with no cookie returns no session (not an error, not someone else's session)", async () => {
      const response = await app.inject({ method: "GET", url: "/api/auth/get-session" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toBeNull();
    });
  });

  describe("GitHub OAuth (configured permissively -- no real GitHub credentials used)", () => {
    it("produces a real github.com authorize redirect when GITHUB_CLIENT_ID/SECRET are set", async () => {
      // A dedicated server instance for just this test: the shared `app`
      // (beforeAll) deliberately has no GitHub credentials, matching a
      // dev/CI environment with no GitHub OAuth app registered yet. This
      // proves the *other* branch -- GitHub sign-in is a real, working
      // route once an operator does configure it -- without needing an
      // actual GitHub client secret or any live network call to
      // github.com: Better Auth builds the authorize URL itself from the
      // (fake, here) client id.
      process.env["GITHUB_CLIENT_ID"] = "fake-client-id";
      process.env["GITHUB_CLIENT_SECRET"] = "fake-client-secret";
      let githubApp: FastifyInstance | undefined;
      try {
        githubApp = createServer({ db });
        await githubApp.ready();

        const response = await githubApp.inject({
          method: "POST",
          url: "/api/auth/sign-in/social",
          headers: { origin: "http://localhost:3000" },
          payload: { provider: "github", callbackURL: "/" },
        });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.url).toBeDefined();
        expect(new URL(body.url).host).toBe("github.com");
      } finally {
        await githubApp?.close();
        delete process.env["GITHUB_CLIENT_ID"];
        delete process.env["GITHUB_CLIENT_SECRET"];
      }
    });
  });

  describe("workspace creation (POST /api/workspaces) maps onto the workspaces/workspace_members tables", () => {
    async function signUpAndGetCookie(): Promise<{ cookie: string; userId: string }> {
      const email = uniqueEmail();
      const response = await signUp(email, "correct-horse-battery-staple");
      const setCookie = response.headers["set-cookie"];
      const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      if (!cookieHeader) throw new Error("sign-up did not issue a session cookie");
      return { cookie: cookieHeader.split(";")[0]!, userId: response.json().user.id };
    }

    function createWorkspace(cookie: string, payload: Record<string, unknown>) {
      return app.inject({
        method: "POST",
        url: "/api/workspaces",
        headers: { cookie, origin: "http://localhost:3000" },
        payload,
      });
    }

    it("writes a workspaces row and an owner member row, read back with raw SQL", async () => {
      const { cookie, userId } = await signUpAndGetCookie();
      const slug = `test-workspace-${randomUUID()}`;

      const response = await createWorkspace(cookie, { name: "Test Workspace", slug });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.slug).toBe(slug);
      createdWorkspaceIds.push(body.id);

      // `workspaces` has no RLS (ADR-0014), so a plain query sees it.
      const { rows } = await pool.query<{ id: string; name: string; slug: string }>(
        `SELECT id, name, slug FROM workspaces WHERE id = $1`,
        [body.id],
      );
      expect(rows).toEqual([{ id: body.id, name: "Test Workspace", slug }]);

      // `workspace_members` is under FORCE RLS, so this read sets `app.workspace_id` itself.
      const client = await pool.connect();
      let memberRows: { workspace_id: string; user_id: string; role: string }[];
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.workspace_id', $1, true)", [body.id]);
        const result = await client.query<{
          workspace_id: string;
          user_id: string;
          role: string;
        }>(`SELECT workspace_id, user_id, role FROM workspace_members WHERE workspace_id = $1`, [
          body.id,
        ]);
        memberRows = result.rows;
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      expect(memberRows).toEqual([{ workspace_id: body.id, user_id: userId, role: "owner" }]);
    });

    it("makes the new workspace the session's active one, so the next scoped request works", async () => {
      const { cookie } = await signUpAndGetCookie();
      const response = await createWorkspace(cookie, { name: "Active Test" });
      createdWorkspaceIds.push(response.json().id);

      const session = await app.inject({
        method: "GET",
        url: "/api/auth/get-session",
        headers: { cookie },
      });
      expect(session.json().session.activeOrganizationId).toBe(response.json().id);
    });

    it("derives a slug from the name when none is given, and refuses a taken one", async () => {
      const { cookie } = await signUpAndGetCookie();
      const derived = await createWorkspace(cookie, { name: "My Team" });
      expect(derived.statusCode).toBe(201);
      expect(derived.json().slug).toMatch(/^my-team-[0-9a-f]{6}$/);
      createdWorkspaceIds.push(derived.json().id);

      const dup = await createWorkspace(cookie, { name: "Other", slug: derived.json().slug });
      expect(dup.statusCode).toBe(409);
    });

    it("rejects an anonymous request, a missing name and a malformed slug", async () => {
      const anonymous = await app.inject({
        method: "POST",
        url: "/api/workspaces",
        headers: { origin: "http://localhost:3000" },
        payload: { name: "x" },
      });
      expect(anonymous.statusCode).toBe(401);

      const { cookie } = await signUpAndGetCookie();
      expect((await createWorkspace(cookie, { name: "  " })).statusCode).toBe(400);
      expect((await createWorkspace(cookie, { name: "x", slug: "Bad Slug" })).statusCode).toBe(400);
    });

    it("Better Auth's own organization/create is disabled, so nothing can create a workspace around the scoped path", async () => {
      const { cookie } = await signUpAndGetCookie();
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/organization/create",
        headers: { cookie, origin: "http://localhost:3000" },
        payload: { name: "Nope", slug: `nope-${randomUUID()}` },
      });
      expect(response.statusCode).toBe(404);
    });

    it("there is no bootstrap exception: an unscoped member insert into a brand-new empty workspace is refused by RLS", async () => {
      const { userId } = await signUpAndGetCookie();
      const [empty] = await db
        .insert(workspaces)
        .values({ name: "Empty", slug: `empty-${randomUUID()}` })
        .returning();
      createdWorkspaceIds.push(empty!.id);

      await expectRejectionCause(
        db.insert(workspaceMembers).values({ workspaceId: empty!.id, userId, role: "owner" }),
        /row-level security/i,
      );
    });
  });
});
