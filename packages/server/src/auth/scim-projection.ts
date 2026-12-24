import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, sql } from "drizzle-orm";
import type { SCIMProjection } from "@better-auth/scim";
import { ROLES, rolesOf } from "./roles.js";
import type { DbClient, DbExecutor } from "../db/client.js";
import { auditEvents, session, workspaceMembers } from "../db/schema.js";

// KAM-333 (ADR-0070): what a provisioned user is allowed to be in a workspace. The plugin stores identities and
// groups and grants nothing; this projection turns its "complete desired state" for one user into a
// `workspace_members` row (or its removal).
//
// The membership table is FORCE ROW LEVEL SECURITY, so a write needs `app.workspace_id` set on the connection that
// writes it. The plugin hands the projection its own adapter transaction, not a Drizzle handle, so the Drizzle
// transaction behind it is captured (`trackTransactions`) and the projection writes through that: the membership
// change commits or rolls back with the SCIM request itself.

const currentTx = new AsyncLocalStorage<DbExecutor>();

/** Wraps a client so each `transaction(...)` it opens is visible to `reconcileUser` for the callback's duration. */
export function trackTransactions(db: DbClient): DbClient {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "transaction") {
        return (cb: (tx: DbExecutor) => Promise<unknown>, ...rest: unknown[]) =>
          (target.transaction as (...a: unknown[]) => unknown)(
            (tx: DbExecutor) => currentTx.run(tx, () => cb(tx)),
            ...rest,
          );
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The role a provisioned member holds when no group of theirs maps to one: least privilege. */
export const DEFAULT_SCIM_ROLE = "viewer";

/**
 * A group grants the role it is named after: "Editor", "editor" and " EDITOR " all mean editor. Any other group
 * grants nothing, so an unrelated IdP group cannot raise anyone's access.
 */
export function roleForGroup(displayName: string): string | undefined {
  const name = displayName.trim().toLowerCase();
  return (ROLES as readonly string[]).includes(name) ? name : undefined;
}

export function scimProjection(): SCIMProjection {
  return {
    roles: {
      map: ({ source }) => {
        const role = roleForGroup(source.displayName);
        return role ? [role] : undefined;
      },
      exists: ({ role }) => (ROLES as readonly string[]).includes(role),
    },
    async reconcileUser(input) {
      const tx = currentTx.getStore();
      if (!tx) throw new Error("SCIM projection ran outside a tracked transaction.");
      const workspaceId = input.provisioningDomainId;
      if (!UUID_RE.test(workspaceId)) {
        throw new Error(`SCIM connection domain "${workspaceId}" is not a workspace id.`);
      }
      await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);

      const [existing] = await tx
        .select({ role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, input.userId));

      // The IdP is authoritative for the users it provisions: the role is what their groups grant, or viewer.
      const granted = new Set(input.grants.map((g) => g.role));
      const wanted = ROLES.filter((r) => granted.has(r)).join(",") || DEFAULT_SCIM_ROLE;

      let event: { action: string; detail: Record<string, unknown> } | undefined;
      if (input.active && !existing) {
        await tx
          .insert(workspaceMembers)
          .values({ workspaceId, userId: input.userId, role: wanted });
        event = { action: "scim.member_added", detail: { role: wanted } };
      } else if (input.active && existing) {
        const current = new Set(rolesOf(existing.role));
        const target = new Set(rolesOf(wanted));
        const same = current.size === target.size && [...target].every((r) => current.has(r));
        // Never leave a workspace with no admin because of a group change: that locks everyone out of settings.
        const dropsAdmin = current.has("admin") && !target.has("admin");
        if (!same && !(dropsAdmin && (await adminCount(tx)) <= 1)) {
          await tx
            .update(workspaceMembers)
            .set({ role: wanted })
            .where(eq(workspaceMembers.userId, input.userId));
          event = { action: "scim.role_changed", detail: { from: existing.role, to: wanted } };
        }
      } else if (!input.active && existing) {
        await tx.delete(workspaceMembers).where(eq(workspaceMembers.userId, input.userId));
        // Access ends now, not at the session's expiry. The plugin already revokes every session once no SCIM source
        // keeps the user active; this covers a user who stays active through another source.
        await tx
          .delete(session)
          .where(
            and(eq(session.userId, input.userId), eq(session.activeOrganizationId, workspaceId)),
          );
        event = { action: "scim.member_removed", detail: { role: existing.role } };
      }
      if (!event) return; // already in the desired state: the projection must be idempotent

      await tx.insert(auditEvents).values({
        workspaceId,
        actor: "scim",
        action: event.action,
        target: input.userId,
        outcome: "allow",
        detail: event.detail,
      });
    },
  };
}

// Inside the workspace scope, so RLS limits this to the one workspace.
async function adminCount(tx: DbExecutor): Promise<number> {
  const rows = await tx.select({ role: workspaceMembers.role }).from(workspaceMembers);
  return rows.filter((r) => rolesOf(r.role).includes("admin")).length;
}
