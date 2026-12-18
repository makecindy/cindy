ALTER TABLE `schedules` ADD `lifecycle` text DEFAULT 'oneshot' NOT NULL;--> statement-breakpoint
ALTER TABLE `schedules` ADD `resident_config` text;--> statement-breakpoint
ALTER TABLE `schedules` ADD `resident_lease` text;
