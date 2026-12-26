CREATE TABLE "resource_version_file_metadata" (
	"version_id" uuid PRIMARY KEY NOT NULL,
	"status" varchar(20) NOT NULL,
	"reason" varchar(50),
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	"warning" text,
	"created" timestamp with time zone DEFAULT now() NOT NULL,
	"updated" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "resource_version_file_metadata" ADD CONSTRAINT "resource_version_file_metadata_version_id_resource_version_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."resource_version"("id") ON DELETE cascade ON UPDATE no action;