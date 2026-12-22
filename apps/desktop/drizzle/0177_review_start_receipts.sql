CREATE TABLE `review_start_receipts` (
	`source_session_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`child_id` text NOT NULL,
	`card_id` text NOT NULL,
	`owner_scope` text NOT NULL,
	`original_token` text NOT NULL,
	`holder_token` text,
	`phase` text NOT NULL,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`publish_basis` text,
	`outcome` text,
	PRIMARY KEY(`source_session_id`, `operation_id`),
	FOREIGN KEY (`source_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "review_start_basis_envelope" CHECK("review_start_receipts"."publish_basis" IS NULL OR (
    length(CAST("review_start_receipts"."publish_basis" AS BLOB)) <= 1048576 AND json_valid("review_start_receipts"."publish_basis")
    AND json_type("review_start_receipts"."publish_basis", '$.version') IS 'integer' AND json_extract("review_start_receipts"."publish_basis", '$.version') > 0)),
	CONSTRAINT "review_start_outcome_envelope" CHECK("review_start_receipts"."outcome" IS NULL OR (
    length(CAST("review_start_receipts"."outcome" AS BLOB)) <= 1048576 AND json_valid("review_start_receipts"."outcome")
    AND json_type("review_start_receipts"."outcome", '$.version') IS 'integer' AND json_extract("review_start_receipts"."outcome", '$.version') > 0))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_review_start_receipts_child` ON `review_start_receipts` (`child_id`);