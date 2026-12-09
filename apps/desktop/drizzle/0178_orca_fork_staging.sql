CREATE TABLE `orca_fork_staging` (
	`child_id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`files` text NOT NULL,
	`abandoned` integer DEFAULT false NOT NULL
);
