import { constants, copyFileSync, lstatSync, mkdirSync, promises as fs, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { buildBotMemoryScopeKey, parseFilename } from '@cindy/maker-core';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
import { botProfileMemoryDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { assertBotSkillDirectory, BotSkillStoreError } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';
import { atomicWriteFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';

const receiptName = '.cindy-host-memory-path-v1.json';
function absent(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
}

function processedSources(receipt: string): Set<string> {
  // The atomic replacement can leave a backup on Windows. Reads may use it
  // directly and must never repair it on disk.
  for (const file of [receipt, `${receipt}.bak`]) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw new Error('Invalid companion memory migration receipt');
    const value = JSON.parse(readFileSync(file, 'utf8'));
    // V1 proves an import happened but says nothing about which directory.
    // Only a keyed receipt can retire a source from discovery.
    if (value?.schemaVersion === 1) return new Set();
    if (value?.schemaVersion !== 2 || !Array.isArray(value.sources) ||
      value.sources.some((source: unknown) => typeof source !== 'string' || !path.isAbsolute(source))) {
      throw new Error('Invalid companion memory migration receipt');
    }
    return new Set(value.sources);
  }
  return new Set();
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
  const processed = processedSources(receipt);
  // The old bot path includes the full sanitized owner root, including its owner hash.
  const relative = botProfileMemoryDir(botId, ownerRoot);
  const scope = buildBotMemoryScopeKey(botId);
  const candidates = new Map<string, { cwd: string; candidate: string; directory: string }>();
  for (const cwd of new Set(launchDirs.map(dir => path.resolve(dir)))) {
    const candidate = path.resolve(cwd, relative);
    const directory = verifySource(cwd, candidate, scope);
    if (!directory || directory === targetPhysicalPath || processed.has(directory) || candidates.has(directory)) continue;
    candidates.set(directory, { cwd, candidate, directory });
  }
  return { target, receipt, scope, sources: [...candidates.values()] };
}

/** Check the current cwd and the known install root used by the source launchers. */
export async function misplacedBotMemory(launchDirs: readonly string[], ownerRoot: string, botId: string) {
  return (await misplacedSources(launchDirs, ownerRoot, botId))?.sources.map(source => source.directory) ?? [];
}

export async function recoverMisplacedBotMemory(launchDirs: readonly string[], ownerRoot: string, botId: string, assertWritable: () => void) {
  const plan = await misplacedSources(launchDirs, ownerRoot, botId);
  if (!plan?.sources.length) return;
  const { target, receipt, scope, sources } = plan;
  const records = await Promise.all(sources.map(async source => ({ ...source,
    files: await fs.readdir(source.directory, { withFileTypes: true }).catch(absent),
  })));
  assertBotSkillDirectory(ownerRoot, target);
  const processed = processedSources(receipt);
  for (const { cwd, candidate, directory, files } of records) {
    if (!files || processed.has(directory) || verifySource(cwd, candidate, scope) !== directory) continue;
    assertWritable();
    mkdirSync(target, { recursive: true });
    for (const record of files) {
      if (!record.isFile() || !parseFilename(record.name)) continue;
      const source = path.join(directory, record.name);
      if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue;
      try { copyFileSync(source, path.join(target, record.name), constants.COPYFILE_EXCL); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    processed.add(directory);
    atomicWriteFileSync(receipt, `${JSON.stringify({ schemaVersion: 2, sources: [...processed] })}\n`, { durable: true });
  }
}
