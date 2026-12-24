# SCIM provisioning

SCIM 2.0 lets your identity provider (Okta, Microsoft Entra, JumpCloud) create and remove workspace members for you.
It is off unless the server has `SCIM_CREDENTIAL_HASH_SECRET` set (32 or more characters; keep it in the same
Secret as `BYOK_ROOT_KEY`). One SCIM connection belongs to one workspace. Decision record: ADR-0070 (KAM-333).

## Set it up

1. A workspace admin issues a token: `POST /api/scim/token`. The response carries `token` (shown once, never stored in
   readable form) and `baseUrl`, which ends in `/api/auth/scim/v2`. `expiresInDays` is 1 to 730, default 365.
2. In the identity provider, create a SCIM app with that base URL and the token as its bearer token. Turn on push for
   users and groups.
3. Rotate with the same call. Earlier credentials are revoked unless the body says `keepPrevious: true`, which gives a
   hand-over with no gap. `DELETE /api/scim/token/:credentialId` revokes one, and `GET /api/scim` shows the
   connection and credential status. All three need the `scim:manage` permission, which only admins hold.

## What it does

| The identity provider...                | Kampong...                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| creates a user                          | creates the user and adds them to the workspace, as `viewer` unless a group grants more      |
| puts the user in a group named a role   | gives them that role; several role groups give the union (`editor,approver`)                  |
| removes them from the group, or deletes the group | drops that role; with no role group left they are `viewer`                         |
| sets `active: false` or deletes the user | removes the membership and ends the user's sessions at once                                 |
| pushes the same state again             | changes nothing                                                                               |

A group grants a role only when its display name is the role: `admin`, `editor`, `approver` or `viewer`, in any
letter case. Any other group grants nothing, so an unrelated group cannot raise access. Roles are described in
[Data and trust](data-and-trust.md#roles).

The identity provider is the authority for the users it provisions, with one guard: a group change never removes
the workspace's last admin. Deactivation does remove them, because that is the provider saying the person has left.

Every change is in the audit log with actor `scim`: `scim.member_added`, `scim.role_changed`, `scim.member_removed`.
Token issue and revoke are audited as `scim.issue_token` and `scim.revoke_token`.

## Limits

- Users and groups only.
- Role names are fixed. Custom roles and a configurable group-to-role table are not built.
- Not yet confirmed against a real Okta or Entra tenant. Entra's classic Group schema marker needs a compatibility
  switch in the plugin (`compatibility.microsoftEntra`) that is left off until a tenant shows it is needed.
- The `scim_*` tables have no row-level security. The plugin reads them before any workspace is known, and every
  read is bound to the connection (one workspace) the bearer token resolves to. Kampong's own routes never read them.
