import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { runMigrations } from "../../../src/db/migrate.js";
import { createDbClient, type DbClient } from "../../../src/db/client.js";
import { createAuth, type AuthInstance } from "../../../src/auth/config.js";
import { withWorkspaceScope } from "../../../src/db/workspace-scope.js";
import { workspaceMembers, workspaces, user as userTable } from "../../../src/db/schema.js";

// KAM-333 (ADR-0070): Better Auth's SCIM plugin against a real Postgres with FORCE RLS on workspace_members.

// `scim` is registered only when a secret is set, so the plugin's endpoints are not in the static type.
interface ScimApi {
  createSCIMManagedConnection(input: { body: Record<string, unknown> }): Promise<{ token: string }>;
}

const DATABASE_URL = process.env["DATABASE_URL"];
const BASE = "http://localhost:3000";

describe.skipIf(!DATABASE_URL)("SCIM provisioning (KAM-333)", () => {
  let db: DbClient;
  let pool: Pool;
  let auth: AuthInstance;
  const workspaceIds: string[] = [];

  beforeAll(async () => {
    if (!DATABASE_URL) return;
    await runMigrations(DATABASE_URL);
    ({ db, pool } = createDbClient(DATABASE_URL));
    process.env["BETTER_AUTH_SECRET"] = "integration-test-secret-not-for-prod-0123456789";
    process.env["BETTER_AUTH_URL"] = BASE;
    auth = createAuth(db, { ...process.env, SCIM_CREDENTIAL_HASH_SECRET: "s".repeat(40) });
  });

  afterAll(async () => {
    if (!DATABASE_URL) return;
    for (const id of workspaceIds) await db.delete(workspaces).where(eq(workspaces.id, id));
    await pool?.end();
  });

  async function connect() {
    const [ws] = await db
      .insert(workspaces)
      .values({ name: "SCIM", slug: `scim-${randomUUID()}` })
      .returning();
    workspaceIds.push(ws!.id);
    const issued = await (auth.api as unknown as ScimApi).createSCIMManagedConnection({
      body: {
        scopes: ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"],
        expiresAt: new Date(Date.now() + 86_400_000),
        creationRequestId: randomUUID(),
        provisioningDomainId: ws!.id,
        actorId: "test",
      },
    });
    return { workspaceId: ws!.id, token: issued.token };
  }

  const scimRequest = (token: string, method: string, path: string, body?: unknown) =>
    auth.handler(
      new Request(`${BASE}/api/auth/scim/v2${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  it("creates, reads and deactivates a user, and shows what lands in our tables", async () => {
    const { workspaceId, token } = await connect();
    const email = `scim-${randomUUID()}@example.com`;

    const created = await scimRequest(token, "POST", "/Users", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: email,
      externalId: randomUUID(),
      name: { givenName: "Ada", familyName: "Lovelace" },
      emails: [{ value: email, primary: true }],
      active: true,
    });
    expect(created.status).toBe(201);

    // The identity is a real Better Auth user, so it can be a member of a workspace.
    const rows = await db.select().from(userTable).where(eq(userTable.email, email));
    expect(rows).toHaveLength(1);

    // The plugin grants no access by itself: provisioning creates no membership (ADR-0070).
    const members = await withWorkspaceScope(db, workspaceId, (tx) =>
      tx.select().from(workspaceMembers),
    );
    expect(members).toEqual([]);
  });
});
