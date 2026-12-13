CREATE TABLE "search_rebuild" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created" timestamp with time zone DEFAULT now() NOT NULL,
	"total" integer,
	"done" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"finished" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "search_rebuild_failure" (
	"rebuild_id" uuid NOT NULL,
	"resource_id" uuid NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "search_rebuild_failure_rebuild_id_resource_id_pk" PRIMARY KEY("rebuild_id","resource_id")
);
--> statement-breakpoint
ALTER TABLE "search_field_stats" ADD COLUMN "scored_avgdl" real;--> statement-breakpoint
ALTER TABLE "search_rebuild_failure" ADD CONSTRAINT "search_rebuild_failure_rebuild_id_search_rebuild_id_fk" FOREIGN KEY ("rebuild_id") REFERENCES "public"."search_rebuild"("id") ON DELETE cascade ON UPDATE no action;