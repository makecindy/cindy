/**
 * Where a teammate's durable memories are. A V2 teammate (a project, botProjectMode.ts) keeps its
 * memory inside its own project, `workspace/.cindy/memory/`, versioned by the project's Git; its
 * old `memories/` folder stays as the V1 archive. Only teammate projects do this: an ordinary
 * project's memory stays outside its folder (`<owner>/maker-memory/<scope>`), never in a user's
 * repository. Shared by the memory store (maker-memory-host.ts), the V2 upgrade and cloud companions.
 */
import { constants, copyFileSync, lstatSync, mkdirSync, promises as fs, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { CORE_MEMORY_INDEX_MAX_BYTES, isSafeMemoryMarkdownFilename, MEMORY_STORAGE_MIGRATION_RECEIPT, MemoryError,
  memoryScopeDirName, readProjectCoreMemoryIndex, resolveMemoryScopeKey } from '@cindy/maker-core';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import { botProfileDir, botProfileMemoryDir } from './botProfileFolder.js';
import { TEAMMATE_PROJECT_MEMORY_SEGMENTS } from './botProjectGitignore.js';

/** Written once the V2 upgrade finished on this computer (botV2Migration.ts). */
export const TEAMMATE_V2_RECEIPT_FILE = 'v2-migration.json';
/** Written once the teammate's project memory moved into its project folder (botProjectMode.ts). */
export const TEAMMATE_MEMORY_MOVE_RECEIPT_FILE = 'project-memory-move.json';
const HOST_MEMORY_IMPORT_RECEIPT = '.cindy-host-resource-memory-v1.json';
/** The memory folder, relative to the teammate's project (defined beside its `.gitignore` entries). */
export { TEAMMATE_PROJECT_MEMORY_SEGMENTS };

/** Non-record files beside the memories: USER.md travels inside the profile, README.md is the template guide. MEMORY.md is now curated and synced. */
const DERIVED_MEMORY_FILES = new Set(['USER.md', 'README.md']);

export function teammateWorkspaceDir(ownerRoot: string, botId: string): string {
  return path.join(botProfileDir(ownerRoot, botId), 'workspace');
}

/** Where the teammate project at `workspace` keeps its memory. */
export function teammateProjectMemoryDir(workspace: string): string {
  return path.join(workspace, ...TEAMMATE_PROJECT_MEMORY_SEGMENTS);
}

/** Where a teammate project's memory was before it moved into the project: outside, like any project's. */
export async function legacyTeammateProjectMemoryDir(ownerRoot: string, workspace: string): Promise<string> {
  return path.join(ownerRoot, 'maker-memory', memoryScopeDirName(await resolveMemoryScopeKey(workspace)));
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The teammate project a memory scope is, when it is one of this owner's; null for any other scope. */
export function teammateProjectOfScope(scopeKey: string, ownerRoot: string): string | null {
  if (!teammateFolderOfProjectPath(scopeKey)) return null;
  const workspace = path.resolve(scopeKey);
  return samePath(path.dirname(path.dirname(workspace)), path.join(path.resolve(ownerRoot), 'bots')) ? workspace : null;
}

/**
 * The memory store's folder for a memory scope that is a teammate project of this owner, or null
 * for every other scope (they keep the store's default place). The folder sits in a project its
 * tasks edit with their own file tools, so a link in its place is refused: it would point the
 * host's writes somewhere else.
 */
export function teammateProjectMemoryStorageDir(scopeKey: string, ownerRoot: string): string | null {
  const workspace = teammateProjectOfScope(scopeKey, ownerRoot);
  return workspace ? unlinkedTeammateProjectMemoryDir(workspace) : null;
}

/** The project's memory folder; throws when it (or `.cindy`) is a link instead of a folder. */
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

/** The teammate finished its V2 upgrade here: its memories and skills were copied into the project. */
export async function hasTeammateUpgraded(ownerRoot: string, botId: string): Promise<boolean> {
  return exists(path.join(botProfileDir(ownerRoot, botId), TEAMMATE_V2_RECEIPT_FILE));
}

/** The teammate's project memory moved into its project folder here (once). */
export async function hasTeammateMemoryMoved(ownerRoot: string, botId: string): Promise<boolean> {
  return exists(path.join(botProfileDir(ownerRoot, botId), TEAMMATE_MEMORY_MOVE_RECEIPT_FILE));
}

/**
 * The folders a teammate's memories are read from, first one wins. A V2 teammate: its project's
 * memory folder; until the one-time move finished also the project memory's earlier place outside
 * the folder, and until its upgrade finished also its old folder (a memory not copied yet must not
 * look deleted). A V1 teammate: its old folder. The project's memory folder (or `.cindy`) being a
 * link throws, as for the memory store: the cloud upload must not read whatever it points to, and
 * a failed read keeps the uploaded memories as they are.
 */
export async function teammateMemoryDirs(ownerRoot: string, botId: string, projectMode: boolean,
  workspace = teammateWorkspaceDir(ownerRoot, botId), logicalWorkspace = teammateWorkspaceDir(ownerRoot, botId)): Promise<string[]> {
  const old = botProfileMemoryDir(ownerRoot, botId);
  if (!projectMode) return [old];
  const dirs = [unlinkedTeammateProjectMemoryDir(workspace)];
  if (!await hasTeammateMemoryMoved(ownerRoot, botId)) dirs.push(await legacyTeammateProjectMemoryDir(ownerRoot, logicalWorkspace));
  if (!await hasTeammateUpgraded(ownerRoot, botId) && !await exists(path.join(dirs[0], HOST_MEMORY_IMPORT_RECEIPT))) dirs.push(old);
  return dirs;
}

/** Reuse the Desktop fallback order when a pre-move record must become writable in the project. */
export async function migrateHostTeammateProjectMemory(ownerRoot: string, botId: string, assertWritable: () => void,
  workspace = teammateWorkspaceDir(ownerRoot, botId), logicalWorkspace = teammateWorkspaceDir(ownerRoot, botId)) {
  const [target, ...old] = await teammateMemoryDirs(ownerRoot, botId, true, workspace, logicalWorkspace);
  if (await exists(path.join(target, HOST_MEMORY_IMPORT_RECEIPT))) return;
  let found = false;
  const root = botProfileDir(ownerRoot, botId);
  for (const dir of old) {
    if ((await fs.lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    }))?.isDirectory() !== true) continue;
    const records = await fs.readdir(dir, { withFileTypes: true });
    for (const record of records) {
      if (!record.isFile() || !isSafeMemoryMarkdownFilename(record.name, { allowIndex: true })) continue;
      // A V1 MEMORY.md is a generated index. A V2 project's MEMORY.md is curated.
      if (record.name === 'MEMORY.md' && dir === botProfileMemoryDir(ownerRoot, botId)) continue;
      const source = path.join(dir, record.name);
      const destination = path.join(target, record.name);
      assertWritable();
      unlinkedTeammateProjectMemoryDir(workspace);
      const stat = lstatSync(source);
      if (!stat.isFile()) continue;
      found = true;
      mkdirSync(target, { recursive: true });
      try { copyFileSync(source, destination, constants.COPYFILE_EXCL); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      utimesSync(destination, stat.atime, stat.mtime);
    }
  }
  if (!found) return;
  assertWritable();
  for (const receipt of [path.join(target, MEMORY_STORAGE_MIGRATION_RECEIPT),
    path.join(root, TEAMMATE_MEMORY_MOVE_RECEIPT_FILE), path.join(target, HOST_MEMORY_IMPORT_RECEIPT)]) {
    try { writeFileSync(receipt, '{"schemaVersion":1}\n', { flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
}

/**
 * Every memory record in `dirs` by file name, the first folder winning. Only a missing folder is
 * "no memories": any other read error throws, so nothing merely unreadable looks deleted.
 */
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

/** One memory record as the teammate has it now (the same folders, first one wins); null when it has none. */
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

/**
 * Safely read the teammate's own project rules (`workspace/AGENTS.md`) for sessions running
 * outside the teammate's workspace (e.g. group project lanes, guest group lanes, plans, delegations).
 * Refuses symlinks and caps bytes so rules cannot escape Home or bloat prompts.
 */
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

/**
 * Safely read the teammate's compact core memory (`MEMORY.md`, falling back to a bounded
 * summary of topic `.md` memory records when `MEMORY.md` has not been curated yet).
 * Never reads `USER.md` or follows symlinks.
 */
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
