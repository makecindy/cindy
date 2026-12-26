CREATE TABLE `video_settlements` (
	`ref` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`task_id` text NOT NULL,
	`gateway_origin` text NOT NULL,
	`poll_path` text NOT NULL,
	`model` text NOT NULL,
	`provider_name` text,
	`session_id` text,
	`user_client_id` text,
	`schedule_id` text,
	`created_at` integer NOT NULL,
	`observed_at` integer NOT NULL,
	`attempt` integer NOT NULL,
	`next_check_at` integer,
	`currency` text NOT NULL,
	`state` text NOT NULL,
	`charged_amount` text,
	`settlement_id` text,
	`outcome` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `video_settlements_owner_task_idx` ON `video_settlements` (`owner`,`gateway_origin`,`poll_path`);--> statement-breakpoint
CREATE INDEX `video_settlements_owner_due_idx` ON `video_settlements` (`owner`,`state`,`next_check_at`);--> statement-breakpoint
CREATE INDEX `video_settlements_owner_turn_idx` ON `video_settlements` (`owner`,`session_id`,`user_client_id`);