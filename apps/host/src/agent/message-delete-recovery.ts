import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { latestVisiblePreviewRow } from '../../../desktop/src/main/localDb/latestMessageText.js';
import { extractMessagePreview } from '../../../desktop/src/main/localDb/mapper.js';
import { recomputePrRefsForSession } from '../../../desktop/src/main/git-context/prRefsStore.js';

interface DeletedRow { id: string; clientId: string; sessionId: string; rowid: number }

export function createMessageDeleteRecovery(ports: {
  capture(): CurrentDbClientSnapshot | null;
  captureAdmission(): () => void;
  publish(event: Record<string, unknown>): void;
  warn(message: string): void;
}) {
  const scans = new WeakMap<CurrentDbClientSnapshot, Promise<void>>();
  const rescan = new WeakSet<CurrentDbClientSnapshot>();
  const check = (owner: CurrentDbClientSnapshot, admit: () => void) => {
    admit();
    if (ports.capture() !== owner) throw new Error('Message cleanup account changed');
  };
  async function repair(owner: CurrentDbClientSnapshot, rows: DeletedRow[], admit: () => void) {
    const assertCurrent = () => check(owner, admit);
    const db = owner.client;
    for (const row of rows) {
      await db.exec(`DELETE FROM media_refs WHERE ref_kind = 'message' AND ref_id IN (?, ?)
        AND (origin_session_id IS NULL OR origin_session_id = ?)
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.rewind_at IS NULL
          AND (m.id = media_refs.ref_id OR m.client_id = media_refs.ref_id)
          AND (media_refs.origin_session_id IS NULL OR m.session_id = media_refs.origin_session_id))`,
      [row.id, row.clientId, row.sessionId], assertCurrent);
    }
    for (const sessionId of new Set(rows.map(row => row.sessionId))) {
      assertCurrent();
      await recomputePrRefsForSession(sessionId, { dbClient: db, isCurrent: () => {
        try { assertCurrent(); return true; } catch { return false; }
      } });
      assertCurrent();
      const row = await latestVisiblePreviewRow(sessionId, db);
      assertCurrent();
      ports.publish({ type: 'session_changed', sessionId, patch: { preview: extractMessagePreview(row?.content, row?.role) } });
    }
  }
  const sweep = () => {
    const owner = ports.capture();
    if (!owner) return;
    const running = scans.get(owner);
    if (running) {
      rescan.add(owner);
      return running;
    }
    const scan = async () => {
      const admit = ports.captureAdmission();
      let cursor = 0;
      for (;;) {
        check(owner, admit);
        const rows = await owner.client.query<DeletedRow>(
          "SELECT rowid, id, session_id AS sessionId, client_id AS clientId FROM messages WHERE rowid > ? AND role = 'message_tombstone' ORDER BY rowid LIMIT 128", [cursor]);
        if (!rows.length) return;
        await repair(owner, rows, admit);
        cursor = rows[rows.length - 1].rowid;
      }
    };
    const pending = Promise.resolve().then(async () => {
      try {
        do {
          rescan.delete(owner);
          try { await scan(); } catch { ports.warn('Message deletion cleanup deferred until profile is writable'); }
        } while (rescan.has(owner) && ports.capture() === owner);
      } finally {
        scans.delete(owner);
        rescan.delete(owner);
      }
    });
    scans.set(owner, pending);
    return pending;
  };
  return { sweep, afterDelete: async (owner: CurrentDbClientSnapshot, sessionId: string, rows: { messageId: string; clientId: string }[], admit: () => void) => {
    try { await repair(owner, rows.map(row => ({ id: row.messageId, clientId: row.clientId, sessionId, rowid: 0 })), admit); }
    catch { ports.warn('Message deletion committed with pending cleanup'); if (ports.capture() === owner) sweep(); }
  } };
}
