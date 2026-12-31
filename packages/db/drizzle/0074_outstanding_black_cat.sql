CREATE TABLE "malware_scan_hold" (
	"storage_key" text PRIMARY KEY NOT NULL,
	"resource_id" uuid NOT NULL,
	"hash" text,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resource_malware_scan" (
	"resource_id" uuid NOT NULL,
	"hash" text NOT NULL,
	"status" varchar(20) NOT NULL,
	"threat" text,
	"reason" varchar(50),
	"scanned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"released_by" text,
	CONSTRAINT "resource_malware_scan_resource_id_hash_pk" PRIMARY KEY("resource_id","hash")
);
--> statement-breakpoint
ALTER TABLE "malware_scan_hold" ADD CONSTRAINT "malware_scan_hold_resource_id_resource_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."resource"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_malware_scan" ADD CONSTRAINT "resource_malware_scan_resource_id_resource_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."resource"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_malware_scan" ADD CONSTRAINT "resource_malware_scan_released_by_user_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_malware_scan_hold_resource" ON "malware_scan_hold" USING btree ("resource_id");