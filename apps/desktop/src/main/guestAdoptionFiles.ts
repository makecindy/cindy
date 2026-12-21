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

const MEMORY_INDEX_FILE = 'MEMORY.md';
const GUEST_ADOPTION_COPY_JOURNAL = 'guest-adoption-copied-files.jsonl';
const SKIPPED_ENTRY_PATTERNS = [/^fts\.db/, /\.tmp$/, /\.tmp-\d+$/, /\.lock$/, /^\.cindy-merge-/];

export interface GuestAdoptionFileSelection {
  projects: boolean;
  memory: boolean;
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

type CopyJournalEntry = { copy: string } | { keep: string };

class CopyJournal {
  private constructor(private readonly handle: fs.promises.FileHandle) {}

  static async open(file: string): Promise<CopyJournal> {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    return new CopyJournal(await fs.promises.open(file, 'a'));
  }

  async record(entry: CopyJournalEntry): Promise<void> {
    await this.handle.appendFile(`${JSON.stringify(entry)}\n`);
    await this.handle.datasync();
  }

  close(): Promise<void> {
    return this.handle.close();
  }
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.promises.lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false;
    throw error;
  }
}

async function copyFileIfAbsent(source: string, target: string, journal: CopyJournal): Promise<void> {
  if (!(await pathExists(source)) || (await pathExists(target))) return;
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await journal.record({ copy: target });
  try {
    await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'EEXIST') {
      await journal.record({ keep: target });
      return;
    }
    if (code === 'ENOENT') return;
    throw error;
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

export async function copyGuestOwnerFiles(
  userDataDir: string,
  fromOwnerId: string,
  toOwnerId: string,
  selection: GuestAdoptionFileSelection,
): Promise<void> {
  const from = (...parts: string[]) => ownerScopedPath(userDataDir, fromOwnerId, ...parts);
  const to = (...parts: string[]) => ownerScopedPath(userDataDir, toOwnerId, ...parts);
  const journal = await CopyJournal.open(copyJournalPath(userDataDir, toOwnerId));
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
  } finally {
    await journal.close();
  }
}

async function removeIfPresent(file: string): Promise<void> {
  try {
    await fs.promises.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
  }
}

function insideOwnerRoot(entry: unknown, ownerRoot: string): string | null {
  if (typeof entry !== 'string') return null;
  const resolved = path.resolve(entry);
  return resolved.startsWith(`${ownerRoot}${path.sep}`) ? resolved : null;
}

function journalEntries(raw: string, ownerRoot: string): string[] {
  const copied = new Set<string>();
  const kept = new Set<string>();
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let entry: Partial<Record<'copy' | 'keep', unknown>> | null;
    try {
      entry = JSON.parse(line) as Partial<Record<'copy' | 'keep', unknown>> | null;
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const copy = insideOwnerRoot(entry.copy, ownerRoot);
    const keep = insideOwnerRoot(entry.keep, ownerRoot);
    if (copy) copied.add(copy);
    if (keep) kept.add(keep);
  }
  return [...copied].filter((file) => !kept.has(file));
}

export async function discardGuestOwnerFileCopies(userDataDir: string, ownerId: string): Promise<void> {
  const journal = copyJournalPath(userDataDir, ownerId);
  let raw: string;
  try {
    raw = await fs.promises.readFile(journal, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return;
    throw error;
  }
  const ownerRoot = path.resolve(ownerScopedPath(userDataDir, ownerId));
  for (const file of journalEntries(raw, ownerRoot)) await removeIfPresent(file);
  await removeIfPresent(journal);
}

export async function forgetGuestOwnerFileCopies(userDataDir: string, ownerId: string): Promise<void> {
  await removeIfPresent(copyJournalPath(userDataDir, ownerId));
}
