import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { runMigrations } from "../../../src/db/migrate.js";
import { createDbClient, type DbClient } from "../../../src/db/client.js";
import { createAuth, type AuthInstance } from "../../../src/auth/config.js";
import { withWorkspaceScope } from "../../../src/db/workspace-scope.js";
import {
  auditEvents,
  session as sessionTable,
  workspaceMembers,
  workspaces,
  user as userTable,
} from "../../../src/db/schema.js";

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

  it("provisions a member, deactivates them (ending sessions) and reactivates", async () => {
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

    // Provisioning makes the user a member with the least-privileged role, and says so in the audit log.
    const members = await withWorkspaceScope(db, workspaceId, (tx) =>
      tx.select().from(workspaceMembers),
    );
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ userId: rows[0]!.id, role: "viewer" });
    const events = () => withWorkspaceScope(db, workspaceId, (tx) => tx.select().from(auditEvents));
    expect((await events()).map((e) => e.action)).toEqual(["scim.member_added"]);

    // Same state again changes nothing.
    const scimId = ((await created.json()) as { id: string }).id;
    const put = (active: boolean) =>
      scimRequest(token, "PUT", `/Users/${scimId}`, {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
        userName: email,
        emails: [{ value: email, primary: true }],
        active,
      });
    expect((await put(true)).status).toBe(200);
    expect(await events()).toHaveLength(1);

    // Deactivation removes the membership and ends the user's sessions (the plugin revokes them all once no SCIM
    // source keeps the user active).
    const userId = rows[0]!.id;
    const [other] = await db
      .insert(workspaces)
      .values({ name: "Other", slug: `scim-other-${randomUUID()}` })
      .returning();
    workspaceIds.push(other!.id);
    const mk = (activeOrganizationId: string) => ({
      userId,
      activeOrganizationId,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await db.insert(sessionTable).values([mk(workspaceId), mk(other!.id)]);
    expect((await put(false)).status).toBe(200);
    const after = await withWorkspaceScope(db, workspaceId, (tx) =>
      tx.select().from(workspaceMembers),
    );
    expect(after).toEqual([]);
    const left = await db.select().from(sessionTable).where(eq(sessionTable.userId, userId));
    expect(left).toEqual([]);
    expect((await events()).map((e) => e.action).sort()).toEqual([
      "scim.member_added",
      "scim.member_removed",
    ]);

    // Reactivation brings the member back.
    expect((await put(true)).status).toBe(200);
    expect(
      await withWorkspaceScope(db, workspaceId, (tx) => tx.select().from(workspaceMembers)),
    ).toHaveLength(1);
  });

  // A SCIM user in a fresh workspace, with helpers to read its membership and audit trail.
  async function provisioned() {
    const { workspaceId, token } = await connect();
    const email = `scim-${randomUUID()}@example.com`;
    const res = await scimRequest(token, "POST", "/Users", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: email,
      emails: [{ value: email, primary: true }],
      active: true,
    });
    const scimId = ((await res.json()) as { id: string }).id;
    const role = async () =>
      (await withWorkspaceScope(db, workspaceId, (tx) => tx.select().from(workspaceMembers)))[0]
        ?.role;
    const actions = async () =>
      (await withWorkspaceScope(db, workspaceId, (tx) => tx.select().from(auditEvents))).map(
        (e) => e.action,
      );
    const group = async (displayName: string, members: string[] = [scimId]) => {
      const g = await scimRequest(token, "POST", "/Groups", {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
        displayName,
        members: members.map((value) => ({ value })),
      });
      expect(g.status).toBe(201);
      return ((await g.json()) as { id: string }).id;
    };
    return { workspaceId, token, scimId, email, role, actions, group };
  }

  it("maps a group named after a role to that role, ignores other groups, and drops it with the group", async () => {
    const { token, role, actions, group } = await provisioned();
    expect(await role()).toBe("viewer");

    await group("Engineering");
    expect(await role()).toBe("viewer");

    const editorGroup = await group("Editor");
    expect(await role()).toBe("editor");
    await group("approver");
    expect(await role()).toBe("editor,approver");
    expect(await actions()).toContain("scim.role_changed");

    expect((await scimRequest(token, "DELETE", `/Groups/${editorGroup}`)).status).toBe(204);
    expect(await role()).toBe("approver");
  });

  it("keeps the last admin even when their groups no longer grant admin", async () => {
    const { workspaceId, scimId, email, role, actions, group, token } = await provisioned();
    const adminGroup = await group("admin");
    expect(await role()).toBe("admin");

    await scimRequest(token, "DELETE", `/Groups/${adminGroup}`);
    expect(await role()).toBe("admin");
    expect((await actions()).filter((a) => a === "scim.role_changed")).toHaveLength(1);

    // With a second admin in the workspace the demotion goes through.
    const [other] = await db
      .insert(userTable)
      .values({ name: "Second", email: `second-${randomUUID()}@example.com`, emailVerified: true })
      .returning();
    await withWorkspaceScope(db, workspaceId, (tx) =>
      tx.insert(workspaceMembers).values({ workspaceId, userId: other!.id, role: "admin" }),
    );
    const put = await scimRequest(token, "PUT", `/Users/${scimId}`, {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: email,
      emails: [{ value: email, primary: true }],
      active: true,
    });
    expect(put.status).toBe(200);
    const roles = await withWorkspaceScope(db, workspaceId, (tx) =>
      tx
        .select({ userId: workspaceMembers.userId, role: workspaceMembers.role })
        .from(workspaceMembers),
    );
    expect(roles.find((r) => r.userId !== other!.id)?.role).toBe("viewer");
  });
});
