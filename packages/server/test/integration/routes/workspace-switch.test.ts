import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { runMigrations } from "../../../src/db/migrate.js";
import { createDbClient, type DbClient } from "../../../src/db/client.js";
import { createServer } from "../../../src/server.js";
import { workspaces } from "../../../src/db/schema.js";

// KAM-74: switching to an existing workspace goes through an app route that checks membership in the workspace's
// scope, because Better Auth's organization/set-active cannot see the membership row under FORCE RLS.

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

describe.skipIf(!DATABASE_URL)("Switching workspace (KAM-74)", () => {
  let db: DbClient;
  let pool: Pool;
  let app: FastifyInstance;
  const created: string[] = [];

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    await runMigrations(DATABASE_URL);
    ({ db, pool } = createDbClient(DATABASE_URL));
    process.env["BETTER_AUTH_SECRET"] = "integration-test-secret-not-for-prod-0123456789";
    process.env["BETTER_AUTH_URL"] = "http://localhost:3000";
    process.env["BYOK_ROOT_KEY"] ??= Buffer.alloc(32, 7).toString("base64");
    app = createServer({ db });
  });

  afterAll(async () => {
    if (!DATABASE_URL) return;
    for (const id of created) await db.delete(workspaces).where(eq(workspaces.id, id));
    await app?.close();
    await pool?.end();
  });

  async function signUp(): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      payload: {
        email: `switch-${randomUUID()}@example.com`,
        password: "correct-horse-battery-staple",
        name: "T",
      },
    });
    const sc = res.headers["set-cookie"];
    return (Array.isArray(sc) ? sc[0] : sc)!.split(";")[0]!;
  }

  async function createWorkspace(cookie: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/organization/create",
      headers: { cookie, origin: "http://localhost:3000" },
      payload: { name: "WS", slug: `ws-${randomUUID()}` },
    });
    const id = res.json().id as string;
    created.push(id);
    return id;
  }

  const switchTo = (cookie: string, workspaceId: unknown) =>
    app.inject({
      method: "POST",
      url: "/api/workspaces/active",
      headers: { cookie, origin: "http://localhost:3000" },
      payload: { workspaceId },
    });

  const specNames = async (cookie: string) =>
    (
      (await app.inject({ method: "GET", url: "/api/specs", headers: { cookie } })).json()
        .specs as { name: string }[]
    ).map((s) => s.name);

  it("lets a member switch between their workspaces, and the requests follow", async () => {
    const cookie = await signUp();
    const first = await createWorkspace(cookie);
    await app.inject({
      method: "POST",
      url: "/api/specs",
      headers: { cookie },
      payload: { name: "in-first", source: VALID_SPEC },
    });
    const second = await createWorkspace(cookie); // creating makes it the active one
    expect(await specNames(cookie)).toEqual([]);

    const back = await switchTo(cookie, first);
    expect(back.statusCode, back.body).toBe(200);
    expect(await specNames(cookie)).toEqual(["in-first"]);
    expect((await switchTo(cookie, second)).statusCode).toBe(200);
    expect(await specNames(cookie)).toEqual([]);
  });

  it("refuses a workspace the user is not a member of, and bad input, and no session", async () => {
    const mine = await signUp();
    const own = await createWorkspace(mine);
    const other = await signUp();
    const theirs = await createWorkspace(other);

    expect((await switchTo(mine, theirs)).statusCode).toBe(403);
    expect((await switchTo(mine, randomUUID())).statusCode).toBe(403);
    expect((await switchTo(mine, "not-a-uuid")).statusCode).toBe(403);
    expect((await switchTo(mine, undefined)).statusCode).toBe(400);
    // The refusals left the session where it was.
    expect((await switchTo(mine, own)).statusCode).toBe(200);
    const anon = await app.inject({
      method: "POST",
      url: "/api/workspaces/active",
      payload: { workspaceId: own },
    });
    expect(anon.statusCode).toBe(401);
  });
});
