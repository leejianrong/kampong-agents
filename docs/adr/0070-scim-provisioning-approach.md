# ADR-0070: SCIM provisioning: use Better Auth's SCIM plugin for users, our own scoped code for membership

- Status: Accepted (go decided by the product owner on 2026-12-21; built as KAM-333)
- Date: 2026-12-21
- Deciders: Jian (product owner)

## Context

SCIM provisioning is an enterprise gate at LangSmith, Langfuse, n8n and Gumloop (`docs/hosted/enterprise-readiness.md`),
and the self-host licence is a planned revenue line (ADR-0053). KAM-63 was written when Better Auth had no SCIM
support. That is no longer true. This spike compares three approaches and recommends one.

Facts checked on 2026-12-21 (sources at the end):

- `@better-auth/scim` exists, MIT licensed, version 1.7.31. It needs `better-auth` `^1.7.31`; we pin 1.7.7.
- It is an inbound SCIM 2.0 service (RFC 7643, 7644) under `/scim/v2` with bearer-token auth. It creates, updates,
  deactivates and deletes users and groups. A SCIM user links to one Better Auth user. Provisioning alone gives no
  sign-in method and no application access. Groups grant nothing unless a role projection is configured.
- Tokens can be limited to one organization when the `organization` plugin is on. Generating one requires an admin
  or owner of that organization.
- It never links an incoming user to an existing user by email.
- Its adapter needs transactions. Newer beta docs (1.8) add `managedConnections`; the 1.6/1.7 docs use
  `POST /scim/generate-token`.
- Not verified: whether it creates `workspace_members` rows from SCIM users, and what Bulk support exists.
- Standalone Node libraries exist (SCIMMY, `@maroonedsoftware/scim`: protocol pieces such as the filter parser and
  PATCH applier). Licence and maintenance were not checked.

Our constraint: `workspace_members` is under `FORCE ROW LEVEL SECURITY`. Any code that writes it without
`withWorkspaceScope` is refused. KAM-71 (ADR-0018 update) removed the last exception, so a plugin that inserts or
updates membership through Better Auth's own unscoped adapter will fail, exactly as organization/create did.

## Options

| Option                                   | Gains                                                     | Costs                                                                                      |
| ---------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A. Better Auth SCIM plugin as is         | Least code; protocol, filters, PATCH, discovery included  | Membership writes blocked by RLS; a Better Auth bump to 1.7.31+; tied to the plugin's model |
| B. Plugin for users, our code for access | Protocol for free; membership and roles stay scoped       | Two moving parts; we write the link between a SCIM user and a workspace member             |
| C. Hand-rolled SCIM on our routes        | Full control; everything runs in `withWorkspaceScope`     | We own the protocol (filters, PATCH semantics, ServiceProviderConfig, IdP quirks)          |
| D. Descope: manual admin user management | No work                                                   | Loses the enterprise gate; buyers on LangSmith/Langfuse/n8n/Gumloop tiers expect it        |

## Recommendation

**Go, option B**, as KAM-333, after a one-day proof against the real database:

1. Bump `better-auth` and `@better-auth/sso` to 1.7.31 or later (the pending Dependabot PRs are 1.7.30; check they
   can reach 1.7.31). Add `@better-auth/scim`.
2. Proof first: with `scim()` enabled and an organization-scoped token, create, deactivate and delete a user from a
   test client, then look at what lands in `user`, `workspace_members` and `session` under FORCE RLS. If the plugin
   writes membership unscoped, it fails here, cheaply.
3. Membership and role stay ours: on a SCIM user event, a scoped route or hook adds or removes the
   `workspace_members` row inside `withWorkspaceScope`, and sets `active = false` on deactivation (the column planned
   in `docs/hosted/data-and-trust.md`). Deactivation also ends that user's sessions and records an audit event.
4. Map SCIM groups to the product roles (admin, editor, viewer, approver) through the plugin's role projection or
   our own table; one mapping, documented.
5. Fall back to option C only if the proof shows the plugin cannot be made to work under RLS, or its token model
   does not fit per-workspace connections.

Effort estimate: about 8 points for KAM-333 (proof 1, membership link and deactivation 3, group-role mapping 2, IdP
checks against Okta and Entra test tenants 1, docs and tests 1). Option C would be about 13.

Risks: the plugin's membership behaviour is unverified; the 1.8 beta changes the token model (`managedConnections`),
so pin the version; IdP interoperability (Okta, Entra, JumpCloud) always needs a real tenant to confirm.

Sources: better-auth.com/docs/plugins/scim and its reference page; the `@better-auth/scim` npm page (version,
licence, peers); npm pages for `scimmy` and `@maroonedsoftware/scim`.

## Proof result (KAM-333, 2026-12-21)

Against a real Postgres with `FORCE ROW LEVEL SECURITY` on `workspace_members` (`test/integration/db/scim.test.ts`):
the plugin runs once the Drizzle adapter has `transaction: true`; a managed connection issues a bearer token with
`auth.api.createSCIMManagedConnection` (server-side only, no HTTP route); `POST /scim/v2/Users` creates a real
Better Auth user and **no `workspace_members` row**. So the plugin never writes the table RLS guards, and option B
holds. The plugin's hook for our side is `projection.reconcileUser`, which gets the full desired state (active flag
and role grants) and the plugin's transaction. Writing the membership row there needs that transaction scoped to
the workspace; the next slice does that.

## Outcome (KAM-333, 2026-12-24)

Built as option B. Three decisions the slices settled:

- **Membership** is written by `projection.reconcileUser` (`auth/scim-projection.ts`) through the plugin's own Drizzle
  transaction, captured with `AsyncLocalStorage`, with `app.workspace_id` set inside it. The write commits or rolls
  back with the SCIM request and passes FORCE RLS without a bypass.
- **Roles** come from groups named after a role (case-insensitive); no group means `viewer`. The identity provider is
  authoritative for provisioned users, except that a group change never removes a workspace's last admin. A
  configurable mapping table was left out until a customer needs different group names.
- **RLS on the `scim_*` tables: none.** The plugin resolves the bearer token and reads these tables before any
  workspace is in scope, so a policy keyed on `app.workspace_id` would block its own reads. Isolation is the token:
  each managed connection has one `provisioningDomainId` (the workspace) and every query filters on it. Our routes
  never read these tables. Revisit if a route of ours ever does.

Deactivation relies on the plugin ending every session of a user that no SCIM source keeps active; the projection also
deletes the sessions working in that workspace, for a user who stays active through another source.
