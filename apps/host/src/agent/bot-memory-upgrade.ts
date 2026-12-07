import { constants, copyFileSync, lstatSync, mkdirSync, promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildBotMemoryScopeKey, parseFilename } from '@cindy/maker-core';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
import { botProfileMemoryDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { assertBotSkillDirectory } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';

const receiptName = '.cindy-host-memory-path-v1.json';
function absent(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
}

/** Before the botMemoryDir port order was fixed, Host opened this path relative to its launch cwd. */
export async function misplacedBotMemory(legacyCwd: string, ownerRoot: string, botId: string): Promise<string | undefined> {
  if (teammateFolderName(botId) !== botId) return;
  const target = botProfileMemoryDir(ownerRoot, botId);
  if (await fs.lstat(path.join(target, receiptName)).catch(absent)) return;
  const legacy = path.resolve(legacyCwd, botProfileMemoryDir(botId, ownerRoot));
  assertBotSkillDirectory(legacyCwd, legacy);
  const meta = path.join(legacy, 'meta.json');
  if (!(await fs.lstat(meta).catch(absent))?.isFile()) return;
  try {
    const stored = JSON.parse(await fs.readFile(meta, 'utf8'));
    return stored?.absPath === buildBotMemoryScopeKey(botId) ? legacy : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) absent(error as NodeJS.ErrnoException);
  }
}

export async function recoverMisplacedBotMemory(legacyCwd: string, ownerRoot: string, botId: string, assertWritable: () => void) {
  const legacy = await misplacedBotMemory(legacyCwd, ownerRoot, botId);
  if (!legacy) return;
  const target = botProfileMemoryDir(ownerRoot, botId);
  const records = await fs.readdir(legacy, { withFileTypes: true });
  assertBotSkillDirectory(ownerRoot, target);
  assertBotSkillDirectory(legacyCwd, legacy);
  assertWritable();
  mkdirSync(target, { recursive: true });
  for (const record of records) {
    if (!record.isFile() || !parseFilename(record.name)) continue;
    const source = path.join(legacy, record.name);
    if (!lstatSync(source).isFile()) continue;
    try { copyFileSync(source, path.join(target, record.name), constants.COPYFILE_EXCL); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  writeFileSync(path.join(target, receiptName), '{"schemaVersion":1}\n', { flag: 'wx' });
}
