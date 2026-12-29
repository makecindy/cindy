CREATE TABLE `orca_team_links` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`member_a_session_id` text NOT NULL,
	`member_b_session_id` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`decision_source` text DEFAULT 'lead' NOT NULL,
	`link_epoch` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `orca_teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_a_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`member_b_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "orca_team_links_pair_order" CHECK("orca_team_links"."member_a_session_id" < "orca_team_links"."member_b_session_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_orca_team_links_pair` ON `orca_team_links` (`team_id`,`member_a_session_id`,`member_b_session_id`);--> statement-breakpoint
CREATE INDEX `idx_orca_team_links_team_status` ON `orca_team_links` (`team_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_orca_team_links_a_status` ON `orca_team_links` (`member_a_session_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_orca_team_links_b_status` ON `orca_team_links` (`member_b_session_id`,`status`);--> statement-breakpoint
CREATE TABLE `orca_team_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`sender_session_id` text NOT NULL,
	`recipient_session_id` text NOT NULL,
	`request_id` text NOT NULL,
	`channel_kind` text DEFAULT 'peer' NOT NULL,
	`link_epoch` integer,
	`message_kind` text DEFAULT 'request' NOT NULL,
	`expects_reply` integer DEFAULT true NOT NULL,
	`references_json` text,
	`assignment_id` text,
	`body` text NOT NULL,
	`delivery_mode` text DEFAULT 'queue' NOT NULL,
	`delivery_status` text DEFAULT 'pending' NOT NULL,
	`merged_into_message_id` text,
	`error_code` text,
	`error_message` text,
	`void_notified_at` integer,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `orca_teams`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`sender_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`recipient_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "orca_team_messages_channel_epoch" CHECK(("orca_team_messages"."channel_kind" = 'peer' AND "orca_team_messages"."link_epoch" IS NOT NULL AND "orca_team_messages"."link_epoch" > 0) OR ("orca_team_messages"."channel_kind" = 'lead_report' AND "orca_team_messages"."link_epoch" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_orca_team_messages_sender_request` ON `orca_team_messages` (`team_id`,`sender_session_id`,`request_id`);--> statement-breakpoint
CREATE INDEX `idx_orca_team_messages_team_channel_request` ON `orca_team_messages` (`team_id`,`channel_kind`,`request_id`);--> statement-breakpoint
CREATE INDEX `idx_orca_team_messages_recipient_status` ON `orca_team_messages` (`team_id`,`recipient_session_id`,`delivery_status`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_orca_team_messages_sender_created` ON `orca_team_messages` (`team_id`,`sender_session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_orca_team_messages_recipient_epoch` ON `orca_team_messages` (`team_id`,`recipient_session_id`,`link_epoch`,`delivery_status`);--> statement-breakpoint
CREATE INDEX `idx_orca_team_messages_merged_into` ON `orca_team_messages` (`merged_into_message_id`);