-- KAM-71: retire the 0004 bootstrap-insert policy and the 0005 member_count guard. Workspaces are now created by
-- POST /api/workspaces, which inserts the owner row inside the new workspace's scope, so the ordinary isolation
-- policy covers it and no bootstrap exception is needed. Better Auth's organization/create is disabled.
DROP POLICY "workspace_members_bootstrap_insert" ON "workspace_members";--> statement-breakpoint
DROP TRIGGER "workspace_members_bump_member_count" ON "workspace_members";--> statement-breakpoint
DROP TRIGGER "workspaces_member_count_monotonic" ON "workspaces";--> statement-breakpoint
DROP FUNCTION "bump_workspace_member_count"();--> statement-breakpoint
DROP FUNCTION "guard_workspace_member_count_monotonic"();--> statement-breakpoint
ALTER TABLE "workspaces" DROP COLUMN "member_count";
