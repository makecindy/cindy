CREATE TABLE `plugin_call_records` (
	`call_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`tool_use_id` text,
	`ghost_id` text NOT NULL,
	`logical_ghost_id` text NOT NULL,
	`plugin_name` text NOT NULL,
	`tool_name` text NOT NULL,
	`status` text NOT NULL,
	`execution_id` text,
	`error_code` text,
	`boot_generation` text NOT NULL,
	`created_at` integer NOT NULL,
	`dispatched_at` integer,
	`accepted_at` integer,
	`cancelled_at` integer,
	`settled_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `plugin_call_records_tool_idx` ON `plugin_call_records` (`session_id`,`tool_use_id`);--> statement-breakpoint
CREATE INDEX `plugin_call_records_task_idx` ON `plugin_call_records` (`session_id`,`created_at`,`call_id`);