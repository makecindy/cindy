CREATE TABLE IF NOT EXISTS `schedule_leases` (
	`schedule_id` text NOT NULL,
	`device_id` text NOT NULL,
	`status` text NOT NULL,
	`generation` integer NOT NULL,
	`holder_key` text,
	`pid` integer,
	`started_at` integer NOT NULL,
	`heartbeat_at` integer NOT NULL,
	`restart_count` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	PRIMARY KEY(`schedule_id`, `device_id`),
	FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
SELECT 1;
