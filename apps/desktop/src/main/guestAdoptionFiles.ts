import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { activeMemoryScopeDirNames, localScopeDirectory, readStoredScope } from '@cindy/maker-core/memory-scope-directory';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { memoryScopeDirNames } from '@cindy/maker-core/memory-storage';
import { isManagedWorktreeDirectoryName } from '../shared/managedWorktreePaths.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../shared/projectAutomationPaths.js';

import { guestAdoptionPathMapper, guestAdoptionPathMatcher, type GuestAdoptionWorkspace } from './guestAdoptionPaths.js';
import { ownerScopedPath } from './dataOwnerPath.js';
import { TEAMMATE_MEMORY_MOVE_RECEIPT_FILE } from './maker-ipc/botProjectGitignore.js';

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
  /^\.cindy-merge-/,
];
const BOT_TASK_RESPONSIBILITY_LOCK_ENTRY = /^task-responsibility\.v1\.json\.lock(?:\.reclaim(?:\.d)?|\.(?:release|stale|reclaim-stale)-\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/;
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

function isSkippedEntry(file: string, keepLocks = false): boolean {
  const name = path.basename(file);
  return (!keepLocks && name.endsWith('.lock')) || SKIPPED_ENTRY_PATTERNS.some((pattern) => pattern.test(name));
}

interface CopyJournalEntry {
  copy: string;
  stage: string;
  mode?: 'creating' | 'copy' | 'directory';
  identity?: string;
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
    private readonly assertWritable?: () => void,
  ) {}

  static async open(userDataDir: string, ownerId: string, assertWritable?: () => void): Promise<CopyJournal> {
    assertWritable?.();
    const stagingDir = copyStagingDir(userDataDir, ownerId);
    await fs.promises.mkdir(stagingDir, { recursive: true });
    assertWritable?.();
    const handle = await fs.promises.open(copyJournalPath(userDataDir, ownerId), 'a+');
    try {
      await sealUnfinishedRecord(handle);
    } catch (error) {
      await handle.close();
      throw error;
    }
    return new CopyJournal(handle, stagingDir, assertWritable);
  }

  nextStage(): string {
    return path.join(this.stagingDir, randomUUID());
  }

  checkWritable(): void {
    this.assertWritable?.();
  }

  async record(entry: CopyJournalEntry): Promise<void> {
    this.assertWritable?.();
    await this.handle.appendFile(`${JSON.stringify(entry)}\n`);
    await this.handle.datasync();
  }

  close(): Promise<void> {
    return this.handle.close();
  }
}

async function flushFile(file: string, journal: CopyJournal, transform?: (raw: string) => string): Promise<void> {
  const { mode } = await fs.promises.stat(file, { bigint: true });
  const modeBits = Number(mode);
  journal.checkWritable();
  if ((modeBits & 0o200) === 0) await fs.promises.chmod(file, modeBits | 0o200);
  if (transform) {
    const raw = await fs.promises.readFile(file, 'utf8');
    const updated = transform(raw);
    if (updated !== raw) {
      journal.checkWritable();
      await fs.promises.writeFile(file, updated);
    }
  }
  journal.checkWritable();
  const handle = await fs.promises.open(file, 'r+');
  try {
    await handle.datasync();
  } finally {
    await handle.close();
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

async function copyExclusively(
  stage: string, target: string, journal: CopyJournal, onCopy?: (identity: string) => void,
): Promise<boolean> {
  journal.checkWritable();
  await journal.record({ copy: target, stage, mode: 'creating' });
  const mode = process.platform === 'win32' ? undefined : Number((await fs.promises.stat(stage, { bigint: true })).mode & 0o777n);
  journal.checkWritable();
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(target, 'wx', mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') return false;
    throw error;
  }
  let unrecorded: fs.BigIntStats | null = null;
  try {
    unrecorded = await handle.stat({ bigint: true });
    const identity = directoryIdentity(unrecorded);
    await journal.record({ copy: target, stage, mode: 'copy' });
    unrecorded = null;
    journal.checkWritable();
    await handle.writeFile(await fs.promises.readFile(stage));
    await handle.datasync();
    onCopy?.(identity);
    return true;
  } finally {
    await handle.close();
    if (unrecorded) {
      try {
        journal.checkWritable();
        await removeIfStill(target, unrecorded);
      } catch {
      }
    }
  }
}

async function copyFileIfAbsent(
  source: string, target: string, journal: CopyJournal, transform?: (raw: string) => string,
  onCopy?: (identity: string) => void, ensureParent?: () => Promise<boolean>,
): Promise<string | null> {
  journal.checkWritable();
  if (!(await pathExists(source)) || (await pathExists(target))) return null;
  const stage = journal.nextStage();
  journal.checkWritable();
  try {
    await fs.promises.copyFile(source, stage, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw error;
  }
  await flushFile(stage, journal, transform);
  journal.checkWritable();
  if (ensureParent) {
    if (!(await ensureParent())) return null;
  } else {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
  }
  await journal.record({ copy: target, stage });
  journal.checkWritable();
  try {
    await fs.promises.link(stage, target);
    onCopy?.(directoryIdentity(await fs.promises.lstat(stage, { bigint: true })));
    return stage;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code ?? '';
    if (code === 'EEXIST') return null;
    if (!HARD_LINK_UNSUPPORTED.includes(code)) throw error;
    return await copyExclusively(stage, target, journal, onCopy) ? stage : null;
  }
}

function directoryIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

async function ensureCopyDirectory(target: string, journal: CopyJournal, reuseExisting = true): Promise<boolean> {
  journal.checkWritable();
  try {
    await fs.promises.mkdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return reuseExisting && (await fs.promises.lstat(target, { bigint: true })).isDirectory();
  }
  const stat = await fs.promises.lstat(target, { bigint: true });
  try {
    await journal.record({ copy: target, stage: journal.nextStage(), mode: 'directory', identity: directoryIdentity(stat) });
  } catch (error) {
    await removeCopiedDirectory(target, directoryIdentity(stat), () => journal.checkWritable());
    throw error;
  }
  return true;
}

async function ensureCopyDirectoryUnder(root: string, target: string, journal: CopyJournal): Promise<boolean> {
  if (target === root) return true;
  return await ensureCopyDirectoryUnder(root, path.dirname(target), journal) && ensureCopyDirectory(target, journal);
}

async function removeCopiedDirectory(target: string, identity: string, assertWritable?: () => void): Promise<void> {
  try {
    const stat = await fs.promises.lstat(target, { bigint: true });
    if (stat.isDirectory() && directoryIdentity(stat) === identity) {
      assertWritable?.();
      await fs.promises.rmdir(target);
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

type MetadataRewrite = (raw: string) => string;

type WorkspaceCopy = {
  sourceRoot: string;
  guestOwnerRoot: string;
  freshTarget: boolean;
  deferredMetadata: Array<{ source: string; target: string }>;
  excluded: string[];
  linkedCheckouts: string[];
  uncopiedFiles: string[];
  projectAutomationFiles: Array<{ source: string; target: string; staged: string; identity: string }>;
};

function isProjectAutomationFile(file: string): boolean {
  const [directory, folder, name] = PROJECT_AUTOMATION_REL_SEGMENTS;
  const parent = path.dirname(file);
  return path.basename(file).toLowerCase() === name && path.basename(parent).toLowerCase() === folder &&
    [directory, '.xdmaker'].includes(path.basename(path.dirname(parent)).toLowerCase());
}

async function readGitText(file: string): Promise<string | null> {
  const stat = await fs.promises.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.size > 64n * 1024n) return null;
  return fs.promises.readFile(file, 'utf8');
}

type GitBinding = { kind: 'absent' | 'directory' | 'external' } | { kind: 'pointer'; text: string };

async function hasExternalGitAlternates(metadata: string): Promise<boolean> {
  const objects = path.join(metadata, 'objects');
  const info = path.join(objects, 'info');
  const alternates = path.join(info, 'alternates');
  if (await pathExists(objects) && !(await fs.promises.lstat(objects, { bigint: true })).isDirectory()) return true;
  if (!await pathExists(alternates)) return false;
  if (!(await fs.promises.lstat(info, { bigint: true })).isDirectory()) return true;
  const raw = await readGitText(alternates);
  if (raw === null) return true;
  for (const entry of raw.split(/\r?\n/)) {
    if (!entry || entry.startsWith('#')) continue;
    if (!plainRelativeGitPath(entry)) return true;
    const alternate = path.resolve(objects, entry);
    const relative = path.relative(objects, alternate);
    const segments = relative.split(path.sep);
    if (!relative || path.isAbsolute(relative) || segments[0] === '..' ||
        segments.some((segment) => isManagedWorktreeDirectoryName(segment) || isSkippedEntry(segment, true))) return true;
    let directory = objects;
    try {
      for (const segment of segments) {
        directory = path.join(directory, segment);
        if (!(await fs.promises.lstat(directory, { bigint: true })).isDirectory()) return true;
      }
      if (await pathExists(path.join(alternate, 'info', 'alternates'))) return true;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return true;
      throw error;
    }
  }
  return false;
}

async function inspectGitBinding(directory: string, guestOwnerRoot: string): Promise<GitBinding> {
  const file = path.join(directory, '.git');
  try {
    if (!(await fs.promises.lstat(directory, { bigint: true })).isDirectory()) return { kind: 'absent' };
    if ((await fs.promises.lstat(file, { bigint: true })).isDirectory()) {
      if (await pathExists(path.join(file, 'commondir')) || await hasExternalGitAlternates(file)) return { kind: 'external' };
      const config = path.join(file, 'config');
      if (!await pathExists(config)) return { kind: 'directory' };
      const text = await readGitText(config);
      return { kind: text !== null && isPortableDirectoryGitConfig(text, file, guestOwnerRoot) ? 'directory' : 'external' };
    }
    const text = await readGitText(file);
    return text === null ? { kind: 'external' } : { kind: 'pointer', text };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return { kind: 'absent' };
    throw error;
  }
}

function plainRelativeGitPath(value: string): boolean {
  return value.length > 0 && !path.isAbsolute(value) && !/[:\\\r\n\0"]/.test(value);
}

function isPortableDirectoryGitConfig(raw: string, metadata: string, guestOwnerRoot: string): boolean {
  let section = '';
  for (const rawLine of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let line = rawLine.trimStart();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      const header = /^\[([\w.-]+)(?:[ \t]+"(?:[^"\\]|\\.)*")?\s*\]/.exec(line);
      if (!header) return false;
      section = header[1].toLowerCase();
      if (/^(?:include|includeif)(?:\.|$)/.test(section)) return false;
      line = line.slice(header[0].length).trimStart();
    }
    if ((section === 'core' || section === 'extensions') && line.endsWith('\\')) return false;
    if (section === 'extensions' && /^worktreeconfig(?=\s|=|$)/i.test(line)) return false;
    if (section !== 'core') continue;
    if (/^hookspath(?=\s|=|$)/i.test(line)) {
      const value = /^hookspath\s*=\s*(?:"((?:[^"\\]|\\["\\ntb])*)"|([^"#;]*?))\s*(?:[#;].*)?$/i.exec(line);
      if (!value) return false;
      const hooksPath = value[1]?.replace(/\\(["\\ntb])/g, (_, ch: string) =>
        ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'b' ? '\b' : ch) ?? value[2]?.trim();
      if (hooksPath && path.isAbsolute(hooksPath) && guestAdoptionPathMatcher([guestOwnerRoot])(hooksPath)) return false;
      continue;
    }
    if (!/^worktree(?=\s|=|$)/i.test(line)) continue;
    const value = /^worktree\s*=\s*(?:"([^"\\]*)"|([^#;]*?))\s*(?:[#;].*)?$/i.exec(line);
    const worktree = value?.[1] ?? value?.[2]?.trim();
    if (!worktree || !plainRelativeGitPath(worktree) ||
        worktree.split('/').some((segment) => segment !== '' && segment !== '.' && segment !== '..') ||
        path.resolve(metadata, worktree) !== path.dirname(metadata)) return false;
  }
  return true;
}

async function isSelfContainedSubmodule(source: string, pointer: string, workspace: WorkspaceCopy): Promise<boolean> {
  if (!workspace.freshTarget) return false;
  const gitdir = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(pointer)?.[1];
  if (!gitdir || !plainRelativeGitPath(gitdir)) return false;
  const metadata = path.resolve(source, gitdir);
  const relative = path.relative(workspace.sourceRoot, metadata);
  const segments = relative.split(path.sep);
  const gitIndex = segments.indexOf('.git');
  if (segments[0] === '..' || path.isAbsolute(relative) || gitIndex < 0 ||
      segments[gitIndex + 1] !== 'modules' || segments.length <= gitIndex + 2 ||
      segments.some((segment) => isManagedWorktreeDirectoryName(segment) || isSkippedEntry(segment, true))) return false;
  try {
    let directory = workspace.sourceRoot;
    for (const segment of segments) {
      directory = path.join(directory, segment);
      if (!(await fs.promises.lstat(directory, { bigint: true })).isDirectory()) return false;
    }
    for (const name of ['commondir', 'gitdir', 'config.worktree', 'worktrees']) {
      if (await pathExists(path.join(metadata, name))) return false;
    }
    if (await hasExternalGitAlternates(metadata)) return false;
    for (const name of ['objects', 'refs']) {
      if (!(await fs.promises.lstat(path.join(metadata, name), { bigint: true })).isDirectory()) return false;
    }
    if (!(await fs.promises.lstat(path.join(metadata, 'HEAD'), { bigint: true })).isFile()) return false;
    const index = path.join(metadata, 'index');
    if (await pathExists(index) && !(await fs.promises.lstat(index, { bigint: true })).isFile()) return false;
    const config = await readGitText(path.join(metadata, 'config'));
    if (!config || /^\s*\[(?:include|includeIf|extensions)\b/im.test(config) || /^[ \t]*(?:hooksPath|worktreeConfig)\s*=/im.test(config)) return false;
    const backLinks = [...config.matchAll(/^[ \t]*worktree[ \t]*=[ \t]*([^\r\n]*)$/gim)];
    const worktree = backLinks[0]?.[1]?.trim();
    return backLinks.length === 1 && worktree !== undefined && plainRelativeGitPath(worktree) &&
      path.resolve(metadata, worktree) === path.resolve(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw error;
  }
}

async function copyDirectoryIfPresent(
  source: string,
  target: string,
  journal: CopyJournal,
  workspace?: WorkspaceCopy,
  metadata?: { name: string; rewrite: MetadataRewrite },
  deferWorkbench = true,
  inGitMetadata = false,
  journalDirectoryRoot?: string,
): Promise<void> {
  let pointer: string | undefined;
  const entries = inGitMetadata ? directoryEntries(source) : undefined;
  if (workspace) {
    if (!inGitMetadata) {
      const binding = await inspectGitBinding(source, workspace.guestOwnerRoot);
      const existing = await inspectGitBinding(target, workspace.guestOwnerRoot);
      if (binding.kind === 'external' || existing.kind === 'external' || existing.kind === 'pointer' ||
          (binding.kind === 'pointer' && !await isSelfContainedSubmodule(source, binding.text, workspace))) {
        workspace.excluded.push(source);
        workspace.linkedCheckouts.push(source);
        return;
      }
      if (binding.kind === 'pointer') pointer = binding.text;
    } else if (entries?.some((entry) => entry.name === 'objects') &&
        await hasExternalGitAlternates(source)) {
      if (path.basename(source) === '.git') throw new Error('Git object dependency changed before guest adoption');
      workspace.excluded.push(source);
      return;
    }
    if (!(await ensureCopyDirectory(target, journal))) {
      workspace.excluded.push(source);
      return;
    }
  }
  const atGitRoot = inGitMetadata && path.basename(source) === '.git';
  const atBuddyRoot = source === workspace?.sourceRoot;
  for (const entry of entries ?? directoryEntries(source)) {
    const from = path.join(source, entry.name);
    if (workspace && atGitRoot && (entry.name === 'worktrees' || entry.name === 'commondir')) {
      workspace.excluded.push(from);
      continue;
    }
    if (workspace && (entry.isDirectory() || entry.isSymbolicLink()) && isManagedWorktreeDirectoryName(entry.name)) {
      workspace.excluded.push(from);
      workspace.linkedCheckouts.push(from);
      continue;
    }
    if ((workspace && entry.name === '.git' && !entry.isDirectory() && pointer === undefined) ||
        (inGitMetadata && !entry.isDirectory() && entry.name.endsWith('.lock')) ||
        (atBuddyRoot && BOT_TASK_RESPONSIBILITY_LOCK_ENTRY.test(entry.name)) ||
        isSkippedEntry(entry.name, workspace !== undefined)) {
      workspace?.excluded.push(from);
      continue;
    }
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryIfPresent(from, to, journal, workspace, undefined, false,
        inGitMetadata || (workspace !== undefined && entry.name === '.git'), journalDirectoryRoot);
    } else if (entry.isFile()) {
      if (workspace && deferWorkbench && entry.name === 'workbench.json') {
        workspace.deferredMetadata.push({ source: from, target: to });
      } else if (entry.name === '.git' && pointer !== undefined) {
        await copyFileIfAbsent(from, to, journal, (raw) => {
          if (raw !== pointer) throw new Error('Git directory pointer changed before guest adoption');
          return raw;
        });
      } else if (atGitRoot && entry.name === 'config') {
        await copyFileIfAbsent(from, to, journal, (raw) => {
          if (!workspace || !isPortableDirectoryGitConfig(raw, source, workspace.guestOwnerRoot)) {
            throw new Error('Git directory binding changed before guest adoption');
          }
          return raw;
        });
      } else if (inGitMetadata && entry.name === 'alternates' && path.basename(source) === 'info' &&
          path.basename(path.dirname(source)) === 'objects') {
        const original = await readGitText(from);
        if (original === null || await hasExternalGitAlternates(path.resolve(source, '../..'))) {
          throw new Error('Git object dependency changed before guest adoption');
        }
        await copyFileIfAbsent(from, to, journal, (raw) => {
          if (raw !== original) throw new Error('Git object dependency changed before guest adoption');
          return raw;
        });
      } else {
        const configCandidate = workspace && !inGitMetadata && isProjectAutomationFile(from);
        let identity: string | undefined;
        const staged = await copyFileIfAbsent(from, to, journal,
          entry.name === metadata?.name ? metadata.rewrite : undefined,
          configCandidate ? (value) => { identity = value; } : undefined,
          journalDirectoryRoot ? () => ensureCopyDirectoryUnder(journalDirectoryRoot, target, journal) : undefined);
        if (!staged) workspace?.uncopiedFiles.push(from);
        else if (workspace && identity !== undefined) {
          workspace.projectAutomationFiles.push({ source: from, target: to, staged, identity });
        }
      }
    } else {
      workspace?.excluded.push(from);
    }
  }
}

function parseMetadata(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function rewriteMetadata(raw: string, map: MetadataRewrite, dropIdentities = false): string {
  const value = parseMetadata(raw);
  function rewrite(entry: unknown): unknown {
    if (typeof entry === 'string') return map(entry);
    if (Array.isArray(entry)) return entry.map(rewrite);
    if (!entry || typeof entry !== 'object') return entry;
    const entries = Object.entries(entry);
    return Object.fromEntries(entries.sort(([a], [b]) => Number(map(b) !== b) - Number(map(a) !== a))
      .map(([key, child]) => [map(key), rewrite(child)]));
  }
  if (!value || typeof value !== 'object') return raw;
  if (dropIdentities) {
    const settings = value as Record<string, unknown>;
    for (const field of ['roots', 'directoryIdentities']) {
      const identities = settings[field];
      if (!identities || typeof identities !== 'object') continue;
      settings[field] = Object.fromEntries(Object.entries(identities).filter(([key, identity]) =>
        map(key) === key && JSON.stringify(rewrite(identity)) === JSON.stringify(identity)));
    }
  }
  return JSON.stringify(rewrite(value));
}

function rewriteWorkbench(raw: string, map: MetadataRewrite): string {
  const value = parseMetadata(raw) as { directories?: unknown[] } | null;
  if (!Array.isArray(value?.directories)) return raw;
  const directories = value.directories.map((entry) => {
    if (!entry || typeof entry !== 'object' || !('path' in entry) ||
        typeof entry.path !== 'string' || ('deviceId' in entry && entry.deviceId)) return entry;
    return { ...entry, path: map(entry.path) };
  });
  return JSON.stringify({ ...value, directories });
}

async function copyMakerMemory(
  source: string,
  target: string,
  journal: CopyJournal,
  map: MetadataRewrite,
  excluded: (value: string) => boolean,
): Promise<void> {
  for (const entry of directoryEntries(source)) {
    if (isSkippedEntry(entry.name)) continue;
    const from = path.join(source, entry.name);
    if (entry.isDirectory()) {
      const key = await readStoredScope(from, { includeMerged: true });
      if (!key && await pathExists(path.join(from, 'meta.json'))) continue;
      if (key && excluded(key)) continue;
      const updated = key && path.isAbsolute(key) ? map(key) : key;
      if (!key || !updated || updated === key) {
        await copyDirectoryIfPresent(from, path.join(target, entry.name), journal);
        continue;
      }
      const legacy = memoryScopeDirNames(key)[1] === entry.name;
      const activeSource = localScopeDirectory(source, key) === from;
      if (!activeSource) {
        if (!legacy || !teammateFolderOfProjectPath(key) || !(await readStoredScope(from))) continue;
        if (await pathExists(path.join(path.dirname(key), TEAMMATE_MEMORY_MOVE_RECEIPT_FILE))) continue;
      }
      const [active, legacyName] = activeMemoryScopeDirNames(target, updated);
      const destination = path.join(target, legacy ? (legacyName ?? active) : active);
      if (await pathExists(destination)) continue;
      if (!(await ensureCopyDirectory(target, journal))) continue;
      if (!(await ensureCopyDirectory(destination, journal, false))) continue;
      await copyDirectoryIfPresent(from, destination, journal, undefined, {
        name: 'meta.json',
        rewrite: (raw) => {
          const meta = parseMetadata(raw);
          if (!meta || typeof meta !== 'object' || !('absPath' in meta) || meta.absPath !== key) {
            throw new Error('Guest memory scope changed before copying metadata');
          }
          return JSON.stringify({ ...meta, absPath: updated });
        },
      }, false, false, destination);
    } else if (entry.isFile()) {
      await copyFileIfAbsent(from, path.join(target, entry.name), journal);
    }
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
  assertWritable?: () => void,
): Promise<GuestAdoptionWorkspace[]> {
  assertWritable?.();
  const from = (...parts: string[]) => ownerScopedPath(userDataDir, fromOwnerId, ...parts);
  const to = (...parts: string[]) => ownerScopedPath(userDataDir, toOwnerId, ...parts);
  await discardGuestOwnerFileCopies(userDataDir, toOwnerId, assertWritable);
  const journal = await CopyJournal.open(userDataDir, toOwnerId, assertWritable);
  try {
    const workspaces: GuestAdoptionWorkspace[] = [];
    const deferredMetadata: WorkspaceCopy['deferredMetadata'] = [];
    if (selection.partners) {
      for (const directory of GUEST_ADOPTION_PARTNER_DIRS) {
        const entries = directoryEntries(from(directory)).filter((entry) => !isSkippedEntry(entry.name));
        if (!entries.length || !(await ensureCopyDirectory(to(directory), journal))) continue;
        for (const entry of entries) {
          const source = from(directory, entry.name);
          const target = to(directory, entry.name);
          if (entry.isDirectory()) {
            const excluded: string[] = [];
            const linkedCheckouts: string[] = [];
            const uncopiedFiles: string[] = [];
            const projectAutomationFiles: WorkspaceCopy['projectAutomationFiles'] = [];
            await copyDirectoryIfPresent(source, target, journal, {
              sourceRoot: source, guestOwnerRoot: from(), freshTarget: !(await pathExists(target)), deferredMetadata, excluded, linkedCheckouts,
              uncopiedFiles, projectAutomationFiles,
            });
            workspaces.push({ source, target, excluded, linkedCheckouts,
              ...(uncopiedFiles.length ? { uncopiedFiles } : {}),
              ...(projectAutomationFiles.length ? { projectAutomationFiles } : {}),
            });
          } else if (entry.isFile()) await copyFileIfAbsent(source, target, journal);
        }
      }
    }
    const map = guestAdoptionPathMapper(workspaces);
    for (const { source, target } of deferredMetadata) {
      await copyFileIfAbsent(source, target, journal, (raw) => rewriteWorkbench(raw, map));
    }
    for (const file of GUEST_ADOPTION_SETTINGS_FILES) await copyFileIfAbsent(from(file), to(file), journal);
    if (selection.projects) {
      for (const file of GUEST_ADOPTION_PROJECT_FILES) {
        await copyFileIfAbsent(from(file), to(file), journal,
          workspaces.length ? (raw) => rewriteMetadata(raw, map, file === 'project-directories.json') : undefined);
      }
    }
    if (selection.memory) {
      for (const file of GUEST_ADOPTION_MEMORY_FILES) await copyFileIfAbsent(from(file), to(file), journal);
      for (const directory of GUEST_ADOPTION_MEMORY_DIRS) {
        if (directory === 'maker-memory' && workspaces.length) {
          await copyMakerMemory(from(directory), to(directory), journal, map,
            guestAdoptionPathMatcher(workspaces.flatMap(({ linkedCheckouts }) => linkedCheckouts ?? [])));
        } else {
          await copyDirectoryIfPresent(from(directory), to(directory), journal);
        }
      }
    }
    return workspaces;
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
    if (entry.mode === 'directory' && typeof entry.identity === 'string') {
      entries.push({ copy, stage, mode: 'directory', identity: entry.identity });
      continue;
    }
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

async function readFileIfPresent(file: string): Promise<Buffer | null> {
  try {
    return await fs.promises.readFile(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'EISDIR') return null;
    throw error;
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
  const [copied, staged] = await Promise.all([readFileIfPresent(copy), readFileIfPresent(stage)]);
  return copied !== null && staged !== null && staged.subarray(0, copied.length).equals(copied);
}

async function readJournal(file: string): Promise<string> {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return '';
    throw error;
  }
}

export async function discardGuestOwnerFileCopies(
  userDataDir: string,
  ownerId: string,
  assertWritable?: () => void,
): Promise<void> {
  const journal = copyJournalPath(userDataDir, ownerId);
  const stagingDir = path.resolve(copyStagingDir(userDataDir, ownerId));
  const ownerRoot = path.resolve(ownerScopedPath(userDataDir, ownerId));
  const entries = journalEntries(await readJournal(journal), ownerRoot, stagingDir);
  if (entries.length === 0 && !(await pathExists(stagingDir)) && !(await pathExists(journal))) return;
  assertWritable?.();
  for (const entry of entries) {
    assertWritable?.();
    if (entry.mode !== 'directory' && await isOwnCopy(entry)) {
      assertWritable?.();
      await removeIfPresent(entry.copy);
    }
  }
  for (const entry of entries.reverse()) {
    if (entry.mode === 'directory' && entry.identity) {
      await removeCopiedDirectory(entry.copy, entry.identity, assertWritable);
    }
  }
  assertWritable?.();
  await fs.promises.rm(stagingDir, { recursive: true, force: true });
  assertWritable?.();
  await removeIfPresent(journal);
}

export async function forgetGuestOwnerFileCopies(
  userDataDir: string,
  ownerId: string,
  assertWritable?: () => void,
): Promise<void> {
  const stagingDir = copyStagingDir(userDataDir, ownerId);
  const journal = copyJournalPath(userDataDir, ownerId);
  if (!(await pathExists(stagingDir)) && !(await pathExists(journal))) return;
  assertWritable?.();
  await fs.promises.rm(stagingDir, { recursive: true, force: true });
  assertWritable?.();
  await removeIfPresent(journal);
}
