import { scim } from "@better-auth/scim";
import { scimProjection } from "./scim-projection.js";

// KAM-333 (ADR-0070): SCIM 2.0 provisioning through Better Auth's SCIM plugin.
//
// Off unless `SCIM_CREDENTIAL_HASH_SECRET` (at least 32 characters) is set, so a deployment that does not use it
// exposes no /scim/v2 routes. Connections are the plugin's managed ones: one per workspace, `provisioningDomainId`
// is the workspace id, and the bearer token is issued by a workspace admin route (routes/scim.ts), never by the
// identity provider's side. The plugin stores identities and groups; it grants no access. Membership and roles are
// written by our own projection inside the workspace's scope (scim-projection.ts, ADR-0070).

export const SCIM_SECRET_ENV = "SCIM_CREDENTIAL_HASH_SECRET";

export function getScimHashSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = env[SCIM_SECRET_ENV];
  if (secret === undefined || secret === "") return undefined;
  if (secret.length < 32) {
    throw new Error(`${SCIM_SECRET_ENV} must be at least 32 characters.`);
  }
  return secret;
}

export function scimPlugins(env: NodeJS.ProcessEnv = process.env) {
  const credentialHashSecret = getScimHashSecret(env);
  if (!credentialHashSecret) return [];
  return [
    scim({
      connections: [],
      managedConnections: { credentialHashSecret },
      projection: scimProjection(),
    }),
  ];
}
