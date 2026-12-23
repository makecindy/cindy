import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

export type CommitChatSendReceipt = (receipt: string, assertWritable: () => void) => boolean;

const roomIdCacheByRoot = new Map<string, Map<string, { identity: string; roomId: string | null }>>();
const MAX_ROOM_CACHE_ENTRIES_PER_ROOT = 4096;

function fileStatIdentity(filename: string): string | null {
  try {
    const stat = statSync(filename, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch {
    return null;
  }
}

function getRoomIdCache(root: string): Map<string, { identity: string; roomId: string | null }> {
  let cache = roomIdCacheByRoot.get(root);
  if (!cache) {
    cache = new Map();
    roomIdCacheByRoot.set(root, cache);
  }
  return cache;
}

function rememberFileRoomId(root: string, name: string, filename: string, roomId: string | null): void {
  const identity = fileStatIdentity(filename);
  if (!identity) return;
  const cache = getRoomIdCache(root);
  if (cache.size >= MAX_ROOM_CACHE_ENTRIES_PER_ROOT && !cache.has(name)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(name, { identity, roomId });
}

export function chatSendJournal<T>(endpoint: string, current: () => boolean) {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const root = ownerScopedUserDataPath('chat-send-journal', hash(endpoint));
  const file = (key: string) => path.join(root, `${hash(key)}.json`);
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  const write = (key: string, value: unknown, assertWritable = check) => {
    assertWritable(); const raw = JSON.stringify(value);
    if (Buffer.byteLength(raw) > 8 * 1024 * 1024) throw new Error('OUTBOX_TOO_LARGE');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const filename = file(key);
    atomicWriteFileSync(filename, raw);
    const roomId = value && typeof value === 'object' && typeof (value as { roomId?: unknown }).roomId === 'string'
      ? (value as { roomId: string }).roomId
      : null;
    rememberFileRoomId(root, path.basename(filename), filename, roomId);
  };
  const confirm = (key: string, signature: string, receipt: string, assertWritable = check) => {
    write(key, { version: 1, signature, receipt }, assertWritable);
    rmSync(`${file(key)}.bak`, { force: true });
    try {
      const files = readdirSync(root).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
        const filename = path.join(root, name); const stat = statSync(filename, { bigint: true }); return { name, filename, size: Number(stat.size), at: stat.mtimeNs };
      }).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      let bytes = files.reduce((sum, entry) => sum + entry.size, 0);
      const cache = getRoomIdCache(root);
      for (const entry of files) {
        if (bytes <= 64 * 1024 * 1024) break;
        if (entry.filename === file(key) || !JSON.parse(readAtomicFileSync(entry.filename) ?? '{}').receipt) continue;
        rmSync(`${entry.filename}.bak`, { force: true }); rmSync(entry.filename, { force: true }); bytes -= entry.size;
        cache.delete(entry.name);
      }
    } catch { }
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
      const jsonNames = names.filter(name => /^[a-f0-9]{64}\.json$/.test(name));
      const cache = getRoomIdCache(root);
      const present = new Set(jsonNames);
      for (const cachedName of cache.keys()) {
        if (!present.has(cachedName)) cache.delete(cachedName);
      }
      for (const name of jsonNames) {
        const filename = path.join(root, name);
        const identity = fileStatIdentity(filename);
        if (!identity) {
          cache.delete(name);
          continue;
        }
        const cached = cache.get(name);
        if (cached && cached.identity === identity && cached.roomId !== roomId) continue;
        const value = JSON.parse(readAtomicFileSync(filename) ?? '{}');
        const entryRoomId = typeof value.roomId === 'string' ? value.roomId : null;
        if (entryRoomId !== roomId) {
          if (cache.size >= MAX_ROOM_CACHE_ENTRIES_PER_ROOT && !cache.has(name)) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(name, { identity, roomId: entryRoomId });
          continue;
        }
        atomicWriteFileSync(filename, JSON.stringify({ version: 1, signature: value.signature }));
        rmSync(`${filename}.bak`, { force: true }); rmSync(filename, { force: true });
        cache.delete(name);
      }
    },
    confirm,
  };
}
