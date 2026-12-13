CREATE TABLE "sso_link_refusal" (
	"user_id" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"refused" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sso_link_reservation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"email" text NOT NULL,
	"expires" timestamp with time zone NOT NULL,
	"created_by" text,
	"created" timestamp with time zone DEFAULT now() NOT NULL,
	"updated" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sso_link_reservation_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "sso_link_reservation_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "sso_provider" ADD COLUMN "link_domains" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "sso_link_refusal" ADD CONSTRAINT "sso_link_refusal_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sso_link_reservation" ADD CONSTRAINT "sso_link_reservation_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sso_link_reservation" ADD CONSTRAINT "sso_link_reservation_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_account_provider_account" ON "account" USING btree ("providerId","accountId");--> statement-breakpoint
-- Existing users were almost all created by a sysadmin: count their addresses as verified, so SSO linking keeps their passwords (ADR-076 §4)
UPDATE "user" SET "emailVerified" = true WHERE NOT "emailVerified";
