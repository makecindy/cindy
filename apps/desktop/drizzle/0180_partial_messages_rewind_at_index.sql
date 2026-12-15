DROP INDEX IF EXISTS `idx_messages_rewind_at`;--> statement-breakpoint
CREATE INDEX `idx_messages_rewind_at` ON `messages` (`rewind_at`) WHERE "messages"."rewind_at" IS NOT NULL;