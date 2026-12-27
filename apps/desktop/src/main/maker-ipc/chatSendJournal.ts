import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

export type CommitChatSendReceipt = (receipt: string, assertWritable: () => void) => boolean;

const JOURNAL_FILE = /^[a-f0-9]{64}\.json$/;
const PRELOAD_BATCH_SIZE = 4;

class PendingSends {
  private readonly rooms = new Map<string, Set<string>>();
  private readonly files = new Map<string, string>();

  revision = '';

  update(filename: string, roomId?: string) {
    const previous = this.files.get(filename);
    if (previous === roomId) return;
    if (previous) {
      const entries = this.rooms.get(previous);
      entries?.delete(filename);
      if (!entries?.size) this.rooms.delete(previous);
      this.files.delete(filename);
    }
    if (roomId) {
      const entries = this.rooms.get(roomId) ?? new Set();
      entries.add(filename);
      this.rooms.set(roomId, entries);
      this.files.set(filename, roomId);
    }
  }

  forRoom(roomId: string) {
    return this.rooms.get(roomId) ?? [];
  }
}

function directoryRevision(root: string) {
  const stat = fs.statSync(root, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function chatSendJournal<T>(
  endpoint: string,
  current: () => boolean,
  { preloadRooms = false }: { preloadRooms?: boolean } = {},
) {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const root = ownerScopedUserDataPath('chat-send-journal', hash(endpoint));
  const file = (key: string) => path.join(root, `${hash(key)}.json`);
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  let pending: PendingSends | undefined;
  let preloadCancelled = false;
  const currentIndex = () => {
    if (pending && pending.revision !== directoryRevision(root)) pending = undefined;
    return pending;
  };
  const remember = (index: PendingSends) => {
    const revision = directoryRevision(root);
    if (revision) index.revision = revision;
    pending = revision ? index : undefined;
  };
  const preload = async () => {
    try {
      if (!current()) return;
      const revision = directoryRevision(root);
      if (!revision) return;
      const names = (await fs.promises.readdir(root)).filter(name => JOURNAL_FILE.test(name));
      const index = new PendingSends();
      for (let offset = 0; offset < names.length; offset += PRELOAD_BATCH_SIZE) {
        if (preloadCancelled || !current()) return;
        await Promise.all(names.slice(offset, offset + PRELOAD_BATCH_SIZE).map(async name => {
          const filename = path.join(root, name);
          const value = JSON.parse(await fs.promises.readFile(filename, 'utf8'));
          if (typeof value.roomId === 'string') index.update(filename, value.roomId);
        }));
      }
      if (!preloadCancelled && current() && revision === directoryRevision(root)) {
        index.revision = revision;
        pending = index;
      }
    } catch {
    }
  };
  const write = (
    key: string,
    value: { version: number; signature: string; roomId?: string; intent?: T; receipt?: string },
    assertWritable = check,
  ) => {
    assertWritable(); const raw = JSON.stringify(value);
    if (Buffer.byteLength(raw) > 8 * 1024 * 1024) throw new Error('OUTBOX_TOO_LARGE');
    preloadCancelled = true;
    const created = fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const index = created ? new PendingSends() : currentIndex();
    const filename = file(key);
    atomicWriteFileSync(filename, raw);
    if (index) {
      index.update(filename, value.roomId);
      remember(index);
    }
  };
  const confirm = (key: string, signature: string, receipt: string, assertWritable = check) => {
    write(key, { version: 1, signature, receipt }, assertWritable);
    fs.rmSync(`${file(key)}.bak`, { force: true });
    try {
      const files = fs.readdirSync(root).filter(name => JOURNAL_FILE.test(name)).map(name => {
        const filename = path.join(root, name); const stat = fs.statSync(filename, { bigint: true }); return { filename, size: Number(stat.size), at: stat.mtimeNs };
      }).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      let bytes = files.reduce((sum, entry) => sum + entry.size, 0);
      for (const entry of files) {
        if (bytes <= 64 * 1024 * 1024) break;
        if (entry.filename === file(key) || !JSON.parse(readAtomicFileSync(entry.filename) ?? '{}').receipt) continue;
        fs.rmSync(`${entry.filename}.bak`, { force: true }); fs.rmSync(entry.filename, { force: true }); bytes -= entry.size;
        pending?.update(entry.filename);
      }
    } catch { }
  };
  const readWithoutRepair = (key: string) => readAtomicFileSync(file(key), { repair: false });
  return {
    roomIndexPreload: preloadRooms ? preload() : undefined,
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
    discard(key: string, signature: string) {
      check();
      const filename = file(key);
      const value = JSON.parse(readWithoutRepair(key) ?? 'null');
      if (value?.version !== 1 || value.signature !== signature || !value.intent) return;
      fs.rmSync(`${filename}.bak`, { force: true });
      fs.rmSync(filename, { force: true });
      pending?.update(filename);
    },
    forgetRoom(roomId: string) {
      check();
      if (!roomId) return;
      preloadCancelled = true;
      let index = currentIndex();
      if (!index) {
        const revision = directoryRevision(root);
        if (!revision) return;
        index = new PendingSends();
        for (const name of fs.readdirSync(root)) {
          if (!JOURNAL_FILE.test(name)) continue;
          const filename = path.join(root, name);
          const value = JSON.parse(readAtomicFileSync(filename) ?? '{}');
          if (typeof value.roomId === 'string') index.update(filename, value.roomId);
        }
      }
      for (const filename of index.forRoom(roomId)) {
        const value = JSON.parse(readAtomicFileSync(filename) ?? '{}');
        if (value.roomId !== roomId) {
          index.update(filename, typeof value.roomId === 'string' ? value.roomId : undefined);
          continue;
        }
        atomicWriteFileSync(filename, JSON.stringify({ version: 1, signature: value.signature }));
        fs.rmSync(`${filename}.bak`, { force: true });
        fs.rmSync(filename, { force: true });
        index.update(filename);
      }
      remember(index);
    },
    confirm,
  };
}
