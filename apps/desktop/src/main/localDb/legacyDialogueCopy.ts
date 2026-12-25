import type { Stats } from 'node:fs';
import fsp, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';

import { isProcessAlive, renameAtomicFile } from '../remote-agent/host/atomicJsonFile.js';

const STAGING_DIR_NAME = '.legacy-copy';
const STAGING_ENTRY_RE = /^(\d+)-[A-Za-z0-9]{6}$/;
const REPLACED_ENTRY_RE = /^(\d+)-[A-Za-z0-9]{6}-(\d{4}-\d{2}-\d{2})-(.+)$/;
const COMPARE_CHUNK_BYTES = 64 * 1024;

type CopyState = 'missing' | 'partial' | 'complete' | 'different';

export interface MoveLegacyDialogueDirOptions {
  stagingParent: string;
  copyDir: (src: string, dest: string) => Promise<void>;
  isTargetInUse: () => Promise<boolean>;
}

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function linkTarget(link: string): Promise<string> {
  return path.resolve(path.dirname(link), await fsp.readlink(link));
}

async function readFull(handle: FileHandle, buffer: Buffer, position: number): Promise<number> {
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, position + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled;
}

async function startsWithFile(source: string, prefix: string): Promise<boolean> {
  const sourceHandle = await fsp.open(source, 'r');
  try {
    const prefixHandle = await fsp.open(prefix, 'r');
    try {
      const sourceChunk = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
      const prefixChunk = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
      for (let position = 0; ; ) {
        const length = await readFull(prefixHandle, prefixChunk, position);
        if (length === 0) return true;
        const available = await readFull(sourceHandle, sourceChunk, position);
        if (available < length || sourceChunk.compare(prefixChunk, 0, length, 0, length) !== 0) return false;
        position += length;
      }
    } finally {
      await prefixHandle.close();
    }
  } finally {
    await sourceHandle.close();
  }
}

async function compareCopy(source: string, target: string, readContent: boolean): Promise<CopyState> {
  const [from, to] = await Promise.all([fsp.lstat(source), lstatOrNull(target)]);
  if (!to) return 'missing';
  if (from.isSymbolicLink() && to.isSymbolicLink()) {
    return await linkTarget(source) === await linkTarget(target) ? 'complete' : 'different';
  }
  if (from.isFile() && to.isFile()) {
    if (to.size > from.size || (readContent && !(await startsWithFile(source, target)))) return 'different';
    return to.size === from.size ? 'complete' : 'partial';
  }
  if (!from.isDirectory() || !to.isDirectory()) return 'different';

  const entries = await fsp.readdir(source, { withFileTypes: true });
  const sourceNames = new Set(entries.map((entry) => entry.name));
  const targetNames = new Set(await fsp.readdir(target));
  for (const name of targetNames) if (!sourceNames.has(name)) return 'different';
  let state: CopyState = targetNames.size === 0 && entries.length > 0 ? 'partial' : 'complete';
  for (const entry of entries) {
    if (!targetNames.has(entry.name)) {
      const skippedByMigration = entry.isSymbolicLink() || (entry.isDirectory() && entry.name === 'node_modules');
      if (!skippedByMigration) state = 'partial';
      continue;
    }
    const child = await compareCopy(path.join(source, entry.name), path.join(target, entry.name), readContent);
    if (child === 'different') return child;
    if (child !== 'complete') state = 'partial';
  }
  return state;
}

export async function copyLegacyDialogueDir(src: string, dest: string): Promise<void> {
  await fsp.cp(src, dest, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: async (from, to) => {
      if (process.platform !== 'win32' || !(await fsp.lstat(from)).isSymbolicLink()) return true;
      if (!(await fsp.stat(from).catch(() => null))?.isDirectory()) return true;
      await fsp.symlink(await linkTarget(from), to, 'junction');
      return false;
    },
  });
}

export async function moveLegacyDialogueDir(
  source: string,
  target: string,
  options: MoveLegacyDialogueDirOptions,
): Promise<'copied' | 'complete' | 'kept'> {
  const inspect = async (dir = target): Promise<CopyState> => {
    if (await compareCopy(source, dir, false) === 'different') return 'different';
    const state = await compareCopy(source, dir, true);
    return state === 'partial' && await options.isTargetInUse() ? 'different' : state;
  };
  const before = await inspect();
  if (before === 'complete') return before;
  if (before === 'different') return 'kept';

  const stagingRoot = path.join(options.stagingParent, STAGING_DIR_NAME);
  await fsp.mkdir(stagingRoot, { recursive: true });
  const staging = await fsp.mkdtemp(path.join(stagingRoot, `${process.pid}-`));
  const previous = `${staging}-${path.basename(path.dirname(target))}-${path.basename(target)}`;
  try {
    const copy = path.join(staging, 'copy');
    await options.copyDir(source, copy);
    const current = await inspect();
    if (current === 'complete') return current;
    if (current === 'different') return 'kept';
    if (current === 'partial') await renameAtomicFile(target, previous);
    else await fsp.mkdir(path.dirname(target), { recursive: true });
    try {
      if (current === 'partial' && await inspect(previous) !== 'partial') {
        throw new Error('Dialogue folder changed while it was being replaced');
      }
      await renameAtomicFile(copy, target);
    } catch (error) {
      if (current === 'partial') await renameAtomicFile(previous, target);
      throw error;
    }
    if (current === 'partial') await renameAtomicFile(previous, path.join(staging, 'previous')).catch(() => undefined);
    return 'copied';
  } finally {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function removeAbandonedDialogueCopies(stagingParent: string): Promise<void> {
  const stagingRoot = path.join(stagingParent, STAGING_DIR_NAME);
  if (!(await lstatOrNull(stagingRoot))?.isDirectory()) return;
  for (const name of await fsp.readdir(stagingRoot)) {
    const replaced = REPLACED_ENTRY_RE.exec(name);
    if (replaced && !isProcessAlive(Number(replaced[1]))) {
      const target = path.join(stagingParent, replaced[2], replaced[3]);
      const restored = await lstatOrNull(target) ? path.join(stagingRoot, `kept-${name}`) : target;
      await renameAtomicFile(path.join(stagingRoot, name), restored).catch(() => undefined);
      continue;
    }
    const pid = STAGING_ENTRY_RE.exec(name)?.[1];
    if (!pid || isProcessAlive(Number(pid))) continue;
    await fsp.rm(path.join(stagingRoot, name), { recursive: true, force: true }).catch(() => undefined);
  }
}
