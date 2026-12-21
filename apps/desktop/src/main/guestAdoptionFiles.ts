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

async function copyFileIfAbsent(source: string, target: string): Promise<void> {
  try {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'EEXIST') return;
    throw error;
  }
}

async function copyDirectoryIfPresent(source: string, target: string): Promise<void> {
  try {
    await fs.promises.access(source);
  } catch {
    return;
  }
  await fs.promises.cp(source, target, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: (entry) => !isSkippedEntry(entry),
  });
}

export async function copyGuestOwnerFiles(
  userDataDir: string,
  fromOwnerId: string,
  toOwnerId: string,
  selection: GuestAdoptionFileSelection,
): Promise<void> {
  const from = (...parts: string[]) => ownerScopedPath(userDataDir, fromOwnerId, ...parts);
  const to = (...parts: string[]) => ownerScopedPath(userDataDir, toOwnerId, ...parts);
  const files: string[] = [...GUEST_ADOPTION_SETTINGS_FILES];
  if (selection.projects) files.push(...GUEST_ADOPTION_PROJECT_FILES);
  if (selection.memory) files.push(...GUEST_ADOPTION_MEMORY_FILES);
  for (const file of files) await copyFileIfAbsent(from(file), to(file));
  if (selection.memory) {
    for (const directory of GUEST_ADOPTION_MEMORY_DIRS) {
      await copyDirectoryIfPresent(from(directory), to(directory));
    }
  }
}
