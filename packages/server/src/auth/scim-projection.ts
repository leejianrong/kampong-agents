import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, sql } from "drizzle-orm";
import type { SCIMProjection } from "@better-auth/scim";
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

/** The role a provisioned member gets until group mapping (KAM-333 slice 4) says otherwise: least privilege. */
export const DEFAULT_SCIM_ROLE = "viewer";

export function scimProjection(): SCIMProjection {
  return {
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

      let action: "scim.member_added" | "scim.member_removed" | undefined;
      if (input.active && !existing) {
        await tx
          .insert(workspaceMembers)
          .values({ workspaceId, userId: input.userId, role: DEFAULT_SCIM_ROLE });
        action = "scim.member_added";
      } else if (!input.active && existing) {
        await tx.delete(workspaceMembers).where(eq(workspaceMembers.userId, input.userId));
        // Access ends now, not at the session's expiry. The plugin already revokes every session once no SCIM source
        // keeps the user active; this covers a user who stays active through another source.
        await tx
          .delete(session)
          .where(
            and(eq(session.userId, input.userId), eq(session.activeOrganizationId, workspaceId)),
          );
        action = "scim.member_removed";
      }
      if (!action) return; // already in the desired state: the projection must be idempotent

      await tx.insert(auditEvents).values({
        workspaceId,
        actor: "scim",
        action,
        target: input.userId,
        outcome: "allow",
        detail:
          action === "scim.member_added" ? { role: DEFAULT_SCIM_ROLE } : { role: existing?.role },
      });
    },
  };
}
