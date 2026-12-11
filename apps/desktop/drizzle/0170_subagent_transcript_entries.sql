CREATE TABLE IF NOT EXISTS `subagent_transcript_entries` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text NOT NULL,
	`event_id` text NOT NULL,
	`revision` integer NOT NULL,
	`entry` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `subagent_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `subagent_transcript_event_idx` ON `subagent_transcript_entries` (`run_id`,`event_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `subagent_transcript_page_idx` ON `subagent_transcript_entries` (`run_id`,`revision`);