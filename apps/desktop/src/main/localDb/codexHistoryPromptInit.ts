import type Database from 'better-sqlite3';

import { createLogger } from '../logger';

const log = createLogger('localDb/codex-history-prompt-init');
const LEGACY_INIT_META_KEY = 'codex_history_has_product_prompt_initialized_v1';
const CINDY_MEMORY_PROMPT_RESET_META_KEY = 'codex_history_cindy_memory_prompt_reset_v2';
const PRODUCT_PROMPT_REVISION_META_KEY = 'codex_history_product_prompt_revision';

export const CODEX_PRODUCT_PROMPT_REVISION = '3';

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  return rows.some((row) => row.name === column);
}

export function initializeCodexHistoryPromptState(db: Database.Database): void {
  if (!hasColumn(db, 'sessions', 'codex_history_has_product_prompt')) {
    log.warn('codex history prompt state init skipped: column missing');
    return;
  }

  const readMeta = (key: string): string | null | undefined => {
    const row = db
      .prepare(`SELECT value FROM migration_meta WHERE key=?`)
      .get(key) as { value: string | null } | undefined;
    return row?.value;
  };
  const writeMeta = (key: string, value = 'done'): void => {
    db
      .prepare(
        `INSERT INTO migration_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .run(key, value);
  };

  if (readMeta(LEGACY_INIT_META_KEY) !== 'done') {
    const updated = db.transaction(() => {
      const result = db
        .prepare(`
          UPDATE sessions
          SET codex_history_has_product_prompt = 1
          WHERE codex_history_has_product_prompt IS NULL
        `)
        .run();
      writeMeta(LEGACY_INIT_META_KEY);
      return result.changes;
    })();
    log.info('codex history prompt state initialized', { updated });
  }

  if (readMeta(CINDY_MEMORY_PROMPT_RESET_META_KEY) !== 'done') {
    const updated = db.transaction(() => {
      const result = db
        .prepare(`
          UPDATE sessions
          SET codex_history_has_product_prompt = 0
          WHERE codex_history_has_product_prompt = 1
        `)
        .run();
      writeMeta(CINDY_MEMORY_PROMPT_RESET_META_KEY);
      return result.changes;
    })();
    log.info('codex history prompt state reset for cindy_memory rename', { updated });
  }

  if (readMeta(PRODUCT_PROMPT_REVISION_META_KEY) !== CODEX_PRODUCT_PROMPT_REVISION) {
    const updated = db.transaction(() => {
      const result = db
        .prepare(`
          UPDATE sessions
          SET codex_history_has_product_prompt = 0
          WHERE codex_history_has_product_prompt = 1
        `)
        .run();
      writeMeta(PRODUCT_PROMPT_REVISION_META_KEY, CODEX_PRODUCT_PROMPT_REVISION);
      return result.changes;
    })();
    log.info('codex history prompt state reset for product prompt revision', {
      revision: CODEX_PRODUCT_PROMPT_REVISION,
      updated,
    });
  }
}
