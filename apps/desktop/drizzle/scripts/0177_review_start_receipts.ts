import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER review_start_receipts_delete_source AFTER UPDATE OF status ON sessions
    WHEN NEW.status = 'deleted'
    BEGIN
      DELETE FROM review_start_receipts WHERE source_session_id = NEW.id;
    END;
    CREATE TRIGGER review_start_receipts_clear_history AFTER UPDATE OF cleared_at ON sessions
    WHEN NEW.cleared_at IS NOT NULL AND (OLD.cleared_at IS NULL OR NEW.cleared_at > OLD.cleared_at)
    BEGIN
      DELETE FROM messages WHERE session_id = NEW.id AND client_id = 'review:source-lease:v1'
        AND content IN (SELECT original_token FROM review_start_receipts
          WHERE source_session_id = NEW.id AND phase = 'reserved' AND created_at <= NEW.cleared_at);
      DELETE FROM review_start_receipts WHERE source_session_id = NEW.id AND created_at <= NEW.cleared_at;
    END;
  `);
}

module.exports = { run };
