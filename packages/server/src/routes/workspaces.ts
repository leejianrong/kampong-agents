import { fromNodeHeaders } from "better-auth/node";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { AuthInstance } from "../auth/config.js";
import type { DbClient } from "../db/client.js";
import { InvalidWorkspaceIdError, withWorkspaceScope } from "../db/workspace-scope.js";
import { session as sessionTable, workspaceMembers } from "../db/schema.js";

// KAM-74: switching to a workspace the user already belongs to. Better Auth's organization/set-active checks
// membership through an unscoped connection, which FORCE RLS on `workspace_members` blocks, so it refuses even a
// real member. This route proves membership inside `withWorkspaceScope` (the same check every scoped route makes,
// see auth/request-context.ts) and then points the session at the workspace itself.

export interface WorkspaceRoutesDeps {
  db: DbClient;
  auth: AuthInstance;
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  { db, auth }: WorkspaceRoutesDeps,
): void {
  app.post<{ Body: { workspaceId?: unknown } }>(
    "/api/workspaces/active",
    async (request, reply) => {
      const current = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
      if (!current) {
        return reply.code(401).send({ success: false, error: "Authentication required." });
      }
      const workspaceId = request.body?.workspaceId;
      if (typeof workspaceId !== "string" || workspaceId === "") {
        return reply.code(400).send({ success: false, error: "`workspaceId` is required." });
      }

      let isMember = false;
      try {
        isMember = await withWorkspaceScope(db, workspaceId, async (tx) => {
          const rows = await tx
            .select({ role: workspaceMembers.role })
            .from(workspaceMembers)
            .where(eq(workspaceMembers.userId, current.user.id));
          return rows.length > 0;
        });
      } catch (err) {
        if (!(err instanceof InvalidWorkspaceIdError)) throw err;
      }
      if (!isMember) {
        return reply
          .code(403)
          .send({ success: false, error: "You are not a member of that workspace." });
      }

      await db
        .update(sessionTable)
        .set({ activeOrganizationId: workspaceId })
        .where(eq(sessionTable.id, current.session.id));
      return { success: true, workspaceId };
    },
  );
}
