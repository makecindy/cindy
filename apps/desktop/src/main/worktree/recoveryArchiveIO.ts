import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';

export interface FileEvidence {
  kind: 'file' | 'link' | 'directory';
  hash: string;
  mode: number;
}

export interface WorktreeRecoveryArchive {
  file: string;
  encryptedKey: string;
  iv: string;
  tag: string;
  files: Record<string, FileEvidence>;
}

function restorableMode(mode: number): number {
  return mode & (process.platform === 'win32' ? 0o666 : 0o777);
}

const UNREADABLE = new Set(['EACCES', 'EPERM', 'EIO', 'ELOOP']);
const GONE = new Set(['ENOENT', 'ENOTDIR']);

export async function inventoryWorktree(root: string, maxBytes?: number, excludePaths: readonly string[] = [], unsupported?: string[], unreadable?: string[]): Promise<Record<string, FileEvidence>> {
  const files: Record<string, FileEvidence> = Object.create(null);
  const excluded = new Set(excludePaths);
  let bytes = 0;
  const readable = async <T>(relative: string, read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!unreadable || !relative || !(UNREADABLE.has(code) || GONE.has(code))) throw error;
      if (UNREADABLE.has(code)) unreadable.push(relative);
    }
  };
  const walk = async (directory: string): Promise<void> => {
    const names = await readable(path.relative(root, directory), () => fs.readdir(directory));
    if (!names) {
      delete files[path.relative(root, directory)];
      return;
    }
    for (const name of names) {
      if (directory === root && name === '.git') continue;
      const absolute = path.join(directory, name);
      const relative = path.relative(root, absolute);
      if (unreadable && excluded.has(relative)) continue;
      const stat = await readable(relative, () => fs.lstat(absolute));
      if (!stat) continue;
      if (stat.isDirectory() && excluded.has(relative)) continue;
      const mode = restorableMode(stat.mode);
      if (stat.isSymbolicLink()) {
        const target = await readable(relative, () => fs.readlink(absolute));
        if (target !== undefined) files[relative] = { kind: 'link', hash: target, mode };
      } else if (stat.isDirectory()) {
        files[relative] = { kind: 'directory', hash: '', mode };
        await walk(absolute);
      } else if (stat.isFile()) {
        bytes += stat.size;
        if (maxBytes !== undefined && bytes > maxBytes) throw new Error('MIGRATION_FILE_TOO_LARGE');
        const digest = await readable(relative, async () => {
          const hash = createHash('sha256');
          for await (const chunk of createReadStream(absolute)) hash.update(chunk);
          return hash.digest('hex');
        });
        if (digest) files[relative] = { kind: 'file', hash: digest, mode };
      } else if (unsupported) {
        unsupported.push(relative);
      } else {
        throw new Error('worktree contains an unsupported filesystem entry');
      }
    }
  };
  await walk(root);
  return files;
}

export function sameWorktreeFiles(
  actual: Record<string, FileEvidence>,
  saved: Record<string, FileEvidence>,
  allowMissing = false,
): boolean {
  if (!allowMissing && Object.keys(actual).length !== Object.keys(saved).length) return false;
  return Object.entries(actual).every(([name, file]) => {
    const expected = saved[name];
    return expected?.kind === file.kind && expected.hash === file.hash && expected.mode === file.mode;
  });
}

function sameRestoredWorktreeEntry(
  actual: FileEvidence,
  expected: FileEvidence,
  platform: NodeJS.Platform,
): boolean {
  if (actual.kind !== expected.kind || actual.hash !== expected.hash) return false;
  if (platform !== 'win32') return actual.mode === expected.mode;
  if (actual.kind === 'directory') return true;
  if (actual.kind === 'file') return (actual.mode & 0o200) === (expected.mode & 0o200);
  return actual.mode === expected.mode;
}

export function sameRestoredWorktreeFiles(
  actual: Record<string, FileEvidence>,
  saved: Record<string, FileEvidence>,
  allowMissing = false,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return sameWorktreeFiles(actual, saved, allowMissing);
  if (!allowMissing && Object.keys(actual).length !== Object.keys(saved).length) return false;
  return Object.entries(actual).every(([name, file]) => {
    const expected = saved[name];
    return !!expected && sameRestoredWorktreeEntry(file, expected, platform);
  });
}

function archivePath(directory: string, archive: Pick<WorktreeRecoveryArchive, 'file'>): string {
  if (!/^[a-f0-9-]+\.tar\.gz\.enc$/.test(archive.file)) throw new Error('invalid recovery archive path');
  return path.join(directory, archive.file);
}

function decryptArchive(archive: WorktreeRecoveryArchive, key: Uint8Array) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(archive.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(archive.tag, 'base64'));
  return decipher;
}

export async function verifyRecoveryArchive(archive: WorktreeRecoveryArchive, directory: string, key: Uint8Array, maxBytes?: number): Promise<void> {
  const files: Record<string, FileEvidence> = Object.create(null);
  const entries: Promise<void>[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  const parser = tar.t({
    strict: true,
    onReadEntry(entry) {
      bytes += entry.size ?? 0;
      if (maxBytes !== undefined && bytes > maxBytes) throw new Error('MIGRATION_FILE_TOO_LARGE');
      const name = path.normalize(entry.path).replace(/[\\/]+$/, '');
      if (name === '.' && entry.type === 'Directory' && Object.keys(archive.files).length === 0) {
        entry.resume();
        return;
      }
      if (path.isAbsolute(name) || name === '..' || name.startsWith(`..${path.sep}`) || name === '.git') {
        throw new Error('unsafe worktree archive entry');
      }
      if (!Object.hasOwn(archive.files, name) || seen.has(name)) throw new Error('unexpected worktree archive entry');
      seen.add(name);
      const check = (async () => {
        if (files[name]) throw new Error('duplicate worktree archive entry');
        const hash = createHash('sha256');
        for await (const chunk of entry) hash.update(chunk);
        const mode = restorableMode(entry.mode ?? 0);
        if (entry.type === 'Directory') files[name] = { kind: 'directory', hash: '', mode };
        else if (entry.type === 'SymbolicLink') {
          if (typeof entry.linkpath !== 'string') throw new Error('invalid archive symbolic link');
          files[name] = { kind: 'link', hash: entry.linkpath, mode };
        }
        else if (entry.type === 'Link') {
          if (typeof entry.linkpath !== 'string') throw new Error('invalid archive hard link');
          const target = archive.files[path.normalize(entry.linkpath)];
          if (target?.kind !== 'file') throw new Error('invalid archive hard link');
          files[name] = { ...target, mode };
        } else if (entry.type === 'File') files[name] = { kind: 'file', hash: hash.digest('hex'), mode };
        else throw new Error('unsupported worktree archive entry');
      })();
      void check.catch(() => {});
      entries.push(check);
    },
  });
  await pipeline(createReadStream(archivePath(directory, archive)), decryptArchive(archive, key), parser);
  await Promise.all(entries);
  if (!sameWorktreeFiles(files, archive.files)) throw new Error('archive content does not match worktree inventory');
}

export interface ArchiveSelection {
  files: Record<string, FileEvidence>;
  skipped: Array<{ path: string; code: string }>;
}

export type ArchiveLeniency = 'unreadable' | 'changing';
const MAX_SETTLING_ATTEMPTS = 5;

function unsettledEntries(
  before: Record<string, FileEvidence>,
  after: Record<string, FileEvidence>,
  widen: boolean,
): string[] {
  const names = new Set<string>();
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = before[name];
    const is = after[name];
    if (was && is) {
      if (was.kind !== is.kind || was.hash !== is.hash || was.mode !== is.mode) names.add(name);
      continue;
    }
    const parent = path.dirname(name);
    names.add(widen && parent !== '.' ? parent : name);
  }
  return [...names];
}

export async function createRecoveryArchive(root: string, resourceId: string, directory: string, key: Uint8Array, encryptedKey: string, iv: Uint8Array, maxBytes?: number, excludePaths: readonly string[] = [], select?: (files: Record<string, FileEvidence>, unsupported: string[]) => ArchiveSelection, leniency?: ArchiveLeniency): Promise<WorktreeRecoveryArchive & { skipped?: ArchiveSelection['skipped'] }> {
  const unsettled = new Set<string>();
  const inventoryOf = (limit: number | undefined, unsupported?: string[], unreadable?: string[]) =>
    inventoryWorktree(root, limit, [...excludePaths, ...unsettled], unsupported, unreadable);
  for (let attempt = 1; ; attempt++) {
    const unsupported = select ? [] as string[] : undefined;
    const unreadable = leniency ? [] as string[] : undefined;
    const inventory = await inventoryOf(maxBytes, unsupported, unreadable);
    const selection = select?.(inventory, unsupported!);
    const files = selection?.files ?? inventory;
    const nonce = attempt === 1 ? iv : randomBytes(iv.length);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const file = `${resourceId}-${randomUUID()}.tar.gz.enc`;
    await fs.mkdir(directory, { recursive: true });
    const target = archivePath(directory, { file });
    try {
      const names = Object.keys(files);
      const packOptions = { cwd: root, gzip: true, follow: false, noDirRecurse: true, strict: true };
      const contents = tar.c(packOptions, names.length ? names : ['.']);
      await pipeline(
        contents,
        cipher,
        createWriteStream(target, { flags: 'wx', mode: 0o600 }),
      );
      const handle = await fs.open(target, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      const archive = { file, encryptedKey, iv: Buffer.from(nonce).toString('base64'), tag: cipher.getAuthTag().toString('base64'), files };
      await verifyRecoveryArchive(archive, directory, key, maxBytes);
      const after = await inventoryOf(undefined, unsupported && [], unreadable && []);
      const appeared = leniency === 'changing' ? Object.keys(after).filter((name) => !inventory[name]) : [];
      for (const name of appeared) delete after[name];
      if (!sameWorktreeFiles(after, inventory)) throw new Error('worktree changed during archive');
      if (!selection) return archive;
      const left = (names: Iterable<string>, code: string) =>
        [...names].map((name) => ({ path: name.split(path.sep).join('/'), code }));
      return {
        ...archive,
        skipped: [
          ...selection.skipped,
          ...left(unreadable ?? [], 'MIGRATION_FILE_UNREADABLE'),
          ...left([...unsettled, ...appeared], 'MIGRATION_FILE_CHANGED'),
        ],
      };
    } catch (error) {
      await fs.rm(target, { force: true });
      if (!leniency) throw error;
      const moved = unsettledEntries(inventory, await inventoryOf(undefined, unsupported && [], []), attempt > 1);
      if (!moved.length) throw error;
      if (leniency !== 'changing' || attempt === MAX_SETTLING_ATTEMPTS) throw new Error('MIGRATION_WORKSPACE_CHANGED');
      for (const name of moved) unsettled.add(name);
    }
  }
}

export async function extractRecoveryArchive(archive: WorktreeRecoveryArchive, staging: string, keep: boolean, directory: string, key: Uint8Array, maxBytes?: number, exactCopy = false): Promise<void> {
  await verifyRecoveryArchive(archive, directory, key, maxBytes);
  const skipLinks = (_path: string, entry: tar.ReadEntry | Stats) => !('type' in entry && entry.type === 'SymbolicLink');
  await pipeline(
    createReadStream(archivePath(directory, archive)), decryptArchive(archive, key),
    tar.x({ cwd: staging, strict: true, preservePaths: false, unlink: !keep, keep, ...(exactCopy ? { filter: skipLinks } : {}) }),
  );
  if (exactCopy) {
    const entries = Object.entries(archive.files);
    let pending = [];
    for (const [name, file] of entries) {
      if (file.kind !== 'link') continue;
      const target = path.join(staging, name);
      if (!keep || !await fs.lstat(target).then(() => true, () => false)) pending.push({ target, link: file.hash });
    }
    while (pending.length) {
      const waiting = [];
      for (const entry of pending) {
        if (await fs.stat(path.resolve(path.dirname(entry.target), entry.link)).then(() => true, () => false)) await fs.symlink(entry.link, entry.target);
        else waiting.push(entry);
      }
      if (waiting.length === pending.length) {
        for (const entry of waiting) await fs.symlink(entry.link, entry.target);
        break;
      }
      pending = waiting;
    }
    for (const [name, file] of entries.reverse()) {
      if (file.kind === 'link') continue;
      const target = path.join(staging, name);
      if (restorableMode((await fs.lstat(target)).mode) !== file.mode) await fs.chmod(target, file.mode);
    }
  }
  if (!sameRestoredWorktreeFiles(await inventoryWorktree(staging), archive.files)) {
    throw new Error('restored worktree files do not match recovery archive');
  }
}
