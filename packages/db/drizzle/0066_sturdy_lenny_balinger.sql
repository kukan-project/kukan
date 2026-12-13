-- A NULL state already read as not active (no sign-in); deleted keeps that and lets an admin restore
UPDATE "user" SET "state" = 'deleted' WHERE "state" IS NULL;--> statement-breakpoint
UPDATE "user" SET "role" = 'user' WHERE "role" IS NULL;--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "role" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "state" SET NOT NULL;
