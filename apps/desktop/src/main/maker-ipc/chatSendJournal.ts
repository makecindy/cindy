import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

export type CommitChatSendReceipt = (receipt: string, assertWritable: () => void) => boolean;

/** Immutable HTTP intent survives a lost response and a client restart. */
export function chatSendJournal<T>(endpoint: string, current: () => boolean) {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const root = ownerScopedUserDataPath('chat-send-journal', hash(endpoint));
  const file = (key: string) => path.join(root, `${hash(key)}.json`);
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  const write = (key: string, value: unknown, assertWritable = check) => {
    assertWritable(); const raw = JSON.stringify(value);
    if (Buffer.byteLength(raw) > 8 * 1024 * 1024) throw new Error('OUTBOX_TOO_LARGE');
    mkdirSync(root, { recursive: true, mode: 0o700 }); atomicWriteFileSync(file(key), raw);
  };
  const confirm = (key: string, signature: string, receipt: string, assertWritable = check) => {
    write(key, { version: 1, signature, receipt }, assertWritable);
    // The atomic backup otherwise retains the full message after compaction.
    rmSync(`${file(key)}.bak`, { force: true });
    // A byte budget for old receipts; unconfirmed user intent is never evicted.
    try {
      const files = readdirSync(root).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
        const filename = path.join(root, name); const stat = statSync(filename); return { filename, size: stat.size, at: stat.mtimeMs };
      }).sort((a, b) => a.at - b.at);
      let bytes = files.reduce((sum, entry) => sum + entry.size, 0);
      for (const entry of files) {
        if (bytes <= 64 * 1024 * 1024) break;
        if (entry.filename === file(key) || !JSON.parse(readAtomicFileSync(entry.filename) ?? '{}').receipt) continue;
        rmSync(`${entry.filename}.bak`, { force: true }); rmSync(entry.filename, { force: true }); bytes -= entry.size;
      }
    } catch { /* Receipt collection must not change an acknowledged send. */ }
  };
  const readWithoutRepair = (key: string) => readAtomicFileSync(file(key), { repair: false });
  return {
    read(key: string, signature: string): { intent?: T; receipt?: string } | null {
      check(); const raw = readAtomicFileSync(file(key));
      if (!raw) return null;
      const value = JSON.parse(raw);
      if (value.version !== 1 || value.signature !== signature) throw new Error('INVALID_INPUT');
      return value;
    },
    readReceipt(key: string, signature: string): string | undefined {
      check();
      const value = JSON.parse(readWithoutRepair(key) ?? 'null');
      if (value?.version === 1 && value.signature === signature && typeof value.receipt === 'string') return value.receipt || undefined;
    },
    captureConfirmation(key: string, signature: string): CommitChatSendReceipt {
      check();
      const raw = readWithoutRepair(key);
      const value = JSON.parse(raw ?? 'null');
      if (!raw || value?.version !== 1 || value.signature !== signature || !value.intent) throw new Error('INVALID_INPUT');
      const expected = hash(raw);
      // The endpoint and owner directory were fixed when this request began.
      // A later settlement supplies its own write admission and compares the original intent.
      return (receipt, assertWritable) => {
        assertWritable();
        const current = readWithoutRepair(key);
        if (!current) return false;
        const saved = JSON.parse(current);
        if (saved?.version === 1 && saved.signature === signature && saved.receipt === receipt) return true;
        if (hash(current) !== expected) return false;
        confirm(key, signature, receipt, assertWritable);
        return true;
      };
    },
    save(key: string, signature: string, intent: T, roomId?: string) { write(key, { version: 1, signature, intent, roomId }); },
    forgetRoom(roomId: string) {
      check();
      if (!roomId) return;
      let names: string[];
      try { names = readdirSync(root); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
      for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
        const filename = path.join(root, name);
        const value = JSON.parse(readAtomicFileSync(filename) ?? '{}');
        if (value.roomId !== roomId) continue;
        // No background process replays this journal. Remove private request content
        // when its room is hidden/deleted or access is revoked, including atomic backups.
        atomicWriteFileSync(filename, JSON.stringify({ version: 1, signature: value.signature }));
        rmSync(`${filename}.bak`, { force: true }); rmSync(filename, { force: true });
      }
    },
    confirm,
  };
}
