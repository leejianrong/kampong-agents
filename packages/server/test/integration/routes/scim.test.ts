import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { runMigrations } from "../../../src/db/migrate.js";
import { createDbClient, type DbClient } from "../../../src/db/client.js";
import { createServer } from "../../../src/server.js";
import { auditEvents, session, workspaceMembers, workspaces } from "../../../src/db/schema.js";
import { withWorkspaceScope } from "../../../src/db/workspace-scope.js";

// KAM-333: the admin routes that issue, rotate and revoke a workspace's SCIM token. Skips without DATABASE_URL.

const DATABASE_URL = process.env["DATABASE_URL"];
const ORIGIN = "http://localhost:3000";

describe.skipIf(!DATABASE_URL)("SCIM token routes (KAM-333)", () => {
  let db: DbClient;
  let pool: Pool;
  let app: FastifyInstance;
  const created: string[] = [];

  async function signUp(): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      payload: {
        email: `scim-route-${randomUUID()}@example.com`,
        password: "correct-horse-battery-staple",
        name: "T",
      },
    });
    const sc = res.headers["set-cookie"];
    return (Array.isArray(sc) ? sc[0] : sc)!.split(";")[0]!;
  }

  const call = (cookie: string, method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { cookie, origin: ORIGIN },
      ...(payload ? { payload } : {}),
    });

  async function workspaceWithAdmin() {
    const cookie = await signUp();
    const res = await call(cookie, "POST", "/api/workspaces", {
      name: "WS",
      slug: `ws-${randomUUID()}`,
    });
    const id = res.json().id as string;
    created.push(id);
    return { cookie, id };
  }

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    await runMigrations(DATABASE_URL);
    ({ db, pool } = createDbClient(DATABASE_URL));
    process.env["BETTER_AUTH_SECRET"] = "integration-test-secret-not-for-prod-0123456789";
    process.env["BETTER_AUTH_URL"] = ORIGIN;
    process.env["BYOK_ROOT_KEY"] ??= Buffer.alloc(32, 7).toString("base64");
    process.env["SCIM_CREDENTIAL_HASH_SECRET"] = "s".repeat(40);
    app = createServer({ db });
  });

  afterAll(async () => {
    if (!DATABASE_URL) return;
    delete process.env["SCIM_CREDENTIAL_HASH_SECRET"];
    for (const id of created) await db.delete(workspaces).where(eq(workspaces.id, id));
    await app?.close();
    await pool?.end();
  });

  it("issues a token once, rotates it, and the issued token reaches the SCIM endpoint", async () => {
    const { cookie } = await workspaceWithAdmin();

    const none = await call(cookie, "GET", "/api/scim");
    expect(none.json()).toMatchObject({ enabled: true, connection: null });

    const first = await call(cookie, "POST", "/api/scim/token");
    expect(first.statusCode).toBe(201);
    const issued = first.json();
    expect(issued.token).toEqual(expect.any(String));
    expect(issued.baseUrl).toMatch(/\/api\/auth\/scim\/v2$/);

    const state = await call(cookie, "GET", "/api/scim");
    expect(state.statusCode).toBe(200);
    expect(JSON.stringify(state.json())).not.toContain(issued.token);
    expect(state.json().credentials).toHaveLength(1);

    const users = await app.inject({
      method: "GET",
      url: "/api/auth/scim/v2/Users",
      headers: { authorization: `Bearer ${issued.token}` },
    });
    expect(users.statusCode).toBe(200);

    const second = await call(cookie, "POST", "/api/scim/token", { expiresInDays: 30 });
    expect(second.statusCode).toBe(200);
    expect(second.json().token).not.toBe(issued.token);
    expect(second.json().connectionId).toBe(issued.connectionId);
    const old = await app.inject({
      method: "GET",
      url: "/api/auth/scim/v2/Users",
      headers: { authorization: `Bearer ${issued.token}` },
    });
    expect(old.statusCode).toBe(401);

    // keepPrevious leaves the current credential working for a hand-over.
    const third = (await call(cookie, "POST", "/api/scim/token", { keepPrevious: true })).json();
    const stillOn = await app.inject({
      method: "GET",
      url: "/api/auth/scim/v2/Users",
      headers: { authorization: `Bearer ${second.json().token}` },
    });
    expect(stillOn.statusCode).toBe(200);
    expect(third.token).not.toBe(second.json().token);
  });

  it("revokes a credential", async () => {
    const { cookie } = await workspaceWithAdmin();
    const issued = (await call(cookie, "POST", "/api/scim/token")).json();
    const revoked = await call(
      cookie,
      "DELETE",
      `/api/scim/token/${issued.credential.credentialId}`,
    );
    expect(revoked.statusCode).toBe(200);
    const after = await app.inject({
      method: "GET",
      url: "/api/auth/scim/v2/Users",
      headers: { authorization: `Bearer ${issued.token}` },
    });
    expect(after.statusCode).toBe(401);
    expect((await call(cookie, "DELETE", "/api/scim/token/scim_cred_nope")).statusCode).toBe(404);
  });

  it("rejects a bad lifetime, and keeps one workspace's token out of another", async () => {
    const a = await workspaceWithAdmin();
    const b = await workspaceWithAdmin();
    expect((await call(a.cookie, "POST", "/api/scim/token", { expiresInDays: 0 })).statusCode).toBe(
      400,
    );
    const issuedA = (await call(a.cookie, "POST", "/api/scim/token")).json();
    expect((await call(b.cookie, "GET", "/api/scim")).json().connection).toBeNull();
    // B cannot revoke A's credential: it has no connection of its own.
    expect(
      (await call(b.cookie, "DELETE", `/api/scim/token/${issuedA.credential.credentialId}`))
        .statusCode,
    ).toBe(404);
  });

  it("is admin only, and issuing is audited without the token", async () => {
    const { cookie, id } = await workspaceWithAdmin();
    const other = await signUp();
    const me = await call(other, "GET", "/api/auth/get-session");
    const userId = me.json().user.id as string;
    await withWorkspaceScope(db, id, (tx) =>
      tx.insert(workspaceMembers).values({ workspaceId: id, userId, role: "editor" }),
    );
    await db.update(session).set({ activeOrganizationId: id }).where(eq(session.userId, userId));
    expect((await call(other, "POST", "/api/scim/token")).statusCode).toBe(403);

    const issued = (await call(cookie, "POST", "/api/scim/token")).json();
    const read = () => withWorkspaceScope(db, id, (tx) => tx.select().from(auditEvents));
    // The audit hook writes after the response is sent.
    await vi.waitFor(async () => {
      const rows = await read();
      expect(rows.some((e) => e.action === "scim.issue_token" && e.outcome === "allow")).toBe(true);
    });
    const events = await read();
    expect(events.some((e) => e.outcome === "deny")).toBe(true);
    expect(JSON.stringify(events)).not.toContain(issued.token);
  });
});

describe("SCIM token routes when SCIM is off", () => {
  it.skipIf(!DATABASE_URL)("answer 404 naming the missing secret", async () => {
    const { pool, db } = createDbClient(DATABASE_URL!);
    delete process.env["SCIM_CREDENTIAL_HASH_SECRET"];
    process.env["BETTER_AUTH_SECRET"] = "integration-test-secret-not-for-prod-0123456789";
    process.env["BETTER_AUTH_URL"] = ORIGIN;
    process.env["BYOK_ROOT_KEY"] ??= Buffer.alloc(32, 7).toString("base64");
    const app = createServer({ db });
    const up = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      payload: {
        email: `scim-off-${randomUUID()}@example.com`,
        password: "correct-horse-battery-staple",
        name: "T",
      },
    });
    const sc = up.headers["set-cookie"];
    const cookie = (Array.isArray(sc) ? sc[0] : sc)!.split(";")[0]!;
    const ws = await app.inject({
      method: "POST",
      url: "/api/workspaces",
      headers: { cookie, origin: ORIGIN },
      payload: { name: "Off", slug: `off-${randomUUID()}` },
    });
    const headers = { cookie, origin: ORIGIN };
    expect((await app.inject({ method: "GET", url: "/api/scim", headers })).json().enabled).toBe(
      false,
    );
    const res = await app.inject({ method: "POST", url: "/api/scim/token", headers });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain("SCIM_CREDENTIAL_HASH_SECRET");
    await db.delete(workspaces).where(eq(workspaces.id, ws.json().id));
    await app.close();
    await pool.end();
  });
});
