import { constants, type BigIntStats } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, opendir, realpath, rename, rmdir, statfs, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DESKTOP_FILE_CHUNK, DESKTOP_FILE_COUNT, DESKTOP_FILE_LIMIT, DESKTOP_FILE_PAGE_CHARS, DESKTOP_FILE_STREAM_CHUNK,
  parseDesktopFileEntries, type DesktopFileEntry,
} from '@cindy/device-link';

export type CheckTransfer = () => void;
export type TransferActivity = (stage?: 'pending' | 'commit', transferCurrent?: () => boolean) => void;

function invalid(): never {
  throw new Error('CLIPBOARD_UNSUPPORTED');
}

export function fileBytes(entries: DesktopFileEntry[]): number {
  return entries.reduce((total, entry) => total + (entry.size ?? 0), 0);
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

type Source = { local: string; stat: BigIntStats; start: number };

export class DesktopFileSource {
  private readonly served: Array<[number, number]> = [];
  private readHighWater = 0;
  private servedSaturated = false;
  private constructor(readonly entries: DesktopFileEntry[], private readonly sources: Source[]) {}

  private hasNewRange(start: number, end: number): boolean {
    if (end <= start) return false;
    if (this.servedSaturated) return end > this.readHighWater;
    let i = 0;
    while (i < this.served.length && this.served[i]![1] < start) i++;
    let cursor = start;
    while (i < this.served.length && this.served[i]![0] <= end) {
      if (this.served[i]![0] > cursor) return true;
      if (this.served[i]![1] > cursor) cursor = this.served[i]![1];
      i++;
    }
    return cursor < end;
  }

  private noteServed(start: number, end: number): boolean {
    if (end <= start) return false;
    if (this.servedSaturated) {
      if (end <= this.readHighWater) return false;
      this.readHighWater = end;
      return true;
    }
    let covered = false;
    let nextStart = start;
    let nextEnd = end;
    let i = 0;
    while (i < this.served.length && this.served[i]![1] < start) i++;
    let j = i;
    let cursor = start;
    while (j < this.served.length && this.served[j]![0] <= end) {
      if (this.served[j]![0] > cursor) covered = true;
      if (this.served[j]![1] > cursor) cursor = this.served[j]![1];
      nextStart = Math.min(nextStart, this.served[j]![0]);
      nextEnd = Math.max(nextEnd, this.served[j]![1]);
      j++;
    }
    if (cursor < end) covered = true;
    if (!covered) return false;
    if (end > this.readHighWater) this.readHighWater = end;
    if (this.served.length - (j - i) + 1 > 64) {
      this.servedSaturated = true;
      this.served.length = 0;
      return true;
    }
    this.served.splice(i, j - i, [nextStart, nextEnd]);
    return true;
  }

  static async prepare(paths: string[], check: CheckTransfer, direct = false, onActivity?: TransferActivity) {
    if (!paths.length) invalid();
    if (!direct && paths.length > DESKTOP_FILE_COUNT) throw new Error('CLIPBOARD_TOO_LONG');
    const entries: DesktopFileEntry[] = [];
    const sources: Source[] = [];
    let bytes = 0;
    let chars = 0;
    async function visit(local: string, name: string, depth: number) {
      check();
      if (depth > 64 || name.length > 1024) invalid();
      if (!direct && (entries.length >= DESKTOP_FILE_COUNT || (chars += name.length) > DESKTOP_FILE_PAGE_CHARS))
        throw new Error('CLIPBOARD_TOO_LONG');
      const stat = await lstat(local, { bigint: true });
      if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) invalid();
      if (stat.isFile()) {
        sources.push({ local, stat, start: bytes });
        bytes += Number(stat.size);
        if (!Number.isSafeInteger(bytes) || (!direct && bytes > DESKTOP_FILE_LIMIT)) throw new Error('CLIPBOARD_TOO_LONG');
        entries.push({ path: name, size: Number(stat.size) });
        onActivity?.('pending');
        return;
      }
      entries.push({ path: name, size: null });
      onActivity?.('pending');
      const dir = await opendir(local);
      for await (const item of dir) {
        if (item.isSymbolicLink()) invalid();
        await visit(path.join(local, item.name), name + '/' + item.name, depth + 1);
      }
      if (!sameFile(stat, await lstat(local, { bigint: true }))) invalid();
    }
    for (const local of paths) {
      if (typeof local !== 'string' || !path.isAbsolute(local) || !path.basename(local) ||
          local.includes('\0') || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(local)))
        invalid();
      const parent = await realpath(path.dirname(local));
      await visit(path.join(parent, path.basename(local)), path.basename(local), 1);
    }
    check();
    return new DesktopFileSource(parseDesktopFileEntries(entries, direct), sources);
  }

  async verify(check: CheckTransfer, onActivity?: TransferActivity): Promise<void> {
    for (const source of this.sources) {
      check();
      if (!sameFile(source.stat, await lstat(source.local, { bigint: true })))
        throw new Error('DESKTOP_FILE_CHANGED');
      onActivity?.('pending');
    }
    check();
  }

  async read(offset: number, check: CheckTransfer, limit = DESKTOP_FILE_CHUNK, onActivity?: TransferActivity): Promise<string> {
    let low = 0;
    let high = this.sources.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (this.sources[mid]!.start <= offset) low = mid + 1;
      else high = mid;
    }
    const source = this.sources[low - 1];
    if (!source || offset >= source.start + Number(source.stat.size)) invalid();
    check();
    const position = offset - source.start;
    const length = Math.min(limit, Number(source.stat.size) - position);
    if (this.hasNewRange(offset, offset + length)) onActivity?.('pending');
    const file = await open(source.local, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let data: string;
    try {
      const buffer = Buffer.alloc(length);
      if (!sameFile(source.stat, await file.stat({ bigint: true }))) invalid();
      check();
      const { bytesRead } = await file.read(buffer, 0, length, position);
      if (bytesRead !== length || !sameFile(source.stat, await file.stat({ bigint: true }))) invalid();
      data = buffer.toString('base64');
    } finally {
      await file.close();
    }
    check();
    if (this.noteServed(offset, offset + length)) onActivity?.('commit');
    return data;
  }
}

const HARD_LINK_FALLBACK_CODES = new Set([
  'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EXDEV', 'EMLINK',
]);

const COPY_BUFFER_BYTES = 256 * 1024;

async function copyFileExclOwned(
  source: string,
  out: string,
  expectedSource: BigIntStats,
  check: CheckTransfer,
  onActivity?: TransferActivity,
): Promise<BigIntStats> {
  const destFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let destHandle: Awaited<ReturnType<typeof open>> | undefined = await open(out, destFlags, 0o600);
  let destStat: BigIntStats | undefined;
  let srcHandle: Awaited<ReturnType<typeof open>> | undefined;
  let copied = false;
  try {
    destStat = await destHandle.stat({ bigint: true });
    check();
    srcHandle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!sameFile(expectedSource, await srcHandle.stat({ bigint: true }))) {
      throw new Error('DESKTOP_FILE_CHANGED');
    }
    const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
    let position = 0;
    while (true) {
      check();
      const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        check();
        const { bytesWritten } = await destHandle.write(buffer, offset, bytesRead - offset, position + offset);
        if (bytesWritten <= 0) throw new Error('DESKTOP_FILE_TRANSFER_FAILED');
        offset += bytesWritten;
      }
      position += bytesRead;
      onActivity?.('pending');
    }
    const closingSrc = srcHandle;
    srcHandle = undefined;
    await closingSrc.close();
    const closingDest = destHandle;
    destHandle = undefined;
    await closingDest.close();
    copied = true;
  } finally {
    await srcHandle?.close().catch(() => {});
    await destHandle?.close().catch(() => {});
    if (!copied && destStat) {
      const now = await lstat(out, { bigint: true }).catch(() => null);
      if (now && !now.isDirectory() && now.dev === destStat.dev && now.ino === destStat.ino) {
        await unlink(out).catch(() => {});
      }
    }
  }
  const publishedStat = await lstat(out, { bigint: true }).catch(() => destStat!);
  const staged = await lstat(source, { bigint: true }).catch(() => null);
  if (staged && staged.dev === expectedSource.dev && staged.ino === expectedSource.ino) {
    await unlink(source).catch(() => {});
  }
  return publishedStat;
}

async function rollbackPublishedDrop(
  target: string,
  expectedParent: BigIntStats,
  createdDirs: Array<{ path: string; stat: BigIntStats }>,
  createdFiles: Array<{ path: string; stat: BigIntStats }>,
): Promise<void> {
  const parent = await lstat(target, { bigint: true }).catch(() => null);
  if (parent?.dev !== expectedParent.dev || parent.ino !== expectedParent.ino) return;
  const ownedDirs = new Set<string>([target]);
  const dirsToRemove: string[] = [];
  for (const { path: dirPath, stat } of createdDirs) {
    if (!ownedDirs.has(path.dirname(dirPath))) continue;
    const now = await lstat(dirPath, { bigint: true }).catch(() => null);
    if (now?.isDirectory() && now.dev === stat.dev && now.ino === stat.ino) {
      ownedDirs.add(dirPath);
      dirsToRemove.push(dirPath);
    }
  }
  for (const { path: filePath, stat } of createdFiles) {
    if (!ownedDirs.has(path.dirname(filePath))) continue;
    const now = await lstat(filePath, { bigint: true }).catch(() => null);
    if (now && !now.isDirectory() && now.dev === stat.dev && now.ino === stat.ino) {
      await unlink(filePath).catch(() => {});
    }
  }
  for (const dirPath of dirsToRemove.reverse()) {
    await rmdir(dirPath).catch(() => {});
  }
}

function numberedDropName(name: string, ext: string, n: number): string {
  const suffix = ` (${n})`;
  const budget = 255 - suffix.length;
  const prefix = (limit: number) => name.slice(0, Math.max(0, limit)).replace(/[\uD800-\uDBFF]$/u, '');
  const stem = prefix(Math.min(name.length, budget) - ext.length);
  return stem ? stem + suffix + ext : prefix(budget) + suffix;
}

export class DesktopFileSink {
  private index = 0;
  private written = 0;
  private previous?: { offset: number; data: string };
  offset = 0;
  readonly roots: string[] = [];
  private readonly snapshots = new Map<string, BigIntStats>();
  private readonly directories = new Map<string, BigIntStats>();
  private constructor(private readonly dir: string, readonly entries: DesktopFileEntry[],
    private readonly parent: BigIntStats, private readonly stream: boolean) {}

  static async create(raw: unknown, check: CheckTransfer, parent?: string, stream = false, direct = false, onActivity?: TransferActivity) {
    const entries = parseDesktopFileEntries(raw, stream && direct);
    check();
    const base = await realpath(parent ?? tmpdir());
    const target = await lstat(base, { bigint: true });
    if (!target.isDirectory()) invalid();
    if (stream) {
      const disk = await statfs(base, { bigint: true });
      if (disk.bavail * disk.bsize < BigInt(fileBytes(entries)) + 32n * 1024n * 1024n)
        throw new Error('DESKTOP_FILE_NO_SPACE');
    }
    check();
    onActivity?.('pending');
    const dir = await mkdtemp(path.join(base, parent ? '.cindy-transfer-' : 'cindy-transfer-'));
    const sink = new DesktopFileSink(dir, entries, target, stream);
    try {
      sink.directories.set('', await lstat(dir, { bigint: true }));
      for (const entry of entries) {
        check();
        const name = path.join(dir, entry.path);
        if (!entry.path.includes('/')) sink.roots.push(name);
        if (entry.size === null) {
          await mkdir(name, { mode: 0o700 });
          sink.directories.set(entry.path, await lstat(name, { bigint: true }));
        } else {
          const file = await open(name, 'wx', 0o600);
          try { sink.snapshots.set(entry.path, await file.stat({ bigint: true })); }
          finally { await file.close(); }
        }
        onActivity?.('pending');
      }
      check();
      onActivity?.('commit');
      return sink;
    } catch (error) {
      await sink.discard();
      throw error;
    }
  }

  async write(offset: number, data: string, check: CheckTransfer, onActivity?: TransferActivity): Promise<void> {
    check();
    if (offset === this.previous?.offset && data === this.previous.data) return;
    if (offset !== this.offset || typeof data !== 'string' || !data.length ||
        data.length > (this.stream ? DESKTOP_FILE_STREAM_CHUNK : DESKTOP_FILE_CHUNK) * 4 / 3) invalid();
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data) invalid();
    while (this.index < this.entries.length && !this.entries[this.index].size) this.index++;
    const entry = this.entries[this.index];
    if (!entry?.size || bytes.length + this.written > entry.size) invalid();
    onActivity?.('pending');
    const dest = path.join(this.dir, entry.path);
    const file = await open(dest, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.size !== BigInt(this.written) || stat.nlink !== 1n ||
          !sameFile(this.snapshots.get(entry.path)!, stat)) invalid();
      check();
      const result = await file.write(bytes, 0, bytes.length, this.written);
      if (result.bytesWritten !== bytes.length) invalid();
      this.snapshots.set(entry.path, await file.stat({ bigint: true }));
    } finally {
      await file.close();
    }
    if (process.platform === 'win32') {
      const closed = await lstat(dest, { bigint: true });
      const snapshot = this.snapshots.get(entry.path)!;
      if (closed.ino !== snapshot.ino || closed.dev !== snapshot.dev || closed.size !== snapshot.size) invalid();
      this.snapshots.set(entry.path, closed);
    }
    this.previous = { offset, data };
    this.offset += bytes.length;
    this.written += bytes.length;
    if (this.written === entry.size) {
      this.index++;
      this.written = 0;
    }
    onActivity?.('commit');
  }

  complete(): string[] {
    if (this.offset !== fileBytes(this.entries)) invalid();
    return this.roots;
  }

  async verify(check: CheckTransfer, onActivity?: TransferActivity): Promise<void> {
    check();
    const base = path.dirname(this.dir);
    const now = await lstat(base, { bigint: true });
    if (now.dev !== this.parent.dev || now.ino !== this.parent.ino || !now.isDirectory() ||
        await realpath(this.dir) !== this.dir) throw new Error('DESKTOP_DROP_TARGET');
    for (const [name, saved] of this.directories) {
      check();
      const stat = await lstat(path.join(this.dir, name), { bigint: true });
      if (!stat.isDirectory() || saved.ino !== stat.ino || saved.dev !== stat.dev)
        throw new Error('DESKTOP_FILE_CHANGED');
      onActivity?.('pending');
    }
    for (const [name, saved] of this.snapshots) {
      check();
      if (!sameFile(saved, await lstat(path.join(this.dir, name), { bigint: true })))
        throw new Error('DESKTOP_FILE_CHANGED');
      onActivity?.('pending');
    }
    check();
  }

  async publishDrop(check: CheckTransfer, onActivity?: TransferActivity): Promise<void> {
    this.complete();
    await this.verify(check, onActivity);
    const target = path.dirname(this.dir);
    const published = new Map<string, string>();
    const createdDirs: Array<{ path: string; stat: BigIntStats }> = [];
    const createdFiles: Array<{ path: string; stat: BigIntStats }> = [];
    try {
      for (const entry of this.entries) {
        const source = path.join(this.dir, entry.path);
        const parent = path.dirname(entry.path);
        const dest = parent === '.' ? target : published.get(parent);
        if (!dest || await realpath(dest) !== dest) throw new Error('DESKTOP_DROP_TARGET');
        const name = path.basename(entry.path);
        const ext = entry.size === null ? '' : path.extname(name);
        for (let n = 1; ; n++) {
          check();
          const out = path.join(dest, n === 1 ? name : numberedDropName(name, ext, n));
          try {
            if (entry.size === null) {
              await mkdir(out, { mode: 0o700 });
              published.set(entry.path, out);
              createdDirs.push({ path: out, stat: await lstat(out, { bigint: true }) });
            } else {
              let publishedStat: BigIntStats | undefined;
              try { await link(source, out); }
              catch (error) {
                const code = (error as NodeJS.ErrnoException).code ?? '';
                if (!HARD_LINK_FALLBACK_CODES.has(code)) throw error;
                publishedStat = await copyFileExclOwned(
                  source, out, this.snapshots.get(entry.path)!, check, onActivity,
                );
              }
              createdFiles.push({ path: out, stat: publishedStat ?? await lstat(out, { bigint: true }) });
            }
            onActivity?.('pending');
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 10000) throw error;
          }
        }
      }
    } catch (error) {
      await rollbackPublishedDrop(target, this.parent, createdDirs, createdFiles);
      await this.discard();
      throw error;
    }
    await this.discard(onActivity);
  }

  async publishDownload(check: CheckTransfer): Promise<void> {
    this.complete();
    await this.verify(check);
    const name = path.basename(this.dir);
    if (!name.startsWith('.cindy-transfer-')) invalid();
    await rename(this.dir, path.join(path.dirname(this.dir), name.slice(1)));
  }

  retain(): void {
    setTimeout(() => void this.discard(), 24 * 60 * 60_000).unref();
  }

  async discard(onActivity?: TransferActivity): Promise<void> {
    const parent = await lstat(path.dirname(this.dir), { bigint: true }).catch(() => null);
    if (parent?.dev !== this.parent.dev || parent.ino !== this.parent.ino) return;
    const owned = new Set<string>();
    for (const [name, saved] of this.directories) {
      const local = path.join(this.dir, name);
      if (name && !owned.has(path.dirname(local))) continue;
      const now = await lstat(local, { bigint: true }).catch(() => null);
      if (now?.isDirectory() && now.dev === saved.dev && now.ino === saved.ino) owned.add(local);
      onActivity?.('pending');
    }
    for (const [name, saved] of this.snapshots) {
      const local = path.join(this.dir, name);
      if (!owned.has(path.dirname(local))) continue;
      const now = await lstat(local, { bigint: true }).catch(() => null);
      if (now?.dev === saved.dev && now.ino === saved.ino) await unlink(local).catch(() => {});
      onActivity?.('pending');
    }
    for (const local of [...owned].reverse()) {
      await rmdir(local).catch(() => {});
      onActivity?.('pending');
    }
  }
}
