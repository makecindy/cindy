import type Database from 'better-sqlite3';

import { createLogger } from '../logger.js';
import { isTimestampTitle, makeTitle } from './sources/common.js';

const USER_MESSAGES_TO_TRY = 3;
const log = createLogger('localDb/importedTitleRepair');

interface CandidateRow {
  id: string;
  title: string;
  source: string;
}

function needsRepair(row: CandidateRow): boolean {
  const title = row.title.trim();
  return /^<system-reminder(?:[\s>]|$)/i.test(title) || (row.source === 'workbuddy' && isTimestampTitle(title));
}

function userMessageText(content: string): string {
  try {
    const value = JSON.parse(content) as unknown;
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string') {
      return (value as { text: string }).text;
    }
  } catch {
  }
  return '';
}

function hasTable(db: Database.Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

export function repairImportedSessionTitles(db: Database.Database): number {
  if (!hasTable(db, 'session_imports') || !hasTable(db, 'messages')) return 0;
  const candidates = (db.prepare(`
    SELECT s.id, s.title, i.source
    FROM sessions s
    JOIN session_imports i ON i.session_id = s.id
    WHERE s.status != 'deleted' AND i.source != 'shared'
      AND (s.title LIKE '<system-reminder%' OR (i.source = 'workbuddy' AND s.title GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'))
  `).all() as CandidateRow[]).filter(needsRepair);
  if (candidates.length === 0) return 0;

  const firstUserMessages = db.prepare(`
    SELECT content FROM messages
    WHERE session_id = ? AND role = 'user'
    ORDER BY created_at, id
    LIMIT ${USER_MESSAGES_TO_TRY}
  `);
  const update = db.prepare('UPDATE sessions SET title = ? WHERE id = ? AND title = ?');
  return db.transaction(() => {
    let changed = 0;
    for (const row of candidates) {
      let title = '';
      for (const m of firstUserMessages.all(row.id) as Array<{ content: string }>) {
        title = makeTitle(userMessageText(m.content), '');
        if (title) break;
      }
      if (title && title !== row.title) changed += update.run(title, row.id, row.title).changes;
    }
    return changed;
  })();
}

export function repairImportedSessionTitlesAtStartup(db: Database.Database): void {
  try {
    const repaired = repairImportedSessionTitles(db);
    if (repaired > 0) log.info(JSON.stringify({ event: 'importedTitleRepair', repaired }));
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    log.warn(JSON.stringify({ event: 'importedTitleRepairFailed', code: typeof code === 'string' ? code : 'UNKNOWN' }));
  }
}
