ALTER TABLE "package" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "resource" ADD COLUMN "deleted_at" timestamp with time zone;