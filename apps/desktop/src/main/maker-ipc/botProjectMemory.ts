import { lstatSync, mkdirSync, promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';

import { CORE_MEMORY_INDEX_MAX_BYTES, isSafeMemoryMarkdownFilename, MEMORY_STORAGE_MIGRATION_RECEIPT, MemoryError,
  memoryScopeDirName, readProjectCoreMemoryIndex, resolveMemoryScopeKey } from '@cindy/maker-core';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import { botProfileDir, botProfileMemoryDir } from './botProfileFolder.js';
import { TEAMMATE_PROJECT_MEMORY_SEGMENTS } from './botProjectGitignore.js';
import { legacyPublicationRoot, publishLegacyMemoryShard, type PendingMemoryShards } from './legacyBotFilePublication.js';

export const TEAMMATE_V2_RECEIPT_FILE = 'v2-migration.json';
export const TEAMMATE_MEMORY_MOVE_RECEIPT_FILE = 'project-memory-move.json';
const HOST_MEMORY_IMPORT_RECEIPT = '.cindy-host-resource-memory-v1.json';
export { TEAMMATE_PROJECT_MEMORY_SEGMENTS };

const DERIVED_MEMORY_FILES = new Set(['USER.md', 'README.md']);

export function teammateWorkspaceDir(ownerRoot: string, botId: string): string {
  return path.join(botProfileDir(ownerRoot, botId), 'workspace');
}

export function teammateProjectMemoryDir(workspace: string): string {
  return path.join(workspace, ...TEAMMATE_PROJECT_MEMORY_SEGMENTS);
}

export async function legacyTeammateProjectMemoryDir(ownerRoot: string, workspace: string): Promise<string> {
  return path.join(ownerRoot, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(workspace)));
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function teammateProjectOfScope(scopeKey: string, ownerRoot: string): string | null {
  if (!teammateFolderOfProjectPath(scopeKey)) return null;
  const workspace = path.resolve(scopeKey);
  return samePath(path.dirname(path.dirname(workspace)), path.join(path.resolve(ownerRoot), 'bots')) ? workspace : null;
}

export function teammateProjectMemoryStorageDir(scopeKey: string, ownerRoot: string): string | null {
  const workspace = teammateProjectOfScope(scopeKey, ownerRoot);
  return workspace ? unlinkedTeammateProjectMemoryDir(workspace) : null;
}

export function unlinkedTeammateProjectMemoryDir(workspace: string): string {
  const memory = teammateProjectMemoryDir(workspace);
  for (const dir of [path.dirname(memory), memory]) {
    let linked = false;
    try {
      linked = lstatSync(dir).isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (linked) throw new MemoryError('not-ready', 'the buddy memory folder is a link; refusing to use it');
  }
  return memory;
}

async function exists(file: string): Promise<boolean> {
  return fs.lstat(file).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

export async function hasTeammateUpgraded(ownerRoot: string, botId: string): Promise<boolean> {
  return exists(path.join(botProfileDir(ownerRoot, botId), TEAMMATE_V2_RECEIPT_FILE));
}

export async function hasTeammateMemoryMoved(ownerRoot: string, botId: string): Promise<boolean> {
  return exists(path.join(botProfileDir(ownerRoot, botId), TEAMMATE_MEMORY_MOVE_RECEIPT_FILE));
}

export async function teammateMemoryDirs(ownerRoot: string, botId: string, projectMode: boolean,
  workspace = teammateWorkspaceDir(ownerRoot, botId), logicalWorkspace = teammateWorkspaceDir(ownerRoot, botId)): Promise<string[]> {
  const old = botProfileMemoryDir(ownerRoot, botId);
  if (!projectMode) return [old];
  const dirs = [unlinkedTeammateProjectMemoryDir(workspace)];
  if (!await hasTeammateMemoryMoved(ownerRoot, botId)) dirs.push(await legacyTeammateProjectMemoryDir(ownerRoot, logicalWorkspace));
  if (!await hasTeammateUpgraded(ownerRoot, botId) && !await exists(path.join(dirs[0], HOST_MEMORY_IMPORT_RECEIPT))) dirs.push(old);
  return dirs;
}

export async function migrateHostTeammateProjectMemory(ownerRoot: string, botId: string, assertWritable: () => void,
  workspace = teammateWorkspaceDir(ownerRoot, botId), logicalWorkspace = teammateWorkspaceDir(ownerRoot, botId)) {
  const [target, ...old] = await teammateMemoryDirs(ownerRoot, botId, true, workspace, logicalWorkspace);
  if (await exists(path.join(target, HOST_MEMORY_IMPORT_RECEIPT))) return;
  let found = false;
  const pending: PendingMemoryShards = new Map();
  const root = botProfileDir(ownerRoot, botId);
  const intentRoot = legacyPublicationRoot(ownerRoot);
  for (const dir of old) {
    if ((await fs.lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    }))?.isDirectory() !== true) continue;
    const records = await fs.readdir(dir, { withFileTypes: true });
    for (const record of records) {
      if (!record.isFile() || !isSafeMemoryMarkdownFilename(record.name, { allowIndex: true })) continue;
      if (record.name === 'MEMORY.md' && dir === botProfileMemoryDir(ownerRoot, botId)) continue;
      const source = path.join(dir, record.name);
      const destination = path.join(target, record.name);
      assertWritable();
      unlinkedTeammateProjectMemoryDir(workspace);
      const stat = lstatSync(source, { throwIfNoEntry: false });
      if (!stat?.isFile()) { if (!pending.has(record.name)) pending.set(record.name, undefined); continue; }
      mkdirSync(target, { recursive: true });
      if (publishLegacyMemoryShard(source, destination, assertWritable, intentRoot, stat, pending)) found = true;
    }
  }
  if (pending.size) return pending;
  if (!found) return;
  assertWritable();
  for (const receipt of [path.join(target, MEMORY_STORAGE_MIGRATION_RECEIPT),
    path.join(root, TEAMMATE_MEMORY_MOVE_RECEIPT_FILE), path.join(target, HOST_MEMORY_IMPORT_RECEIPT)]) {
    try { writeFileSync(receipt, '{"schemaVersion":1}\n', { flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
}

export async function readTeammateMemories(dirs: string[]): Promise<Array<{ filename: string; content: string }>> {
  const found = new Map<string, string>();
  for (const dir of dirs) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('.') || DERIVED_MEMORY_FILES.has(entry.name)) continue;
      if (found.has(entry.name)) continue;
      found.set(entry.name, await fs.readFile(path.join(dir, entry.name), 'utf8'));
    }
  }
  return [...found].map(([filename, content]) => ({ filename, content }));
}

export async function readTeammateMemory(dirs: string[], filename: string): Promise<string | null> {
  for (const dir of dirs) {
    const file = path.join(dir, filename);
    try {
      if (!(await fs.lstat(file)).isFile()) continue;
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
  }
  return null;
}

const BOT_WORKSPACE_RULES_MAX_BYTES = 16 * 1024;

export async function readBotWorkspaceRules(
  userDataDir: string,
  botId: string,
): Promise<string> {
  try {
    const workspace = teammateWorkspaceDir(userDataDir, botId);
    const rulesPath = path.join(workspace, 'AGENTS.md');
    const st = await fs.lstat(rulesPath);
    if (!st.isFile() || st.isSymbolicLink()) return '';
    const raw = (await fs.readFile(rulesPath, 'utf8')).trim();
    if (!raw) return '';
    if (Buffer.byteLength(raw, 'utf8') <= BOT_WORKSPACE_RULES_MAX_BYTES) return raw;
    let acc = '';
    for (const ch of raw) {
      if (Buffer.byteLength(acc + ch, 'utf8') > BOT_WORKSPACE_RULES_MAX_BYTES) break;
      acc += ch;
    }
    return acc.trimEnd();
  } catch {
    return '';
  }
}

export async function readBotCoreMemorySummary(
  userDataDir: string,
  botId: string,
  projectMode: boolean,
  maxBytes = CORE_MEMORY_INDEX_MAX_BYTES,
): Promise<string> {
  try {
    if (projectMode) {
      const workspace = teammateWorkspaceDir(userDataDir, botId);
      const memDir = unlinkedTeammateProjectMemoryDir(workspace);
      const curated = await readProjectCoreMemoryIndex(memDir, maxBytes);
      if (curated) return curated;
    }
    const dirs = await teammateMemoryDirs(userDataDir, botId, projectMode);
    const records = await readTeammateMemories(dirs);
    if (records.length === 0) return '';
    const memoryMd = records.find((r) => r.filename === 'MEMORY.md');
    const prioritized = memoryMd ? [memoryMd, ...records.filter((r) => r.filename !== 'MEMORY.md')] : records;
    const chunks: string[] = [];
    let used = 0;
    for (const rec of prioritized) {
      const text = rec.content.trim();
      if (!text) continue;
      const block = rec.filename === 'MEMORY.md' ? text : `### ${rec.filename}\n${text}`;
      const sep = chunks.length > 0 ? '\n\n' : '';
      const bytes = Buffer.byteLength(sep + block, 'utf8');
      if (used + bytes <= maxBytes) {
        chunks.push(block);
        used += bytes;
        continue;
      }
      const remaining = maxBytes - used - Buffer.byteLength(sep, 'utf8');
      if (remaining > 120) {
        let slice = '';
        for (const ch of block) {
          if (Buffer.byteLength(slice + ch, 'utf8') > remaining - 3) break;
          slice += ch;
        }
        if (slice.trim()) chunks.push(`${slice.trimEnd()}…`);
      }
      break;
    }
    return chunks.join('\n\n').trim();
  } catch {
    return '';
  }
}
