import { randomUUID } from "node:crypto";
import { fromNodeHeaders } from "better-auth/node";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { AuthInstance } from "../auth/config.js";
import type { DbClient } from "../db/client.js";
import { InvalidWorkspaceIdError, withWorkspaceScope } from "../db/workspace-scope.js";
import { session as sessionTable, workspaceMembers, workspaces } from "../db/schema.js";

// KAM-74: switching to a workspace the user already belongs to. Better Auth's organization/set-active checks
// membership through an unscoped connection, which FORCE RLS on `workspace_members` blocks, so it refuses even a
// real member. This route proves membership inside `withWorkspaceScope` (the same check every scoped route makes,
// see auth/request-context.ts) and then points the session at the workspace itself.

// A slug from the name; the random suffix keeps two same-named workspaces apart on the unique column.
function slugFor(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = randomUUID().slice(0, 6);
  return base ? `${base}-${suffix}` : `workspace-${suffix}`;
}

export interface WorkspaceRoutesDeps {
  db: DbClient;
  auth: AuthInstance;
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  { db, auth }: WorkspaceRoutesDeps,
): void {
  // KAM-71: creating a workspace. The `workspaces` row has no RLS, so it is inserted first; the creator's owner row
  // is then inserted inside `withWorkspaceScope(newId)`, so it passes the ordinary isolation policy and needs no
  // bootstrap exception. Better Auth's own organization/create is disabled (auth/config.ts) because its member
  // insert runs on an unscoped connection.
  app.post<{ Body: { name?: unknown; slug?: unknown } }>(
    "/api/workspaces",
    async (request, reply) => {
      const current = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
      if (!current) {
        return reply.code(401).send({ success: false, error: "Authentication required." });
      }
      const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
      if (name === "") {
        return reply.code(400).send({ success: false, error: "`name` is required." });
      }
      const given = request.body?.slug;
      if (
        given !== undefined &&
        (typeof given !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(given))
      ) {
        return reply.code(400).send({
          success: false,
          error: "`slug` may use lowercase letters, digits and dashes.",
        });
      }
      const slug = given ?? slugFor(name);

      const taken = await db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.slug, slug));
      if (taken.length > 0) {
        return reply.code(409).send({ success: false, error: "That workspace slug is taken." });
      }
      const [created] = await db.insert(workspaces).values({ name, slug }).returning();
      await withWorkspaceScope(db, created!.id, (tx) =>
        tx
          .insert(workspaceMembers)
          .values({ workspaceId: created!.id, userId: current.user.id, role: "owner" }),
      );
      await db
        .update(sessionTable)
        .set({ activeOrganizationId: created!.id })
        .where(eq(sessionTable.id, current.session.id));
      return reply.code(201).send({
        id: created!.id,
        name: created!.name,
        slug: created!.slug,
        createdAt: created!.createdAt,
      });
    },
  );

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
