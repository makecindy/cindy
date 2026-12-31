import { createHash } from 'node:crypto';
import type nodeFs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

type Files = typeof nodeFs;

export interface UpdatePart {
  file: string;
  sha256: string;
  size: number;
}

export interface UpdatePartFile {
  path: string;
  mode: number;
  size: number;
  sha256: string;
  head: number;
  tail: number;
  bodySha256: string;
  part: UpdatePart;
}

export interface UpdatePartsIndex {
  package: UpdatePart;
  files: UpdatePartFile[];
}

interface PlacedFile {
  entry: UpdatePartFile;
  head: Buffer;
  tail: Buffer;
  installed: string;
  target: string;
}

const CONCURRENCY = 3;
const GIB = 1024 ** 3;
const LIMITS = { files: 2_000, fileBytes: 2 * GIB, totalBytes: 8 * GIB, edgeBytes: GIB / 16 };

function requireParts(condition: unknown): asserts condition {
  if (!condition) throw new Error('invalid_update_parts');
}

const isSha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function isUpdatePart(value: unknown): value is UpdatePart {
  const part = value as Partial<UpdatePart> | null | undefined;
  return typeof part?.file === 'string' && /^\w[\w.-]*$/.test(part.file) && isSha256(part.sha256)
    && isCount(part.size) && part.size > 0;
}

function edgeBytes(files: UpdatePartFile[]): number {
  return files.reduce((total, { head, tail }) => total + head + tail, 0);
}

export function parseUpdatePartsIndex(raw: unknown, expected: { version: string; arch: string; app: string }): UpdatePartsIndex {
  const index = raw as Record<string, unknown> | null;
  requireParts(index && index.schemaVersion === 1 && index.version === expected.version && index.arch === expected.arch
    && index.app === expected.app && isUpdatePart(index.package)
    && Array.isArray(index.files) && index.files.length <= LIMITS.files);
  const seen = new Set<string>();
  for (const file of index.files as Partial<UpdatePartFile>[]) {
    requireParts(typeof file?.path === 'string' && !/[\\\0]/.test(file.path)
      && file.path.split('/').every((segment) => segment && segment !== '.' && segment !== '..')
      && !seen.has(file.path));
    seen.add(file.path);
    requireParts(isCount(file.mode) && file.mode <= 0o777 && isCount(file.size) && file.size <= LIMITS.fileBytes
      && isCount(file.head) && isCount(file.tail)
      && file.head + file.tail < file.size && isSha256(file.sha256) && isSha256(file.bodySha256) && isUpdatePart(file.part));
  }
  const files = index.files as UpdatePartFile[];
  requireParts(files.reduce((total, { size }) => total + size, 0) <= LIMITS.totalBytes && edgeBytes(files) <= LIMITS.edgeBytes);
  return { package: index.package, files };
}

export function totalBytes(parts: UpdatePart[]): number {
  return [...new Map(parts.map((part) => [part.file, part.size])).values()].reduce((total, size) => total + size, 0);
}

async function hashFile(io: Files, file: string, range: { start: number; end: number }): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of io.createReadStream(file, range)) digest.update(chunk as Buffer);
  return digest.digest('hex');
}

async function filterConcurrently<T>(items: T[], keep: (item: T) => Promise<boolean>): Promise<T[]> {
  const kept = new Array<boolean>(items.length);
  let next = 0;
  const workers = await Promise.allSettled(Array.from({ length: CONCURRENCY }, async () => {
    while (next < items.length) {
      const index = next++;
      try {
        kept[index] = await keep(items[index]!);
      } catch (error) {
        next = items.length;
        throw error;
      }
    }
  }));
  const failed = workers.find((worker) => worker.status === 'rejected');
  if (failed) throw failed.reason;
  return items.filter((_item, index) => kept[index]);
}

export function findChangedFiles(io: Files, installedApp: string, files: UpdatePartFile[]): Promise<UpdatePartFile[]> {
  return filterConcurrently(files, async ({ path: relative, head, tail, size, bodySha256 }) => {
    try {
      return await hashFile(io, path.join(installedApp, relative), { start: head, end: size - tail - 1 }) !== bodySha256;
    } catch {
      return true;
    }
  });
}

function placeFiles(io: Files, app: string, installedApp: string, files: UpdatePartFile[], edges: Buffer): PlacedFile[] {
  const root = path.join(io.realpathSync.native(path.dirname(app)), path.basename(app));
  requireParts(io.lstatSync(root).isDirectory());
  let offset = 0;
  const take = (length: number) => edges.subarray(offset, offset += length);
  const placed = files.map((entry) => {
    const target = path.join(root, entry.path);
    const directory = path.dirname(target);
    requireParts(io.realpathSync.native(directory) === directory);
    return { entry, head: take(entry.head), tail: take(entry.tail), installed: path.join(installedApp, entry.path), target };
  });
  requireParts(offset === edges.length);
  return placed;
}

async function readUpdateEdges(io: Files, file: string, files: UpdatePartFile[]): Promise<Buffer> {
  const info = io.lstatSync(file);
  requireParts(info.isFile() && info.size === edgeBytes(files));
  return io.promises.readFile(file);
}

async function rejectLinksOutside(io: Files, app: string): Promise<void> {
  const root = io.realpathSync.native(app);
  const directories = [root];
  for (const directory of directories) {
    for (const item of await io.promises.readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, item.name);
      if (item.isDirectory()) directories.push(full);
      if (item.isSymbolicLink()) requireParts((await io.promises.realpath(full)).startsWith(root + path.sep));
    }
  }
}

async function reuseInstalledFile(io: Files, { entry, head, tail, installed, target }: PlacedFile): Promise<boolean> {
  const bodyEnd = entry.size - entry.tail;
  await io.promises.copyFile(installed, target, io.constants.COPYFILE_FICLONE | io.constants.COPYFILE_EXCL);
  await io.promises.chmod(target, 0o600);
  const handle = await io.promises.open(target, 'r+');
  try {
    await handle.truncate(bodyEnd);
    await handle.write(head, 0, head.length, 0);
    await handle.write(tail, 0, tail.length, bodyEnd);
  } finally {
    await handle.close();
  }
  if (await hashFile(io, target, { start: 0, end: Infinity }) !== entry.sha256) {
    await io.promises.rm(target);
    return false;
  }
  await io.promises.chmod(target, entry.mode);
  return true;
}

async function writeDownloadedFile(io: Files, { entry, head, tail, target }: PlacedFile, archive: string): Promise<void> {
  const digest = createHash('sha256');
  let written = 0;
  await pipeline(
    io.createReadStream(archive),
    createGunzip(),
    async function* (body: AsyncIterable<Buffer>) {
      yield head;
      yield* body;
      yield tail;
    },
    async function* (content: AsyncIterable<Buffer>) {
      for await (const chunk of content) {
        written += chunk.length;
        requireParts(written <= entry.size);
        digest.update(chunk);
        yield chunk;
      }
    },
    io.createWriteStream(target, { flags: 'wx', mode: 0o600 }),
  );
  requireParts(digest.digest('hex') === entry.sha256);
  await io.promises.chmod(target, entry.mode);
}

export interface ComposeUpdateInput {
  app: string;
  installedApp: string;
  files: UpdatePartFile[];
  changed: UpdatePartFile[];
  edgesFile: string;
  downloads: string;
}

export async function composeUpdate({ io, app, installedApp, files, changed, edgesFile, downloads, fetchParts }: ComposeUpdateInput & {
  io: Files;
  fetchParts: (parts: UpdatePart[]) => Promise<void>;
}): Promise<void> {
  const placed = placeFiles(io, app, installedApp, files, await readUpdateEdges(io, edgesFile, files));
  const mismatched = await filterConcurrently(
    placed.filter(({ entry }) => !changed.includes(entry)),
    async (file) => !await reuseInstalledFile(io, file),
  );
  const missing = [...placed.filter(({ entry }) => changed.includes(entry)), ...mismatched];
  if (mismatched.length) await fetchParts(mismatched.map(({ entry }) => entry.part));
  await filterConcurrently(missing, async (file) => {
    await writeDownloadedFile(io, file, path.join(downloads, file.entry.part.file));
    return true;
  });
  await rejectLinksOutside(io, app);
}
