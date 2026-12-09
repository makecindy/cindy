CREATE TABLE `orca_fork_checkpoints` (
	`id` integer PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`lead_session_id` text NOT NULL,
	`message_id` text,
	`recorded_at` integer NOT NULL,
	`worker_permission_mode` text NOT NULL,
	`roster` text NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `orca_teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_orca_fork_message` ON `orca_fork_checkpoints` (`message_id`);--> statement-breakpoint
CREATE INDEX `idx_orca_fork_team` ON `orca_fork_checkpoints` (`team_id`,`id`);
--> statement-breakpoint
CREATE TABLE `orca_fork_tracked_sessions` (
  `session_id` text NOT NULL,
  `team_id` text NOT NULL,
  PRIMARY KEY(`session_id`, `team_id`),
  FOREIGN KEY (`team_id`) REFERENCES `orca_teams`(`id`) ON UPDATE no action ON DELETE cascade
);
