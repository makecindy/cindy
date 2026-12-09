ALTER TABLE `schedules` ADD `lifecycle` text DEFAULT 'oneshot' NOT NULL;--> statement-breakpoint
ALTER TABLE `schedules` ADD `resident_config` text;--> statement-breakpoint
CREATE TABLE `schedule_resident_leases` (
	`schedule_id` text PRIMARY KEY NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'stopped' NOT NULL,
	`pid` integer,
	`started_at` integer,
	`last_active_at` integer DEFAULT 0 NOT NULL,
	`restart_count` integer DEFAULT 0 NOT NULL,
	`restart_timestamps` text DEFAULT '[]' NOT NULL,
	`last_error` text,
	`updated_at` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`) ON UPDATE no action ON DELETE cascade
);
