import { lstatSync, promises as fs } from 'node:fs';
import path from 'node:path';

import { CORE_MEMORY_INDEX_MAX_BYTES, MemoryError, type MemoryScopeDirectory, findMemoryScopeDirectory, readProjectCoreMemoryIndex, resolveMemoryScopeKey } from '@cindy/maker-core';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import { botProfileDir, botProfileMemoryDir } from './botProfileFolder.js';
import { TEAMMATE_PROJECT_MEMORY_SEGMENTS } from './botProjectGitignore.js';

export const TEAMMATE_V2_RECEIPT_FILE = 'v2-migration.json';
export const TEAMMATE_MEMORY_MOVE_RECEIPT_FILE = 'project-memory-move.json';
export { TEAMMATE_PROJECT_MEMORY_SEGMENTS };

const DERIVED_MEMORY_FILES = new Set(['USER.md', 'README.md']);

export function teammateWorkspaceDir(ownerRoot: string, botId: string): string {
  return path.join(botProfileDir(ownerRoot, botId), 'workspace');
}

export function teammateProjectMemoryDir(workspace: string): string {
  return path.join(workspace, ...TEAMMATE_PROJECT_MEMORY_SEGMENTS);
}

export type TeammateMemoryDir = string | MemoryScopeDirectory;

function memorySource(source: TeammateMemoryDir): { dir: string; isCurrent?: () => boolean } {
  return typeof source === 'string' ? { dir: source } : source;
}

export async function legacyTeammateProjectMemoryDir(ownerRoot: string, workspace: string): Promise<MemoryScopeDirectory | null> {
  return findMemoryScopeDirectory(path.join(ownerRoot, 'maker-memory'), await resolveMemoryScopeKey(workspace));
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

export async function teammateProjectMemoryDirs(ownerRoot: string, botId: string): Promise<TeammateMemoryDir[]> {
  const workspace = teammateWorkspaceDir(ownerRoot, botId);
  const dirs: TeammateMemoryDir[] = [unlinkedTeammateProjectMemoryDir(workspace)];
  if (!await hasTeammateMemoryMoved(ownerRoot, botId)) {
    try {
      const legacy = await legacyTeammateProjectMemoryDir(ownerRoot, workspace);
      if (legacy) dirs.push(legacy);
    } catch (error) {
      if (!(error instanceof MemoryError && error.code === 'invalid-scope')) throw error;
    }
  }
  return dirs;
}

export async function teammateMemoryDirs(ownerRoot: string, botId: string, projectMode: boolean): Promise<TeammateMemoryDir[]> {
  const old = botProfileMemoryDir(ownerRoot, botId);
  if (!projectMode) return [old];
  const dirs = await teammateProjectMemoryDirs(ownerRoot, botId);
  if (!await hasTeammateUpgraded(ownerRoot, botId)) dirs.push(old);
  return dirs;
}

export async function readTeammateMemories(dirs: TeammateMemoryDir[]): Promise<Array<{ filename: string; content: string }>> {
  const found = new Map<string, string>();
  for (const source of dirs) {
    const { dir, isCurrent } = memorySource(source);
    if (isCurrent?.() === false) continue;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('.') || DERIVED_MEMORY_FILES.has(entry.name)) continue;
      if (found.has(entry.name)) continue;
      const content = await fs.readFile(path.join(dir, entry.name), 'utf8');
      if (isCurrent?.() === false) break;
      found.set(entry.name, content);
    }
  }
  return [...found].map(([filename, content]) => ({ filename, content }));
}

export async function readTeammateMemory(dirs: TeammateMemoryDir[], filename: string): Promise<string | null> {
  for (const source of dirs) {
    const { dir, isCurrent } = memorySource(source);
    if (isCurrent?.() === false) continue;
    const file = path.join(dir, filename);
    try {
      if (!(await fs.lstat(file)).isFile()) continue;
      const content = await fs.readFile(file, 'utf8');
      if (isCurrent?.() !== false) return content;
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
