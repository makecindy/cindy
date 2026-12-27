import { Directory, File, Paths } from 'expo-file-system';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { FILE_PEER_MAX_BYTES, FILE_PEER_RANGE_BYTES, FILE_PEER_START_BYTES, validFileVersion } from '@cindy/device-link';
import { PEER_FILE_DISK_RESERVE_BYTES } from './peerFileRegistry';

export interface VideoRangeCache {
  snapshot(): { bytes: number; start: number; limit: number; uri?: string } | undefined;
  read(start: number, end: number): Promise<Uint8Array> | undefined;
  write(start: number, bytes: Uint8Array): void;
  close(): void;
}

type Span = [number, number];
type DownloadPrefix = () => { uri: string; received: number } | undefined;
type IdleFile = { file: File; index: File; used: number; bytes: number; contiguous: number };
const capacity = 2 * 1024 ** 3;
const maxFiles = 24;
const checkpointBytes = 4 * 1024 ** 2;
const active = new Map<string, ReturnType<typeof openEntry>>();
let idle: Map<string, IdleFile> | undefined;

function restore(file: File, index: File, size: number): Span[] {
  if (!file.exists || !index.exists || index.size > 256 * 1024 || file.size > size) return [];
  const length = file.size;
  try {
    const spans: Span[] = JSON.parse(index.textSync());
    if (Array.isArray(spans) && spans.every((span, i) => Array.isArray(span) && span.length === 2 &&
      span.every(Number.isSafeInteger) && span[0] >= 0 && span[0] < span[1] && span[1] <= length &&
      (!i || spans[i - 1][1] < span[0]))) return spans;
  } catch {}
  return [];
}

function byteCount(spans: Span[]) {
  return spans.reduce((total, [start, limit]) => total + limit - start, 0);
}

function contiguous(spans: Span[]) {
  return spans[0]?.[0] === 0 ? spans[0][1] : 0;
}

function scan(directory: Directory) {
  const entries = new Map<string, IdleFile>();
  for (const file of directory.list()) {
    if (!(file instanceof File) || !/^[a-f0-9]{64}-[a-f0-9]{64}-[1-9]\d{0,9}\.(part|json|tmp)$/.test(file.name)) continue;
    const key = file.name.slice(0, file.name.lastIndexOf('.'));
    if (!file.name.endsWith('.part')) {
      if (file.exists && (file.name.endsWith('.tmp') || !new File(directory, key + '.part').exists)) file.delete();
      continue;
    }
    const index = new File(directory, key + '.json');
    const spans = restore(file, index, Number(key.split('-')[2]));
    const bytes = byteCount(spans);
    if (!bytes) {
      file.delete();
      if (index.exists) index.delete();
      continue;
    }
    entries.set(key, { file, index, bytes, contiguous: contiguous(spans), used: index.modificationTime ?? 0 });
  }
  return new Map([...entries].sort((a, b) => a[1].used - b[1].used));
}

function rangeDirectory() {
  const directory = new Directory(Paths.cache, 'video-ranges-v1');
  directory.create({ intermediates: true, idempotent: true });
  idle ??= scan(directory);
  return { directory, entries: idle };
}

export async function lookupVideoStart(source: string, partial?: {
  uri: string; received: number; version: string; totalSize: number;
}) {
  const hash = await digestStringAsync(CryptoDigestAlgorithm.SHA256, source);
  const { entries } = rangeDirectory();
  const read = async (file: File, version: string, size: number, available: number) => {
    const length = Math.min(FILE_PEER_START_BYTES, size);
    if (!validFileVersion(version) || size < 1 || size > FILE_PEER_MAX_BYTES || available < length) return;
    const prefix = await readBytes(file, 0, length - 1);
    return { prefix, version, size };
  };
  for (const [key, entry] of [...entries, ...active].reverse()) {
    if (!key.startsWith(hash + '-')) continue;
    const [, version, size] = key.split('-');
    const hit = await read(entry.file, version, Number(size), entry.contiguous).catch(() => undefined);
    if (hit) return hit;
  }
  if (partial) return read(new File(partial.uri), partial.version, partial.totalSize, partial.received);
}

function makeRoom(entries: Map<string, IdleFile>, extraBytes: number, extraFiles: number) {
  let total = extraBytes;
  for (const entry of active.values()) total += entry.bytes;
  if (total > capacity || active.size + extraFiles > maxFiles) return false;
  for (const entry of entries.values()) total += entry.bytes;
  const enough = () => total <= capacity && entries.size + active.size + extraFiles <= maxFiles &&
    Paths.availableDiskSpace >= PEER_FILE_DISK_RESERVE_BYTES + extraBytes;
  if (enough()) return true;
  for (const [id, entry] of [...entries].sort((a, b) => a[1].used - b[1].used)) {
    if (entry.index.exists) entry.index.delete();
    if (entry.file.exists) entry.file.delete();
    entries.delete(id);
    total -= entry.bytes;
    if (enough()) return true;
  }
  return false;
}

async function readBytes(file: File, start: number, end: number) {
  const handle = file.open();
  try {
    handle.offset = start;
    if (handle.offset !== start) throw new Error('VIDEO_CACHE_SEEK');
    const bytes = await handle.readBytes(end - start + 1);
    if (bytes.length !== end - start + 1) throw new Error('VIDEO_CACHE_SHORT_READ');
    return bytes;
  } finally { handle.close(); }
}

function openEntry(directory: Directory, entries: Map<string, IdleFile>, key: string, size: number,
  promote: (uri: string) => Promise<boolean>, prefix: DownloadPrefix) {
  const file = new File(directory, key + '.part');
  const index = new File(directory, key + '.json');
  const spans = restore(file, index, size);
  entries.delete(key);
  if (!spans.length) {
    if (!makeRoom(entries, 0, 1)) throw new Error('VIDEO_CACHE_FULL');
    if (index.exists) index.delete();
    file.create({ overwrite: true });
  }
  let bytes = byteCount(spans);
  let users = 0;
  let dirty = 0;
  let failed = false;
  let saving = false;
  let saved = false;
  const persist = () => {
    const tmp = new File(directory, key + '.tmp');
    tmp.writeSync(JSON.stringify(spans));
    tmp.moveSync(index, { overwrite: true });
    dirty = 0;
  };
  const release = () => {
    if (users || saving) return;
    active.delete(key);
    try {
      if (saved || failed || !bytes || !file.exists) {
        if (index.exists) index.delete();
        if (file.exists) file.delete();
      } else {
        persist();
        entries.set(key, { file, index, bytes, contiguous: contiguous(spans), used: Date.now() });
      }
    } catch {}
  };
  const publish = () => {
    if (failed || saved || saving || bytes !== size || file.size !== size) return;
    if (dirty) persist();
    saving = true;
    void promote(file.uri).then(ok => { saved = ok; }, () => {}).finally(() => {
      saving = false;
      release();
    });
  };
  const covers = (start: number, limit: number) => spans.some(([a, b]) => a <= start && b >= limit);
  const store = (start: number, data: Uint8Array) => {
    if (failed || saved || saving || !data.length || !Number.isSafeInteger(start) || start < 0 || start + data.length > size) return;
    try {
      const lastSpan = spans.at(-1);
      if (lastSpan && file.size < lastSpan[1]) {
        failed = true;
        return;
      }
      const limit = start + data.length;
      if (covers(start, limit)) { publish(); return; }
      let first = 0;
      while (first < spans.length && spans[first][1] < start) first++;
      let last = first;
      while (last < spans.length && spans[last][0] <= limit) last++;
      const merged: Span = last === first ? [start, limit]
        : [Math.min(start, spans[first][0]), Math.max(limit, spans[last - 1][1])];
      const added = merged[1] - merged[0] - byteCount(spans.slice(first, last));
      if (!makeRoom(entries, added, 0)) return;
      const handle = file.open();
      try {
        handle.offset = start;
        if (handle.offset !== start) return;
        handle.writeBytesSync(data);
        if (handle.offset !== limit) return;
      } finally { handle.close(); }
      spans.splice(first, last - first, merged);
      bytes += added;
      dirty += added;
      if (bytes === added || dirty >= checkpointBytes) persist();
      publish();
    } catch { failed = true; }
  };
  return {
    file,
    get contiguous() { return contiguous(spans); },
    get bytes() { return bytes; },
    acquire(): VideoRangeCache {
      users++;
      let closed = false;
      return {
        snapshot() {
          if (closed || failed) return;
          try {
            if (!file.exists) return;
            const length = file.size;
            if (length < (spans.at(-1)?.[1] ?? 0) || length > size) return;
            const start = contiguous(spans);
            const limit = spans[start === 0 ? 0 : 1]?.[0] ?? size;
            return start === size && bytes === size && length === size
              ? { bytes, start, limit, uri: file.uri }
              : { bytes, start, limit };
          } catch { return; }
        },
        read(start, end) {
          if (closed || failed || start < 0 || end < start || end >= size) return;
          if (covers(start, end + 1)) return readBytes(file, start, end).catch(error => { failed = true; throw error; });
          const pending = prefix();
          if (!pending || end >= pending.received) return;
          return readBytes(new File(pending.uri), start, end).then(data => {
            if (!closed) store(start, data);
            return data;
          });
        },
        write(start, data) { if (!closed) store(start, data); },
        close() {
          if (closed) return;
          closed = true;
          users--;
          release();
        },
      };
    },
  };
}

async function entryKey(source: string, version: string | undefined, size: number) {
  if (!validFileVersion(version) || !Number.isSafeInteger(size) || size < 1 || size > FILE_PEER_MAX_BYTES) return;
  return [await digestStringAsync(CryptoDigestAlgorithm.SHA256, source), version, size].join('-');
}

export const downloadPartialKey = (source: string, version: string | undefined, size: number) =>
  entryKey(source, version, size).catch(() => undefined);

export function hasDownloadPartial(key: string) {
  try { return active.has(key) || rangeDirectory().entries.has(key); } catch { return false; }
}

export function adoptDownloadPrefix(key: string, uri: string): boolean {
  const size = Number(/^[a-f0-9]{64}-[a-f0-9]{64}-([1-9]\d{0,9})$/.exec(key)?.[1]);
  if (!size || size > FILE_PEER_MAX_BYTES || active.has(key)) return false;
  try {
    const prefix = new File(uri);
    const received = prefix.exists ? prefix.size : 0;
    if (received < FILE_PEER_RANGE_BYTES || received > size) return false;
    const { directory, entries } = rangeDirectory();
    const previous = entries.get(key);
    if (previous && previous.bytes >= received) return false;
    const file = new File(directory, key + '.part');
    const index = new File(directory, key + '.json');
    // The older partial stays on disk until the new prefix is really in place, so a failed adoption never loses it.
    if (previous) entries.delete(key);
    try {
      if (!makeRoom(entries, received, 1)) throw new Error('VIDEO_CACHE_NO_ROOM');
      prefix.moveSync(file, { overwrite: true });
      index.writeSync(JSON.stringify([[0, received]]));
    } catch (error) {
      if (previous && previous.file.exists) entries.set(key, previous);
      throw error;
    }
    entries.set(key, { file, index, bytes: received, contiguous: received, used: Date.now() });
    return true;
  } catch { return false; }
}

export async function openVideoRangeCache(
  source: string, version: string | undefined, size: number, promote: (uri: string) => Promise<boolean>,
  prefix: DownloadPrefix, existingOnly = false,
): Promise<VideoRangeCache | undefined> {
  try {
    const key = await entryKey(source, version, size);
    if (!key) return;
    let entry = active.get(key);
    if (!entry) {
      const { directory, entries } = rangeDirectory();
      if (existingOnly && !entries.has(key)) return;
      entry = openEntry(directory, entries, key, size, promote, prefix);
      active.set(key, entry);
    }
    return entry.acquire();
  } catch { return; }
}
