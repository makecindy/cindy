import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs, renameSync } from 'node:fs';
import path from 'node:path';
import { FILE_PEER_RANGE_BYTES, isScopedPeer, originalFileCacheUrl, validFileVersion } from '@cindy/device-link';

type Span = { start: number; end: number; file: string };
type Fetch = (start: number, end: number) => Promise<Buffer | null>;

export function videoCacheKey(owner: string, device: string, url: string,
  media: { size: number; mimeType: string; version?: string; ossKey: string }, anyType = false) {
  if (!owner || isScopedPeer(device) || !(anyType || media.mimeType.startsWith('video/')) ||
    !Number.isSafeInteger(media.size) || media.size <= 0) return;
  const revision = validFileVersion(media.version) ? ['version', media.version] :
    media.ossKey ? ['object', media.ossKey] : undefined;
  if (!revision) return;
  return createHash('sha256').update(JSON.stringify([owner, device, originalFileCacheUrl(url), media.size, media.mimeType, revision])).digest('hex');
}

export function createVideoRangeCache(root: string, key: string, size: number, check: () => void, trim: () => void,
  complete?: { get(): Promise<string | null>; put(file: string): Promise<void> } | null) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('INVALID_CACHE_IDENTITY');
  const prefix = 'video-' + key + '-';
  const spans = new Map<string, Span>();
  const valid = (start: number, end: number) => Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
    start >= 0 && end >= start && end < size && end - start < FILE_PEER_RANGE_BYTES;
  let loading: Promise<void> | undefined;
  let full: Span | undefined;
  async function findComplete() {
    const file = await complete?.get().catch(() => null);
    check();
    if (file) full = { start: 0, end: size - 1, file };
  }
  const load = () => loading ??= (async () => {
    await findComplete();
    if (full) return;
    const names = await fs.readdir(root).catch(() => []);
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const match = /^(\d+)-(\d+)\.bin$/.exec(name.slice(prefix.length));
      if (!match) continue;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const file = path.join(root, name);
      if (valid(start, end)) spans.set(file, { start, end, file });
    }
  })();
  async function hasParts() {
    await load();
    check();
    return !full && spans.size > 0;
  }
  async function publish(file: string) {
    check();
    if (!complete) return;
    await complete.put(file);
    await findComplete();
    if (!full) return;
    for (const span of spans.values()) {
      check();
      await fs.rm(span.file, { force: true }).catch(() => {});
    }
    spans.clear();
  }
  async function store(start: number, data: Uint8Array) {
    const end = start + data.length - 1;
    if (!valid(start, end)) return;
    await load();
    check();
    const file = path.join(root, prefix + start + '-' + end + '.bin');
    const temp = path.join(root, randomUUID() + '.part');
    try {
      await fs.mkdir(root, { recursive: true });
      check();
      await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 });
      check();
      renameSync(temp, file);
      spans.set(file, { start, end, file });
      trim();
    } catch {
      await fs.rm(temp, { force: true }).catch(() => {});
      check();
    }
  }
  async function adopt(file: string, received: number) {
    if (!Number.isSafeInteger(received) || received < FILE_PEER_RANGE_BYTES || received > size) return false;
    await load();
    check();
    if (full) return false;
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      for (let start = 0; start < received;) {
        const known = [...spans.values()].find(span => span.start <= start && span.end >= start);
        if (known) { start = known.end + 1; continue; }
        const bytes = Buffer.alloc(Math.min(FILE_PEER_RANGE_BYTES, received - start));
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
        if (bytesRead !== bytes.length) break;
        await store(start, bytes);
        start += bytes.length;
      }
    } finally { await handle.close(); }
    check();
    return spans.size > 0;
  }
  async function next(start: number, end: number): Promise<{ bytes?: Buffer; end: number }> {
    await load();
    check();
    for (;;) {
      let best = full;
      let gapEnd = end;
      for (const span of spans.values()) {
        if (span.start > start) gapEnd = Math.min(gapEnd, span.start - 1);
        else if (span.end >= start && (!best || best.end < span.end)) best = span;
      }
      if (!best) return { end: gapEnd };
      const { file, start: base, end: last } = best;
      try {
        const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size !== last - base + 1 || stat.nlink !== 1) throw new Error('VIDEO_CACHE_INVALID');
          const limit = Math.min(end, last, start + FILE_PEER_RANGE_BYTES - 1);
          const bytes = Buffer.alloc(limit - start + 1);
          const read = await handle.read(bytes, 0, bytes.length, start - base);
          if (read.bytesRead !== bytes.length) throw new Error('VIDEO_CACHE_SHORT_READ');
          const now = new Date();
          await handle.utimes(now, now).catch(() => {});
          check();
          return { bytes, end: limit };
        } finally { await handle.close(); }
      } catch {
        check();
        if (best === full) full = undefined;
        else {
          spans.delete(file);
          await findComplete();
        }
      }
    }
  }
  async function read(start: number, end: number, fetch: Fetch) {
    const parts: Buffer[] = [];
    for (let offset = start; offset <= end;) {
      const part = await next(offset, end);
      const bytes = part.bytes ?? await fetch(offset, part.end);
      if (!bytes || bytes.length !== part.end - offset + 1) return null;
      if (!part.bytes) await store(offset, bytes);
      check();
      parts.push(bytes);
      offset = part.end + 1;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }
  return { read, next, store, check, hasParts, publish, adopt };
}

export type VideoRangeCache = ReturnType<typeof createVideoRangeCache>;
