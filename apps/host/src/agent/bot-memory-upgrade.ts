import { constants, copyFileSync, lstatSync, mkdirSync, promises as fs, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { buildBotMemoryScopeKey, parseFilename } from '@cindy/maker-core';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
import { botProfileMemoryDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { teammateWorkspaceDir, unlinkedTeammateProjectMemoryDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { assertBotSkillDirectory, BotSkillStoreError } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';
import { atomicWriteFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';

const receiptName = '.cindy-host-memory-path-v1.json';
// V2 recorded a whole directory. Keep that promise until its filenames can
// be captured under write admission, including if the directory is out of range.
type ProcessedSources = Map<string, Set<string> | null>;
function absent(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
}

function processedSources(receipt: string): ProcessedSources {
  // The atomic replacement can leave a backup on Windows. Reads may use it
  // directly and must never repair it on disk.
  for (const file of [receipt, `${receipt}.bak`]) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw new Error('Invalid companion memory migration receipt');
    const value = JSON.parse(readFileSync(file, 'utf8'));
    // V1 cannot identify the source. Reconcile with exclusive copies.
    if (value?.schemaVersion === 1) return new Map();
    const sources: unknown = value?.sources;
    if (value?.schemaVersion === 2 && Array.isArray(sources) &&
      sources.every(source => typeof source === 'string' && path.isAbsolute(source))) {
      return new Map(sources.map(source => [source, null]));
    }
    if (value?.schemaVersion === 3 && sources && typeof sources === 'object' && !Array.isArray(sources)) {
      const processed: ProcessedSources = new Map();
      for (const [source, filenames] of Object.entries(sources)) {
        if (!path.isAbsolute(source) || (filenames !== null && (!Array.isArray(filenames) ||
          filenames.some(name => typeof name !== 'string' || !parseFilename(name))))) {
          throw new Error('Invalid companion memory migration receipt');
        }
        processed.set(source, filenames === null ? null : new Set(filenames));
      }
      return processed;
    }
    throw new Error('Invalid companion memory migration receipt');
  }
  return new Map();
}

function unprocessedFilenames(filenames: readonly string[], processed: Set<string> | null | undefined): string[] {
  // Remember an imported filename even after the Home copy has been deleted.
  return processed === null ? [] : filenames.filter(filename => !processed?.has(filename));
}

function verifySource(cwd: string, candidate: string, scope: string): string | undefined {
  const meta = path.join(candidate, 'meta.json');
  try {
    assertBotSkillDirectory(cwd, candidate);
    if (!lstatSync(meta, { throwIfNoEntry: false })?.isFile()) return;
    const stored = JSON.parse(readFileSync(meta, 'utf8'));
    if (stored?.absPath === scope) return realpathSync.native(candidate);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof BotSkillStoreError)) absent(error as NodeJS.ErrnoException);
  }
}

async function misplacedSources(launchDirs: readonly string[], ownerRoot: string, botId: string) {
  if (teammateFolderName(botId) !== botId) return;
  const target = botProfileMemoryDir(ownerRoot, botId);
  const targetPhysicalPath = await fs.realpath(target).catch(absent) ?? target;
  assertBotSkillDirectory(ownerRoot, target);
  const receipt = path.join(target, receiptName);
  // The old bot path includes the full sanitized owner root, including its owner hash.
  const relative = botProfileMemoryDir(botId, ownerRoot);
  const scope = buildBotMemoryScopeKey(botId);
  const candidates = new Map<string, { cwd: string; candidate: string; directory: string }>();
  for (const cwd of new Set(launchDirs.map(dir => path.resolve(dir)))) {
    const candidate = path.resolve(cwd, relative);
    const directory = verifySource(cwd, candidate, scope);
    if (!directory || directory === targetPhysicalPath || candidates.has(directory)) continue;
    candidates.set(directory, { cwd, candidate, directory });
  }
  const sources = await Promise.all([...candidates.values()].map(async source => {
    const entries = await fs.readdir(source.directory, { withFileTypes: true }).catch(absent);
    const filenames = entries?.filter(entry => entry.isFile() && parseFilename(entry.name)).map(entry => entry.name);
    return { ...source, filenames };
  }));
  return { target, receipt, scope, sources };
}

/** Check the current cwd and the known install root used by the source launchers. */
export async function misplacedBotMemory(launchDirs: readonly string[], ownerRoot: string, botId: string) {
  const plan = await misplacedSources(launchDirs, ownerRoot, botId);
  if (!plan?.sources.length) return [];
  const processed = processedSources(plan.receipt);
  return plan.sources.flatMap(({ directory, filenames }) => {
    const pending = unprocessedFilenames(filenames ?? [], processed.get(directory));
    return pending.length ? [{ directory, filenames: pending }] : [];
  });
}

export async function recoverMisplacedBotMemory(launchDirs: readonly string[], ownerRoot: string, botId: string,
  projectMode: boolean, assertWritable: () => void, workspace?: string) {
  const plan = await misplacedSources(launchDirs, ownerRoot, botId);
  if (!plan?.sources.length) return;
  const { target, receipt, scope, sources } = plan;
  assertBotSkillDirectory(ownerRoot, target);
  const destination = projectMode ? unlinkedTeammateProjectMemoryDir(workspace ?? teammateWorkspaceDir(ownerRoot, botId)) : target;
  assertBotSkillDirectory(workspace ?? ownerRoot, destination);
  const processed = processedSources(receipt);
  for (const { cwd, candidate, directory, filenames } of sources) {
    const previous = processed.get(directory);
    const pending = unprocessedFilenames(filenames ?? [], previous);
    if (!filenames || (previous !== null && !pending.length) || verifySource(cwd, candidate, scope) !== directory) continue;
    assertWritable();
    const names = new Set(previous === null ? filenames : previous);
    for (const filename of pending) {
      const source = path.join(directory, filename);
      if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue;
      assertWritable();
      mkdirSync(destination, { recursive: true });
      const file = path.join(destination, filename);
      try { copyFileSync(source, file, constants.COPYFILE_EXCL); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw error;
      }
      names.add(filename);
    }
    if (previous !== null && names.size === (previous?.size ?? 0)) continue;
    assertWritable();
    processed.set(directory, names);
    const storedSources = Object.fromEntries([...processed].map(([source, files]) => [source, files === null ? null : [...files]]));
    mkdirSync(target, { recursive: true });
    atomicWriteFileSync(receipt, `${JSON.stringify({ schemaVersion: 3, sources: storedSources })}\n`, { durable: true });
  }
}
