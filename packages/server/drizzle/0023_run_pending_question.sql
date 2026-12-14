ALTER TABLE "runs" ADD COLUMN "pending_question" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "pending_answer" text;