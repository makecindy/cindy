ALTER TABLE `sessions` ADD `pending_model_choice` text;
--> statement-breakpoint
CREATE TRIGGER "sessions_clear_pending_model_choice"
AFTER UPDATE OF "status" ON "sessions"
WHEN NEW."status" <> 'active' AND NEW."pending_model_choice" IS NOT NULL
BEGIN
  UPDATE "sessions" SET "pending_model_choice" = NULL WHERE "id" = NEW."id";
END;
