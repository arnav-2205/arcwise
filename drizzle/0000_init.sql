CREATE TYPE "public"."analysis_status" AS ENUM('queued', 'running', 'completed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."cost_basis" AS ENUM('estimated', 'measured');--> statement-breakpoint
CREATE TYPE "public"."experiment_decision" AS ENUM('validated', 'inconclusive', 'failed');--> statement-breakpoint
CREATE TYPE "public"."experiment_status" AS ENUM('queued', 'running', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."feedback_status" AS ENUM('accepted', 'false_positive', 'fixed');--> statement-breakpoint
CREATE TYPE "public"."finding_kind" AS ENUM('confirmed', 'potential');--> statement-breakpoint
CREATE TYPE "public"."finding_source" AS ENUM('rule', 'llm');--> statement-breakpoint
CREATE TYPE "public"."provider" AS ENUM('openai', 'anthropic');--> statement-breakpoint
CREATE TYPE "public"."recommendation_status" AS ENUM('estimated', 'testing', 'validated', 'inconclusive', 'failed');--> statement-breakpoint
CREATE TYPE "public"."repo_source" AS ENUM('github', 'sample');--> statement-breakpoint
CREATE TABLE "analyses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"branch" text NOT NULL,
	"commit_sha" text,
	"status" "analysis_status" DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"seq" bigint DEFAULT 0 NOT NULL,
	"stages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"error_code" text,
	"error_message" text,
	"worker_id" text,
	"idempotency_key" text,
	"overview" jsonb,
	"graph_metrics" jsonb,
	"flows" jsonb,
	"warnings" jsonb,
	"llm_usage" jsonb,
	"pricing_snapshot" jsonb,
	"changes" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"heartbeat_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"event_type" text NOT NULL,
	"resource_type" text,
	"resource_id" text,
	"request_id" text,
	"ip_hash" text,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "code_symbols" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"file_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"is_async" boolean DEFAULT false NOT NULL,
	"is_exported" boolean DEFAULT false NOT NULL,
	"parent" text
);
--> statement-breakpoint
CREATE TABLE "dependency_edges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_id" uuid NOT NULL,
	"from_file_id" uuid NOT NULL,
	"to_file_id" uuid,
	"specifier" text NOT NULL,
	"kind" text NOT NULL,
	"certainty" text NOT NULL,
	"external_package" text,
	"type_only" boolean DEFAULT false NOT NULL,
	"line" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evaluation_experiments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"recommendation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"status" "experiment_status" DEFAULT 'queued' NOT NULL,
	"inputs_source" text NOT NULL,
	"n_submitted" integer DEFAULT 0 NOT NULL,
	"config" jsonb,
	"decision" "experiment_decision",
	"reason" text,
	"method" text,
	"n_usable" integer,
	"min_n" integer,
	"mean_diff" numeric,
	"ci_low" numeric,
	"ci_high" numeric,
	"delta_margin" numeric,
	"alpha" numeric,
	"seed" bigint,
	"baseline_mean" numeric,
	"candidate_mean" numeric,
	"latency" jsonb,
	"cost" jsonb,
	"details" jsonb,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "evaluation_samples" (
	"experiment_id" uuid NOT NULL,
	"idx" integer NOT NULL,
	"baseline_score" numeric,
	"candidate_score" numeric,
	"baseline_latency_ms" numeric,
	"candidate_latency_ms" numeric,
	"baseline_cost_usd" numeric,
	"candidate_cost_usd" numeric,
	CONSTRAINT "evaluation_samples_experiment_id_idx_pk" PRIMARY KEY("experiment_id","idx")
);
--> statement-breakpoint
CREATE TABLE "finding_feedback" (
	"user_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"status" "feedback_status" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finding_feedback_user_id_repository_id_fingerprint_pk" PRIMARY KEY("user_id","repository_id","fingerprint")
);
--> statement-breakpoint
CREATE TABLE "findings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_id" uuid NOT NULL,
	"file_id" uuid,
	"file_path" text NOT NULL,
	"rule_id" text NOT NULL,
	"rule_slug" text,
	"title" text NOT NULL,
	"severity" text NOT NULL,
	"confidence" text NOT NULL,
	"kind" "finding_kind" DEFAULT 'potential' NOT NULL,
	"category" text NOT NULL,
	"source" "finding_source" DEFAULT 'rule' NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"evidence" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"why" text DEFAULT '' NOT NULL,
	"remediation" text,
	"cwe" text,
	"fix" jsonb,
	"note" text,
	"fingerprint" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "llm_call_sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_id" uuid NOT NULL,
	"file_path" text NOT NULL,
	"fn" text NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"provider" text NOT NULL,
	"api" text NOT NULL,
	"model" text NOT NULL,
	"model_resolved" text NOT NULL,
	"in_loop" boolean DEFAULT false NOT NULL,
	"max_tokens" integer,
	"streaming" boolean DEFAULT false NOT NULL,
	"tools" boolean DEFAULT false NOT NULL,
	"has_timeout" boolean DEFAULT false NOT NULL,
	"has_retry" boolean DEFAULT false NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens_source" text NOT NULL,
	"calls_per_month" numeric DEFAULT 0 NOT NULL,
	"calls_source" text NOT NULL,
	"cost_basis" "cost_basis" DEFAULT 'estimated' NOT NULL,
	"monthly_cost_usd" numeric,
	"flags" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"quality" text NOT NULL,
	"prompt_id" uuid
);
--> statement-breakpoint
CREATE TABLE "prompts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_id" uuid NOT NULL,
	"name" text NOT NULL,
	"file_path" text NOT NULL,
	"line" integer DEFAULT 0 NOT NULL,
	"text_redacted" text NOT NULL,
	"tokens" integer DEFAULT 0 NOT NULL,
	"static" boolean DEFAULT true NOT NULL,
	"source" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" "provider" NOT NULL,
	"sealed" jsonb NOT NULL,
	"last4" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recommendations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_id" uuid NOT NULL,
	"call_site_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"saving_low" numeric,
	"saving_high" numeric,
	"assumptions" jsonb,
	"quality_risk" text NOT NULL,
	"confidence" text,
	"status" "recommendation_status" DEFAULT 'estimated' NOT NULL,
	"change" jsonb,
	"candidate" jsonb,
	"replayable" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"source" "repo_source" NOT NULL,
	"owner" text NOT NULL,
	"name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_agent" text,
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "source_contents" (
	"file_id" uuid PRIMARY KEY NOT NULL,
	"content_gz" "bytea" NOT NULL,
	"size_bytes" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_id" uuid NOT NULL,
	"path" text NOT NULL,
	"language" text NOT NULL,
	"parser" text NOT NULL,
	"loc" integer DEFAULT 0 NOT NULL,
	"content_hash" text,
	"layer" text,
	"summary" text,
	"plain" text,
	"summary_source" text,
	"side_effects" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"in_cycle" boolean DEFAULT false NOT NULL,
	"is_test" boolean DEFAULT false NOT NULL,
	"parse_errors" integer DEFAULT 0 NOT NULL,
	"skipped" text
);
--> statement-breakpoint
CREATE TABLE "usage_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_id" uuid NOT NULL,
	"name" text NOT NULL,
	"format" text NOT NULL,
	"rows" integer NOT NULL,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"currency" text NOT NULL,
	"fx_rate" numeric NOT NULL,
	"fx_as_of" date NOT NULL,
	"default_delta" numeric NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text,
	"name" text,
	"password_hash" text,
	"github_id" text,
	"avatar_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_github_id_unique" UNIQUE("github_id"),
	CONSTRAINT "users_identity_chk" CHECK ("users"."email" IS NOT NULL OR "users"."github_id" IS NOT NULL),
	CONSTRAINT "users_email_lower_chk" CHECK ("users"."email" IS NULL OR "users"."email" = lower("users"."email"))
);
--> statement-breakpoint
ALTER TABLE "analyses" ADD CONSTRAINT "analyses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analyses" ADD CONSTRAINT "analyses_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_symbols" ADD CONSTRAINT "code_symbols_file_id_source_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."source_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dependency_edges" ADD CONSTRAINT "dependency_edges_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dependency_edges" ADD CONSTRAINT "dependency_edges_from_file_id_source_files_id_fk" FOREIGN KEY ("from_file_id") REFERENCES "public"."source_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dependency_edges" ADD CONSTRAINT "dependency_edges_to_file_id_source_files_id_fk" FOREIGN KEY ("to_file_id") REFERENCES "public"."source_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evaluation_experiments" ADD CONSTRAINT "evaluation_experiments_recommendation_id_recommendations_id_fk" FOREIGN KEY ("recommendation_id") REFERENCES "public"."recommendations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evaluation_experiments" ADD CONSTRAINT "evaluation_experiments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evaluation_samples" ADD CONSTRAINT "evaluation_samples_experiment_id_evaluation_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."evaluation_experiments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finding_feedback" ADD CONSTRAINT "finding_feedback_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finding_feedback" ADD CONSTRAINT "finding_feedback_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_file_id_source_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."source_files"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_call_sites" ADD CONSTRAINT "llm_call_sites_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_call_sites" ADD CONSTRAINT "llm_call_sites_prompt_id_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."prompts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prompts" ADD CONSTRAINT "prompts_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_keys" ADD CONSTRAINT "provider_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_call_site_id_llm_call_sites_id_fk" FOREIGN KEY ("call_site_id") REFERENCES "public"."llm_call_sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_contents" ADD CONSTRAINT "source_contents_file_id_source_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."source_files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_files" ADD CONSTRAINT "source_files_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_imports" ADD CONSTRAINT "usage_imports_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "analyses_user_idempotency_uq" ON "analyses" USING btree ("user_id","idempotency_key") WHERE "analyses"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "analyses_user_created_idx" ON "analyses" USING btree ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "analyses_repo_created_idx" ON "analyses" USING btree ("repository_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "analyses_active_idx" ON "analyses" USING btree ("status","heartbeat_at") WHERE "analyses"."status" IN ('queued','running');--> statement-breakpoint
CREATE INDEX "audit_user_created_idx" ON "audit_events" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_type_created_idx" ON "audit_events" USING btree ("event_type","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "code_symbols_file_idx" ON "code_symbols" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "edges_analysis_from_idx" ON "dependency_edges" USING btree ("analysis_id","from_file_id");--> statement-breakpoint
CREATE INDEX "edges_analysis_to_idx" ON "dependency_edges" USING btree ("analysis_id","to_file_id");--> statement-breakpoint
CREATE INDEX "edges_analysis_external_idx" ON "dependency_edges" USING btree ("analysis_id","external_package") WHERE "dependency_edges"."external_package" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "experiments_rec_created_idx" ON "evaluation_experiments" USING btree ("recommendation_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "experiments_user_created_idx" ON "evaluation_experiments" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "findings_analysis_fingerprint_uq" ON "findings" USING btree ("analysis_id","fingerprint");--> statement-breakpoint
CREATE INDEX "findings_analysis_severity_idx" ON "findings" USING btree ("analysis_id","severity");--> statement-breakpoint
CREATE INDEX "call_sites_analysis_idx" ON "llm_call_sites" USING btree ("analysis_id");--> statement-breakpoint
CREATE INDEX "prompts_analysis_idx" ON "prompts" USING btree ("analysis_id");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_keys_user_provider_uq" ON "provider_keys" USING btree ("user_id","provider");--> statement-breakpoint
CREATE INDEX "recommendations_analysis_idx" ON "recommendations" USING btree ("analysis_id");--> statement-breakpoint
CREATE INDEX "recommendations_call_site_idx" ON "recommendations" USING btree ("call_site_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repositories_user_source_owner_name_uq" ON "repositories" USING btree ("user_id","source","owner","name");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "source_files_analysis_path_uq" ON "source_files" USING btree ("analysis_id","path");--> statement-breakpoint
CREATE INDEX "usage_imports_analysis_idx" ON "usage_imports" USING btree ("analysis_id");