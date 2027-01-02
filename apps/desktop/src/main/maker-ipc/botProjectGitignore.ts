import { promises as fs } from 'node:fs';
import path from 'node:path';

import { createLogger } from '../logger.js';

const log = createLogger('maker-ipc:bot-project-gitignore');

export const TEAMMATE_MEMORY_MOVE_RECEIPT_FILE = 'project-memory-move.json';
export const TEAMMATE_GITIGNORE_RECEIPT_FILE = 'project-gitignore.json';

export async function isTeammateProjectIgnoreReady(workspace: string): Promise<boolean> {
  return fs.lstat(path.join(path.dirname(workspace), TEAMMATE_GITIGNORE_RECEIPT_FILE)).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

async function writeIfMissing(filePath: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

export const TEAMMATE_PROJECT_MEMORY_SEGMENTS = ['.cindy', 'memory'] as const;
const MEMORY_STORE_RECEIPT = '.cindy-memory-migration-v1.json';
const MEMORY_DIR = TEAMMATE_PROJECT_MEMORY_SEGMENTS.join('/');
export const BOT_PROJECT_MEMORY_GITIGNORE = [
  `${MEMORY_DIR}/*`,
  `!${MEMORY_DIR}/*.md`,
  `!${MEMORY_DIR}/${MEMORY_STORE_RECEIPT}`,
];

export const BOT_PROJECT_LOCAL_GITIGNORE = [
  '.env', '.env.*', '!.env.example', '!.env.sample', '!.env.template',
  'token.json', 'credentials.json', 'client_secret*.json', '*.pem', '*.p12', '*.pfx',
  '.venv/', 'venv/', '__pycache__/', '.cindy-worktrees/', '.xdt-worktrees/',
];

export const BOT_PROJECT_GITIGNORE = [
  'node_modules/', 'tmp/', '.DS_Store', '*.log',
  '*.zip', '*.tar', '*.tar.gz', '*.tgz', '*.dmg', '*.iso',
  '*.db', '*.sqlite', '*.sqlite3', '*-wal', '*-shm', 'pg_wal/',
  ...BOT_PROJECT_LOCAL_GITIGNORE,
  ...BOT_PROJECT_MEMORY_GITIGNORE,
  '',
].join('\n');

const TEAMMATE_PROJECT_IGNORE_BLOCK: readonly string[] = [...BOT_PROJECT_LOCAL_GITIGNORE, ...BOT_PROJECT_MEMORY_GITIGNORE];
const BLOCK_COMMENT = '# Cindy: keep credentials, environments, worktrees and memory caches out of versions';

function endsWithBlock(current: string): boolean {
  const lines = current.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const tail = lines.slice(-TEAMMATE_PROJECT_IGNORE_BLOCK.length);
  return tail.length === TEAMMATE_PROJECT_IGNORE_BLOCK.length && tail.every((line, index) => line === TEAMMATE_PROJECT_IGNORE_BLOCK[index]);
}

async function ensureIgnored(workspace: string, assertWritable?: () => void): Promise<'changed' | 'unchanged' | 'unavailable'> {
  const file = path.join(workspace, '.gitignore');
  assertWritable?.();
  if (await writeIfMissing(file, BOT_PROJECT_GITIGNORE)) return 'changed';
  if (!(await fs.lstat(file)).isFile()) return 'unavailable';
  const current = await fs.readFile(file, 'utf8');
  if (endsWithBlock(current)) return 'unchanged';
  const newline = current.includes('\r\n') ? '\r\n' : '\n';
  const separator = current === '' ? '' : current.endsWith('\n') ? newline : `${newline}${newline}`;
  assertWritable?.();
  await fs.appendFile(file, `${separator}${[BLOCK_COMMENT, ...TEAMMATE_PROJECT_IGNORE_BLOCK].join(newline)}${newline}`, 'utf8');
  return 'changed';
}

const completing = new Map<string, Promise<'ready' | 'failed'>>();

type IgnoreInput = { workspace: string; botId?: string; assertWritable?: () => void };

export function ensureTeammateProjectIgnored(input: IgnoreInput): Promise<'ready' | 'failed'> {
  const key = path.resolve(input.workspace);
  const pending = completing.get(key);
  if (pending) return pending;
  const attempt = completeTeammateProjectIgnore(input).finally(() => {
    if (completing.get(key) === attempt) completing.delete(key);
  });
  completing.set(key, attempt);
  return attempt;
}


const GITIGNORE_RECEIPT_VERSION = 2;
const CORE_MEMORY_PATH = `${MEMORY_DIR}/MEMORY.md`;
const CORE_MEMORY_UNIGNORE_COMMENT = '# Cindy: version core MEMORY.md in project Git';

async function readGitignoreReceiptVersion(workspace: string): Promise<number | null> {
  try {
    const raw = await fs.readFile(path.join(path.dirname(workspace), TEAMMATE_GITIGNORE_RECEIPT_FILE), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed?.version === 'number' && Number.isFinite(parsed.version) ? parsed.version : 1;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof SyntaxError) return 1;
    throw error;
  }
}

async function unignoreLegacyCoreMemory(workspace: string, assertWritable?: () => void): Promise<'changed' | 'unchanged' | 'unavailable'> {
  const file = path.join(workspace, '.gitignore');
  let stat;
  try {
    stat = await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'unchanged';
    throw error;
  }
  if (!stat.isFile()) return 'unavailable';
  const current = await fs.readFile(file, 'utf8');
  const lines = current.split(/\r?\n/);
  let lastIgnoreIdx = -1;
  let lastUnignoreIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === CORE_MEMORY_PATH) lastIgnoreIdx = i;
    else if (line === `!${CORE_MEMORY_PATH}`) lastUnignoreIdx = i;
  }
  if (lastIgnoreIdx < 0 || lastUnignoreIdx > lastIgnoreIdx) return 'unchanged';
  const newline = current.includes('\r\n') ? '\r\n' : '\n';
  const separator = current === '' ? '' : current.endsWith('\n') ? newline : `${newline}${newline}`;
  assertWritable?.();
  await fs.appendFile(file, `${separator}${CORE_MEMORY_UNIGNORE_COMMENT}${newline}!${CORE_MEMORY_PATH}${newline}`, 'utf8');
  return 'changed';
}

async function completeTeammateProjectIgnore(input: IgnoreInput): Promise<'ready' | 'failed'> {
  try {
    const receiptPath = path.join(path.dirname(input.workspace), TEAMMATE_GITIGNORE_RECEIPT_FILE);
    const existingVersion = await readGitignoreReceiptVersion(input.workspace);
    if (existingVersion !== null && existingVersion >= GITIGNORE_RECEIPT_VERSION) return 'ready';
    if (existingVersion !== null) {
      const upgraded = await unignoreLegacyCoreMemory(input.workspace, input.assertWritable);
      if (upgraded === 'unavailable') return 'ready';
      input.assertWritable?.();
      await fs.writeFile(
        receiptPath,
        `${JSON.stringify({ version: GITIGNORE_RECEIPT_VERSION, at: new Date().toISOString(), changed: upgraded === 'changed' }, null, 2)}\n`,
        'utf8',
      );
      if (upgraded === 'changed') log.info('teammate project .gitignore upgraded to version MEMORY.md', { botId: input.botId });
      return 'ready';
    }
    const result = await ensureIgnored(input.workspace, input.assertWritable);
    if (result === 'unavailable') throw new Error('.gitignore is not a regular file');
    input.assertWritable?.();
    await fs.writeFile(receiptPath,
      `${JSON.stringify({ version: GITIGNORE_RECEIPT_VERSION, at: new Date().toISOString(), changed: result === 'changed' }, null, 2)}\n`, 'utf8');
    if (result === 'changed') log.info('teammate project .gitignore completed', { botId: input.botId });
    return 'ready';
  } catch (error) {
    log.warn('teammate project .gitignore update failed; its versions wait until it is completed', { botId: input.botId, error: String(error) });
    return 'failed';
  }
}
