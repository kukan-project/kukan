CREATE TABLE "content_unit" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "content_unit_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"resource_id" uuid NOT NULL,
	"package_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"seq" integer NOT NULL,
	"source" smallint NOT NULL,
	"line_from" integer NOT NULL,
	"char_from" integer NOT NULL,
	"line_to" integer NOT NULL,
	"char_to" integer NOT NULL,
	"page_from" integer,
	"page_to" integer,
	"heading" text,
	"dl" smallint NOT NULL,
	"terms" integer[] NOT NULL,
	"tfs" smallint[] NOT NULL,
	"embedding" halfvec,
	"analyzer_version" smallint NOT NULL
);
--> statement-breakpoint
-- Keep the arrays in the row: reading a candidate section is then one heap page
ALTER TABLE "content_unit" ALTER COLUMN "terms" SET STORAGE MAIN, ALTER COLUMN "tfs" SET STORAGE MAIN;--> statement-breakpoint
CREATE TABLE "package_search" (
	"package_id" uuid PRIMARY KEY NOT NULL,
	"term_set" integer[] NOT NULL,
	"meta_terms" integer[] NOT NULL,
	"meta_tfs" smallint[] NOT NULL,
	"meta_dl" smallint[] NOT NULL,
	"tags" text[] NOT NULL,
	"name" text NOT NULL,
	"organization" text,
	"owner_org_id" uuid,
	"creator_user_id" text,
	"license_id" text,
	"groups" text[] NOT NULL,
	"extras_pairs" text[] NOT NULL,
	"formats" text[] NOT NULL,
	"resource_extras_pairs" text[] NOT NULL,
	"vocab_meanings" text[] NOT NULL,
	"area_roots" text[] NOT NULL,
	"area_places" text[] NOT NULL,
	"private" boolean NOT NULL,
	"state" text NOT NULL,
	"created" timestamp with time zone,
	"updated" timestamp with time zone,
	"analyzer_version" smallint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_field_stats" (
	"field" smallint PRIMARY KEY NOT NULL,
	"n" integer NOT NULL,
	"avgdl" real NOT NULL,
	"updated" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_term" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "search_term_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"lexeme" text NOT NULL,
	CONSTRAINT "search_term_lexeme_unique" UNIQUE("lexeme")
);
--> statement-breakpoint
CREATE TABLE "search_term_df" (
	"term_id" integer NOT NULL,
	"field" smallint NOT NULL,
	"df" integer NOT NULL,
	CONSTRAINT "search_term_df_field_term_id_pk" PRIMARY KEY("field","term_id")
);
--> statement-breakpoint
CREATE TABLE "unit_term_top" (
	"term_id" integer NOT NULL,
	"unit_id" bigint NOT NULL,
	"resource_id" uuid NOT NULL,
	"impact" real NOT NULL
);
--> statement-breakpoint
ALTER TABLE "resource" ADD COLUMN "search_terms" integer[];--> statement-breakpoint
ALTER TABLE "resource" ADD COLUMN "search_tfs" smallint[];--> statement-breakpoint
ALTER TABLE "resource" ADD COLUMN "search_dl" smallint[];--> statement-breakpoint
ALTER TABLE "resource" ADD COLUMN "search_analyzer_version" smallint;--> statement-breakpoint
ALTER TABLE "content_unit" ADD CONSTRAINT "content_unit_resource_id_resource_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."resource"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "package_search" ADD CONSTRAINT "package_search_package_id_package_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."package"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unit_term_top" ADD CONSTRAINT "unit_term_top_resource_id_resource_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."resource"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_content_unit_terms" ON "content_unit" USING gin ("terms") WITH (fastupdate=false);--> statement-breakpoint
CREATE INDEX "idx_content_unit_resource" ON "content_unit" USING btree ("resource_id","seq");--> statement-breakpoint
CREATE INDEX "idx_content_unit_package" ON "content_unit" USING btree ("package_id");--> statement-breakpoint
CREATE INDEX "idx_package_search_term_set" ON "package_search" USING gin ("term_set") WITH (fastupdate=false);--> statement-breakpoint
CREATE INDEX "idx_package_search_tags" ON "package_search" USING gin ("tags") WITH (fastupdate=false);--> statement-breakpoint
CREATE INDEX "idx_unit_term_top_term" ON "unit_term_top" USING btree ("term_id","impact" DESC) INCLUDE ("unit_id","resource_id");--> statement-breakpoint
CREATE INDEX "idx_unit_term_top_resource" ON "unit_term_top" USING btree ("resource_id");