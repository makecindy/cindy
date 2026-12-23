import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ownerScopedPath } from './dataOwnerPath.js';

export const GUEST_ADOPTION_SETTINGS_FILES = [
  'model-groups.json',
  'model-disable-prefs.json',
  'model-context-limit-prefs.json',
  'provider-order-prefs.json',
] as const;

export const GUEST_ADOPTION_PROJECT_FILES = [
  'project-directories.json',
  'project-icons.json',
  'project-notification-mutes.json',
  'sidebar-settings.json',
] as const;

export const GUEST_ADOPTION_MEMORY_FILES = ['memory-settings.json'] as const;
export const GUEST_ADOPTION_MEMORY_DIRS = ['user-memory', 'maker-memory'] as const;
export const GUEST_ADOPTION_PARTNER_DIRS = ['bots'] as const;

const MEMORY_INDEX_FILE = 'MEMORY.md';
const GUEST_ADOPTION_COPY_JOURNAL = 'guest-adoption-copied-files.jsonl';
const GUEST_ADOPTION_STAGING_DIR = 'guest-adoption-staging';
const SKIPPED_ENTRY_PATTERNS = [
  /^fts\.db/,
  /\.tmp$/,
  /\.tmp-\d+$/,
  /\.tmp-\d+-\d+$/,
  /\.migrating-\d+-\d+$/,
  /\.lock$/,
  /^\.cindy-merge-/,
];
const HARD_LINK_UNSUPPORTED = ['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'];

export interface GuestAdoptionFileSelection {
  projects: boolean;
  memory: boolean;
  partners: boolean;
}

function directoryEntries(directory: string): fs.Dirent[] {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return [];
    throw error;
  }
}

function countMemoryFilesIn(directory: string): number {
  return directoryEntries(directory).filter(
    (entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== MEMORY_INDEX_FILE,
  ).length;
}

export function countOwnerMemoryFiles(userDataDir: string, ownerId: string): number {
  const root = ownerScopedPath(userDataDir, ownerId);
  let count = countMemoryFilesIn(path.join(root, 'user-memory'));
  const projectMemoryRoot = path.join(root, 'maker-memory');
  for (const entry of directoryEntries(projectMemoryRoot)) {
    if (entry.isDirectory()) count += countMemoryFilesIn(path.join(projectMemoryRoot, entry.name));
  }
  return count;
}

function isSkippedEntry(file: string): boolean {
  const name = path.basename(file);
  return SKIPPED_ENTRY_PATTERNS.some((pattern) => pattern.test(name));
}

interface CopyJournalEntry {
  copy: string;
  stage: string;
  mode?: 'creating' | 'copy';
}

async function sealUnfinishedRecord(handle: fs.promises.FileHandle): Promise<void> {
  const { size } = await handle.stat({ bigint: true });
  if (size === 0n) return;
  const last = Buffer.alloc(1);
  await handle.read(last, 0, 1, size - 1n);
  if (last[0] === 0x0a) return;
  await handle.appendFile('\n');
  await handle.datasync();
}

class CopyJournal {
  private constructor(
    private readonly handle: fs.promises.FileHandle,
    private readonly stagingDir: string,
  ) {}

  static async open(userDataDir: string, ownerId: string): Promise<CopyJournal> {
    const stagingDir = copyStagingDir(userDataDir, ownerId);
    await fs.promises.mkdir(stagingDir, { recursive: true });
    const handle = await fs.promises.open(copyJournalPath(userDataDir, ownerId), 'a+');
    try {
      await sealUnfinishedRecord(handle);
    } catch (error) {
      await handle.close();
      throw error;
    }
    return new CopyJournal(handle, stagingDir);
  }

  nextStage(): string {
    return path.join(this.stagingDir, randomUUID());
  }

  async record(entry: CopyJournalEntry): Promise<void> {
    await this.handle.appendFile(`${JSON.stringify(entry)}\n`);
    await this.handle.datasync();
  }

  close(): Promise<void> {
    return this.handle.close();
  }
}

const COPY_CHUNK_BYTES = 1024 * 1024;
const READONLY_ERROR_CODES = ['EACCES', 'EPERM'] as const;

function targetModeFrom(sourceMode: number): number {
  const mode = sourceMode & 0o777;
  return process.platform === 'win32' ? mode | 0o200 : mode;
}

async function copyHandleBytes(
  source: fs.promises.FileHandle,
  target: fs.promises.FileHandle,
): Promise<void> {
  const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let position = 0;
  for (;;) {
    const { bytesRead } = await source.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) break;
    let offset = 0;
    while (offset < bytesRead) {
      const { bytesWritten } = await target.write(chunk, offset, bytesRead - offset, position + offset);
      if (bytesWritten <= 0) throw new Error('short write while copying guest adoption file');
      offset += bytesWritten;
    }
    position += bytesRead;
  }
}

async function stageFileCopy(source: string, stage: string): Promise<boolean> {
  let sourceHandle: fs.promises.FileHandle | undefined;
  let stageHandle: fs.promises.FileHandle | undefined;
  let createdStage = false;
  try {
    try {
      sourceHandle = await fs.promises.open(source, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
      throw error;
    }
    const sourceStat = await sourceHandle.stat({ bigint: true });
    const targetMode = targetModeFrom(Number(sourceStat.mode));
    stageHandle = await fs.promises.open(stage, 'wx', 0o600);
    createdStage = true;
    await copyHandleBytes(sourceHandle, stageHandle);
    await stageHandle.datasync();
    await stageHandle.chmod(targetMode);
    await stageHandle.close();
    stageHandle = undefined;
    createdStage = false;
    await sourceHandle.close();
    sourceHandle = undefined;
    return true;
  } finally {
    await stageHandle?.close().catch(() => undefined);
    await sourceHandle?.close().catch(() => undefined);
    if (createdStage) await removeIfPresent(stage).catch(() => undefined);
  }
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.promises.lstat(file, { bigint: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
    throw error;
  }
}

async function removeIfStill(file: string, created: fs.BigIntStats): Promise<void> {
  const current = await fs.promises.lstat(file, { bigint: true }).catch(() => null);
  if (current && current.dev === created.dev && current.ino === created.ino) await removeIfPresent(file);
}

async function copyExclusively(stage: string, target: string, journal: CopyJournal): Promise<void> {
  await journal.record({ copy: target, stage, mode: 'creating' });
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(target, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') return;
    throw error;
  }
  let sourceHandle: fs.promises.FileHandle | undefined;
  let unrecorded: fs.BigIntStats | null = null;
  try {
    unrecorded = await handle.stat({ bigint: true });
    await journal.record({ copy: target, stage, mode: 'copy' });
    unrecorded = null;
    sourceHandle = await fs.promises.open(stage, 'r');
    const stageStat = await sourceHandle.stat({ bigint: true });
    await copyHandleBytes(sourceHandle, handle);
    await handle.datasync();
    await handle.chmod(targetModeFrom(Number(stageStat.mode)));
  } finally {
    await sourceHandle?.close().catch(() => undefined);
    await handle.close();
    if (unrecorded) await removeIfStill(target, unrecorded).catch(() => undefined);
  }
}

async function copyFileIfAbsent(source: string, target: string, journal: CopyJournal): Promise<void> {
  if (!(await pathExists(source)) || (await pathExists(target))) return;
  const stage = journal.nextStage();
  if (!(await stageFileCopy(source, stage))) return;
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await journal.record({ copy: target, stage });
  try {
    await fs.promises.link(stage, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code ?? '';
    if (code === 'EEXIST') return;
    if (!HARD_LINK_UNSUPPORTED.includes(code)) throw error;
    await copyExclusively(stage, target, journal);
  }
}

async function copyDirectoryIfPresent(source: string, target: string, journal: CopyJournal): Promise<void> {
  for (const entry of directoryEntries(source)) {
    const from = path.join(source, entry.name);
    if (isSkippedEntry(from)) continue;
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyDirectoryIfPresent(from, to, journal);
    else if (entry.isFile()) await copyFileIfAbsent(from, to, journal);
  }
}

function copyJournalPath(userDataDir: string, ownerId: string): string {
  return ownerScopedPath(userDataDir, ownerId, GUEST_ADOPTION_COPY_JOURNAL);
}

function copyStagingDir(userDataDir: string, ownerId: string): string {
  return ownerScopedPath(userDataDir, ownerId, GUEST_ADOPTION_STAGING_DIR);
}

export async function copyGuestOwnerFiles(
  userDataDir: string,
  fromOwnerId: string,
  toOwnerId: string,
  selection: GuestAdoptionFileSelection,
): Promise<void> {
  const from = (...parts: string[]) => ownerScopedPath(userDataDir, fromOwnerId, ...parts);
  const to = (...parts: string[]) => ownerScopedPath(userDataDir, toOwnerId, ...parts);
  await discardGuestOwnerFileCopies(userDataDir, toOwnerId);
  const journal = await CopyJournal.open(userDataDir, toOwnerId);
  try {
    const files: string[] = [...GUEST_ADOPTION_SETTINGS_FILES];
    if (selection.projects) files.push(...GUEST_ADOPTION_PROJECT_FILES);
    if (selection.memory) files.push(...GUEST_ADOPTION_MEMORY_FILES);
    for (const file of files) await copyFileIfAbsent(from(file), to(file), journal);
    if (selection.memory) {
      for (const directory of GUEST_ADOPTION_MEMORY_DIRS) {
        await copyDirectoryIfPresent(from(directory), to(directory), journal);
      }
    }
    if (selection.partners) {
      for (const directory of GUEST_ADOPTION_PARTNER_DIRS) {
        await copyDirectoryIfPresent(from(directory), to(directory), journal);
      }
    }
  } finally {
    await journal.close();
  }
}

async function makeFileWritableIfReadOnly(file: string): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(file, { bigint: true });
    const mode = Number(stat.mode);
    if (stat.isSymbolicLink() || (mode & 0o200) !== 0) return false;
    await fs.promises.chmod(file, (mode & 0o777) | 0o200);
    return true;
  } catch {
    return false;
  }
}

async function makeTreeWritable(directory: string): Promise<void> {
  let stat: fs.BigIntStats;
  try {
    stat = await fs.promises.lstat(directory, { bigint: true });
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  const mode = Number(stat.mode);
  if (stat.isDirectory()) {
    if ((mode & 0o700) !== 0o700) {
      await fs.promises.chmod(directory, (mode & 0o777) | 0o700).catch(() => undefined);
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      await makeTreeWritable(path.join(directory, entry.name));
    }
    return;
  }
  if (process.platform === 'win32' && (mode & 0o200) === 0) {
    await fs.promises.chmod(directory, (mode & 0o777) | 0o200).catch(() => undefined);
  }
}

async function removeDirectoryIfPresent(directory: string): Promise<void> {
  try {
    await fs.promises.rm(directory, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (!code || !READONLY_ERROR_CODES.includes(code as (typeof READONLY_ERROR_CODES)[number])) throw error;
    await makeTreeWritable(directory);
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

async function removeIfPresent(file: string): Promise<void> {
  try {
    await fs.promises.unlink(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return;
    if (code && READONLY_ERROR_CODES.includes(code as (typeof READONLY_ERROR_CODES)[number])) {
      if (await makeFileWritableIfReadOnly(file)) {
        try {
          await fs.promises.unlink(file);
          return;
        } catch (retryError) {
          if ((retryError as NodeJS.ErrnoException | null)?.code === 'ENOENT') return;
          throw retryError;
        }
      }
    }
    throw error;
  }
}

function within(entry: unknown, directory: string): string | null {
  if (typeof entry !== 'string') return null;
  const resolved = path.resolve(entry);
  return resolved.startsWith(`${directory}${path.sep}`) ? resolved : null;
}

function journalEntries(raw: string, ownerRoot: string, stagingDir: string): CopyJournalEntry[] {
  const entries: CopyJournalEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let entry: Partial<Record<keyof CopyJournalEntry, unknown>> | null;
    try {
      entry = JSON.parse(line) as Partial<Record<keyof CopyJournalEntry, unknown>> | null;
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const copy = within(entry.copy, ownerRoot);
    const stage = within(entry.stage, stagingDir);
    if (!copy || !stage || within(copy, stagingDir)) continue;
    entries.push(entry.mode === 'copy' || entry.mode === 'creating' ? { copy, stage, mode: entry.mode } : { copy, stage });
  }
  return entries;
}

async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [left, right] = await Promise.all([
      fs.promises.lstat(a, { bigint: true }),
      fs.promises.lstat(b, { bigint: true }),
    ]);
    return left.dev === right.dev && left.ino === right.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
    throw error;
  }
}

async function readExact(
  handle: fs.promises.FileHandle,
  buffer: Buffer,
  length: number,
  position: number,
): Promise<boolean> {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) return false;
    offset += bytesRead;
  }
  return true;
}

async function isPrefixOfFile(copy: string, stage: string): Promise<boolean> {
  let copyHandle: fs.promises.FileHandle | undefined;
  let stageHandle: fs.promises.FileHandle | undefined;
  try {
    try {
      copyHandle = await fs.promises.open(copy, 'r');
      stageHandle = await fs.promises.open(stage, 'r');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'EISDIR') return false;
      throw error;
    }
    const [copyStat, stageStat] = await Promise.all([
      copyHandle.stat({ bigint: true }),
      stageHandle.stat({ bigint: true }),
    ]);
    if (!copyStat.isFile() || !stageStat.isFile() || copyStat.size > stageStat.size) return false;
    const copyChunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    const stageChunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let position = 0;
    let remaining = copyStat.size;
    while (remaining > 0n) {
      const toRead = remaining > BigInt(COPY_CHUNK_BYTES) ? COPY_CHUNK_BYTES : Number(remaining);
      const [leftOk, rightOk] = await Promise.all([
        readExact(copyHandle, copyChunk, toRead, position),
        readExact(stageHandle, stageChunk, toRead, position),
      ]);
      if (!leftOk || !rightOk) return false;
      if (!copyChunk.subarray(0, toRead).equals(stageChunk.subarray(0, toRead))) return false;
      position += toRead;
      remaining -= BigInt(toRead);
    }
    return true;
  } finally {
    await stageHandle?.close().catch(() => undefined);
    await copyHandle?.close().catch(() => undefined);
  }
}

async function isEmptyFile(file: string): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(file, { bigint: true });
    return stat.isFile() && stat.size === 0n;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
    throw error;
  }
}

async function isOwnCopy({ copy, stage, mode }: CopyJournalEntry): Promise<boolean> {
  if (mode === 'creating') return isEmptyFile(copy);
  if (mode !== 'copy') return sameFile(copy, stage);
  return isPrefixOfFile(copy, stage);
}

async function readJournal(file: string): Promise<string> {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return '';
    throw error;
  }
}

export async function discardGuestOwnerFileCopies(userDataDir: string, ownerId: string): Promise<void> {
  const journal = copyJournalPath(userDataDir, ownerId);
  const stagingDir = path.resolve(copyStagingDir(userDataDir, ownerId));
  const ownerRoot = path.resolve(ownerScopedPath(userDataDir, ownerId));
  for (const entry of journalEntries(await readJournal(journal), ownerRoot, stagingDir)) {
    if (await isOwnCopy(entry)) await removeIfPresent(entry.copy);
  }
  await removeDirectoryIfPresent(stagingDir);
  await removeIfPresent(journal);
}

export async function forgetGuestOwnerFileCopies(userDataDir: string, ownerId: string): Promise<void> {
  await removeDirectoryIfPresent(copyStagingDir(userDataDir, ownerId));
  await removeIfPresent(copyJournalPath(userDataDir, ownerId));
}
