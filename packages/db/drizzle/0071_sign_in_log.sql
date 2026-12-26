CREATE TABLE "sign_in_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"event" varchar(20) NOT NULL,
	"method" varchar(20),
	"reason" varchar(30),
	"user_id" text,
	"ip_address" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sign_in_log" ADD CONSTRAINT "sign_in_log_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_sign_in_log_created" ON "sign_in_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_sign_in_log_user" ON "sign_in_log" USING btree ("user_id","created_at");