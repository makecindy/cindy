CREATE TABLE `relocated_task_workdirs` (
	`relocated` integer DEFAULT false NOT NULL,
	`session_id` text PRIMARY KEY NOT NULL,
	`working_dir` text NOT NULL,
	`directory_identity` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
