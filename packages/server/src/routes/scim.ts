import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AuthInstance } from "../auth/config.js";
import type { DbClient } from "../db/client.js";
import { authorizeWorkspace } from "../auth/request-context.js";

// KAM-333 (ADR-0070): a workspace admin's controls for SCIM provisioning. The plugin's token functions are
// server-only (no HTTP route of their own), so this is the only way a token is issued. One managed connection per
// workspace (`provisioningDomainId` is the workspace id). The token is returned once, in the response that creates
// it, and the plugin keeps only a keyed digest. Admin only (`scim:manage`); issuing and revoking are audited by the
// generic hook (audit/audit.ts).

export interface ScimRoutesDeps {
  db: DbClient;
  auth: AuthInstance;
}

const SCOPES = ["scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"];
const DEFAULT_DAYS = 365;
const MAX_DAYS = 730;
const DAY_MS = 86_400_000;

// `scim` is registered only when SCIM_CREDENTIAL_HASH_SECRET is set, so its endpoints are not in the static type.
interface Connection {
  connectionId: string;
  status: string;
}
interface ConnectionState {
  connection: Connection;
  credentials: Array<Record<string, unknown>>;
}
interface ScimApi {
  listSCIMManagedConnections(i: {
    body: { provisioningDomainId: string };
  }): Promise<{ connections: Connection[] }>;
  getSCIMManagedConnection(i: {
    body: { connectionId: string; provisioningDomainId: string };
  }): Promise<ConnectionState>;
  createSCIMManagedConnection(i: { body: Record<string, unknown> }): Promise<{
    connection: Connection;
    credential: Record<string, unknown>;
    token: string;
  }>;
  rotateSCIMManagedCredential(i: { body: Record<string, unknown> }): Promise<{
    connection: Connection;
    credential: Record<string, unknown>;
    token: string;
  }>;
  revokeSCIMManagedCredential(i: { body: Record<string, unknown> }): Promise<ConnectionState>;
}

function scimApi(auth: AuthInstance): ScimApi | undefined {
  const api = auth.api as unknown as Partial<ScimApi>;
  return typeof api.createSCIMManagedConnection === "function" ? (api as ScimApi) : undefined;
}

export function registerScimRoutes(app: FastifyInstance, { db, auth }: ScimRoutesDeps): void {
  const notEnabled = {
    success: false,
    error:
      "SCIM provisioning is not enabled on this server (SCIM_CREDENTIAL_HASH_SECRET is unset).",
  };

  // The workspace's active (not decommissioned) connection, if any.
  async function activeConnection(api: ScimApi, workspaceId: string) {
    const { connections } = await api.listSCIMManagedConnections({
      body: { provisioningDomainId: workspaceId },
    });
    return connections.find((c) => c.status === "active");
  }

  // GET /api/scim: whether SCIM is on, and the connection's state. Credentials carry status and dates, never a token.
  app.get("/api/scim", async (request, reply) => {
    const ctx = await authorizeWorkspace(auth, db, request, reply, "scim:manage");
    if (!ctx) return reply;
    const api = scimApi(auth);
    if (!api) return { success: true, enabled: false };
    const connection = await activeConnection(api, ctx.workspaceId);
    if (!connection) return { success: true, enabled: true, connection: null, credentials: [] };
    const state = await api.getSCIMManagedConnection({
      body: { connectionId: connection.connectionId, provisioningDomainId: ctx.workspaceId },
    });
    return { success: true, enabled: true, ...state };
  });

  // POST /api/scim/token: the first call creates the connection; later calls rotate its credential. The plugin
  // lets the old credential live on, so by default the previous ones are revoked here (a leaked token is the usual
  // reason to rotate); `keepPrevious: true` leaves them for a hand-over with no gap. Body: { expiresInDays? (1 to
  // 730, default 365), keepPrevious? }.
  app.post<{ Body: { expiresInDays?: unknown; keepPrevious?: unknown } | undefined }>(
    "/api/scim/token",
    async (request, reply) => {
      const ctx = await authorizeWorkspace(auth, db, request, reply, "scim:manage");
      if (!ctx) return reply;
      const api = scimApi(auth);
      if (!api) return reply.code(404).send(notEnabled);

      const days = request.body?.expiresInDays ?? DEFAULT_DAYS;
      if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
        return reply.code(400).send({
          success: false,
          error: `expiresInDays must be a whole number from 1 to ${MAX_DAYS}.`,
        });
      }
      const policy = {
        scopes: SCOPES,
        expiresAt: new Date(Date.now() + days * DAY_MS),
        provisioningDomainId: ctx.workspaceId,
        actorId: ctx.userId,
      };
      const existing = await activeConnection(api, ctx.workspaceId);
      const issued = existing
        ? await api.rotateSCIMManagedCredential({
            body: { ...policy, connectionId: existing.connectionId },
          })
        : await api.createSCIMManagedConnection({
            body: { ...policy, creationRequestId: randomUUID() },
          });
      if (existing && request.body?.keepPrevious !== true) {
        const state = await api.getSCIMManagedConnection({
          body: { connectionId: existing.connectionId, provisioningDomainId: ctx.workspaceId },
        });
        const fresh = issued.credential["credentialId"];
        for (const c of state.credentials) {
          if (c["status"] !== "active" || c["credentialId"] === fresh) continue;
          await api.revokeSCIMManagedCredential({
            body: {
              connectionId: existing.connectionId,
              provisioningDomainId: ctx.workspaceId,
              credentialId: c["credentialId"],
              actorId: ctx.userId,
            },
          });
        }
      }
      return reply.code(existing ? 200 : 201).send({
        success: true,
        connectionId: issued.connection.connectionId,
        credential: issued.credential,
        // Shown once: only a keyed digest is stored.
        token: issued.token,
        baseUrl: `${request.protocol}://${request.hostname}/api/auth/scim/v2`,
      });
    },
  );

  // DELETE /api/scim/token/:credentialId: revoke a credential (an offboarded IdP admin, a leaked token).
  app.delete<{ Params: { credentialId: string } }>(
    "/api/scim/token/:credentialId",
    async (request, reply) => {
      const ctx = await authorizeWorkspace(auth, db, request, reply, "scim:manage");
      if (!ctx) return reply;
      const api = scimApi(auth);
      if (!api) return reply.code(404).send(notEnabled);
      const connection = await activeConnection(api, ctx.workspaceId);
      if (!connection) {
        return reply
          .code(404)
          .send({ success: false, error: "No SCIM connection in this workspace." });
      }
      try {
        const state = await api.revokeSCIMManagedCredential({
          body: {
            connectionId: connection.connectionId,
            provisioningDomainId: ctx.workspaceId,
            credentialId: request.params.credentialId,
            actorId: ctx.userId,
          },
        });
        return { success: true, ...state };
      } catch {
        return reply.code(404).send({ success: false, error: "No such credential." });
      }
    },
  );
}
