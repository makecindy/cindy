import type Database from 'better-sqlite3';

import { CJK_SEG_SQL_FN, cjkSeg } from './cjkSeg';

const FTS_ROLE_WHITELIST = "('user', 'assistant', 'ask_user', 'plan_review')";
const CJK_SEG_FUNCTION_GUARD = `NOT EXISTS (SELECT 1 FROM pragma_function_list WHERE name='${CJK_SEG_SQL_FN}')`;

export function registerCjkSeg(db: Database.Database): void {
  db.function(CJK_SEG_SQL_FN, { deterministic: true }, (value: unknown) => cjkSeg(value));
  installCjkSegTempTriggers(db);
}

export function assertCjkSegRegistered(db: Database.Database): void {
  const row = db.prepare(`SELECT ${CJK_SEG_SQL_FN}(?) AS v`).get('探针') as { v: string };
  if (row?.v !== '探 针') {
    throw new Error(`${CJK_SEG_SQL_FN} probe failed: expected '探 针', got ${JSON.stringify(row?.v)}`);
  }
}

const CJK_TEMP_TRIGGER_NAMES = ['messages_fts_insert_cjk', 'messages_fts_update_cjk'] as const;

export function cjkFtsTempTriggersInstalled(db: Database.Database): boolean {
  const rows = db
    .prepare(
      `SELECT name FROM temp.sqlite_master WHERE type='trigger' AND name IN (${CJK_TEMP_TRIGGER_NAMES.map(() => '?').join(',')})`,
    )
    .all(...CJK_TEMP_TRIGGER_NAMES) as Array<{ name: string }>;
  return rows.length === CJK_TEMP_TRIGGER_NAMES.length;
}

export function ensureCjkFtsTempTriggersInstalled(db: Database.Database): void {
  if (!tableExists(db, 'messages') || !tableExists(db, 'messages_fts') || !tableExists(db, 'messages_fts_rows')) {
    return;
  }
  if (cjkFtsTempTriggersInstalled(db)) return;
  installCjkSegTempTriggers(db);
  if (!cjkFtsTempTriggersInstalled(db)) {
    throw new Error(
      'cjk_seg temp triggers failed to install after retry; refusing to start with a silently-unindexed messages table (#3841)',
    );
  }
}

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name);
}

export function installCjkSegTempTriggers(db: Database.Database): void {
  if (!tableExists(db, 'messages') || !tableExists(db, 'messages_fts') || !tableExists(db, 'messages_fts_rows')) {
    return;
  }

  db.exec('DROP TRIGGER IF EXISTS temp.messages_fts_insert_cjk;');
  db.exec('DROP TRIGGER IF EXISTS temp.messages_fts_update_cjk;');

  db.exec(`
    CREATE TEMP TRIGGER messages_fts_insert_cjk
    AFTER INSERT ON messages
    WHEN new.rewind_at IS NULL AND new.role IN ${FTS_ROLE_WHITELIST}
    BEGIN
      INSERT OR IGNORE INTO messages_fts_rows(message_id) VALUES (new.id);
      INSERT OR REPLACE INTO messages_fts(rowid, message_id, session_id, role, content)
        SELECT fts_rowid, new.id, new.session_id, new.role, ${CJK_SEG_SQL_FN}(new.content)
        FROM messages_fts_rows
        WHERE message_id = new.id;
    END;
  `);

  db.exec(`
    CREATE TEMP TRIGGER messages_fts_update_cjk
    AFTER UPDATE OF id, session_id, role, content, rewind_at ON messages
    WHEN old.id IS NOT new.id
      OR old.session_id IS NOT new.session_id
      OR old.role IS NOT new.role
      OR old.content IS NOT new.content
      OR old.rewind_at IS NOT new.rewind_at
    BEGIN
      DELETE FROM messages_fts
        WHERE rowid = (
          SELECT fts_rowid FROM messages_fts_rows WHERE message_id = old.id
        );
      UPDATE messages_fts_rows
        SET message_id = new.id
        WHERE message_id = old.id AND old.id IS NOT new.id;
      INSERT OR IGNORE INTO messages_fts_rows(message_id)
        SELECT new.id
        WHERE new.rewind_at IS NULL AND new.role IN ${FTS_ROLE_WHITELIST};
      INSERT OR REPLACE INTO messages_fts(rowid, message_id, session_id, role, content)
        SELECT fts_rowid, new.id, new.session_id, new.role, ${CJK_SEG_SQL_FN}(new.content)
        FROM messages_fts_rows
        WHERE message_id = new.id
          AND new.rewind_at IS NULL
          AND new.role IN ${FTS_ROLE_WHITELIST};
    END;
  `);
}

export function createMessagesFtsPersistentTriggers(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER messages_fts_insert
    AFTER INSERT ON messages
    WHEN new.rewind_at IS NULL AND new.role IN ${FTS_ROLE_WHITELIST}
      AND ${CJK_SEG_FUNCTION_GUARD}
    BEGIN
      INSERT OR IGNORE INTO messages_fts_rows(message_id) VALUES (new.id);
      INSERT OR REPLACE INTO messages_fts(rowid, message_id, session_id, role, content)
        SELECT fts_rowid, new.id, new.session_id, new.role, new.content
        FROM messages_fts_rows
        WHERE message_id = new.id;
    END;
  `);

  db.exec(`
    CREATE TRIGGER messages_fts_delete
    AFTER DELETE ON messages
    BEGIN
      DELETE FROM messages_fts
        WHERE rowid = (
          SELECT fts_rowid FROM messages_fts_rows WHERE message_id = old.id
        );
      DELETE FROM messages_fts_rows WHERE message_id = old.id;
    END;
  `);

  db.exec(`
    CREATE TRIGGER messages_fts_update
    AFTER UPDATE OF id, session_id, role, content, rewind_at ON messages
    WHEN (old.id IS NOT new.id
      OR old.session_id IS NOT new.session_id
      OR old.role IS NOT new.role
      OR old.content IS NOT new.content
      OR old.rewind_at IS NOT new.rewind_at)
      AND ${CJK_SEG_FUNCTION_GUARD}
    BEGIN
      DELETE FROM messages_fts
        WHERE rowid = (
          SELECT fts_rowid FROM messages_fts_rows WHERE message_id = old.id
        );
      UPDATE messages_fts_rows
        SET message_id = new.id
        WHERE message_id = old.id AND old.id IS NOT new.id;
      INSERT OR IGNORE INTO messages_fts_rows(message_id)
        SELECT new.id
        WHERE new.rewind_at IS NULL AND new.role IN ${FTS_ROLE_WHITELIST};
      INSERT OR REPLACE INTO messages_fts(rowid, message_id, session_id, role, content)
        SELECT fts_rowid, new.id, new.session_id, new.role, new.content
        FROM messages_fts_rows
        WHERE message_id = new.id
          AND new.rewind_at IS NULL
          AND new.role IN ${FTS_ROLE_WHITELIST};
    END;
  `);
}
