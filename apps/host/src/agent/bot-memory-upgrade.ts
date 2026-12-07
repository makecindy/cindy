import { constants, copyFileSync, lstatSync, mkdirSync, promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildBotMemoryScopeKey, parseFilename } from '@cindy/maker-core';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
import { botProfileMemoryDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { assertBotSkillDirectory, BotSkillStoreError } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';

const receiptName = '.cindy-host-memory-path-v1.json';
function absent(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
}

async function misplacedSources(launchDirs: readonly string[], ownerRoot: string, botId: string) {
  if (teammateFolderName(botId) !== botId) return [];
  const target = botProfileMemoryDir(ownerRoot, botId);
  if (await fs.lstat(path.join(target, receiptName)).catch(absent)) return [];
  // The old bot path includes the full sanitized owner root, including its owner hash.
  const relative = botProfileMemoryDir(botId, ownerRoot);
  const candidates: { cwd: string; legacy: string }[] = [];
  for (const cwd of new Set(launchDirs.map(dir => path.resolve(dir)))) {
    const legacy = path.resolve(cwd, relative);
    if (legacy === target) continue;
    const meta = path.join(legacy, 'meta.json');
    try {
      assertBotSkillDirectory(cwd, legacy);
      if (!(await fs.lstat(meta).catch(absent))?.isFile()) continue;
      const stored = JSON.parse(await fs.readFile(meta, 'utf8'));
      if (stored?.absPath === buildBotMemoryScopeKey(botId)) candidates.push({ cwd, legacy });
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof BotSkillStoreError)
        && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return candidates;
}

/** Check the current cwd and the known install root used by the source launchers. */
export async function misplacedBotMemory(launchDirs: readonly string[], ownerRoot: string, botId: string) {
  return (await misplacedSources(launchDirs, ownerRoot, botId)).map(source => source.legacy);
}

export async function recoverMisplacedBotMemory(launchDirs: readonly string[], ownerRoot: string, botId: string, assertWritable: () => void) {
  const sources = await misplacedSources(launchDirs, ownerRoot, botId);
  if (!sources.length) return;
  const target = botProfileMemoryDir(ownerRoot, botId);
  const records = await Promise.all(sources.map(async source => ({ ...source,
    files: await fs.readdir(source.legacy, { withFileTypes: true }),
  })));
  assertBotSkillDirectory(ownerRoot, target);
  assertWritable();
  mkdirSync(target, { recursive: true });
  for (const { cwd, legacy, files } of records) {
    assertBotSkillDirectory(cwd, legacy);
    for (const record of files) {
      if (!record.isFile() || !parseFilename(record.name)) continue;
      const source = path.join(legacy, record.name);
      if (!lstatSync(source).isFile()) continue;
      try { copyFileSync(source, path.join(target, record.name), constants.COPYFILE_EXCL); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
  }
  writeFileSync(path.join(target, receiptName), '{"schemaVersion":1}\n', { flag: 'wx' });
}
