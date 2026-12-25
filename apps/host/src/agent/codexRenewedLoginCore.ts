import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';

export const CODEX_RENEWED_LOGIN_NOTES = {
  replace: 'The Host shares the Codex login file with a desktop app that may open, sign in or sign out while a renewal is in flight. '
    + 'The saved login is compared with the renewed one in the same synchronous step that renames the complete new file over it.',
  inPlace: 'Whatever keeps the file from being replaced (a hard link, a directory that refuses new files, an open file on Windows, '
    + 'a full disk, a login path that now leads elsewhere), the login is still written in place after the same comparison, as it was before.',
  overwrite: 'Writing in place never empties the file first: the new login is padded over the old bytes and then cut to length, '
    + 'and the old bytes are put back when it does not fit.',
  leftovers: 'A staged file outlives its renewal only when the process is killed. The next renewal removes it after an hour.',
};

interface StoredLogin { tokens?: { refresh_token?: string } }
class NotReplaceable extends Error { readonly code = 'NOT_REPLACEABLE'; }

const log = createLogger('host-codex-renewed-login');
const STAGED_SUFFIX = '.codex-login.tmp';
const STAGED_NAME = /^\.cindy-[0-9a-f-]{36}\.codex-login\.tmp$/;
const LEFTOVER_AGE_MS = 60 * 60_000;

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.name : 'unknown');

function readStored<T>(authPath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(authPath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function bestEffort(task: string, run: () => void): void {
  try { run(); } catch (error) { log.warn(task + ' failed', { code: codeOf(error) }); }
}

function removeLeftovers(directory: string): void {
  for (const name of fs.readdirSync(directory)) {
    if (!STAGED_NAME.test(name)) continue;
    const file = path.join(directory, name);
    if (Date.now() - fs.lstatSync(file).mtimeMs > LEFTOVER_AGE_MS) fs.rmSync(file, { force: true });
  }
}

function overwrite(fd: number, content: Buffer, covering: number): void {
  const padded = Buffer.alloc(Math.max(content.length, covering), ' ');
  content.copy(padded);
  for (let done = 0; done < padded.length;) done += fs.writeSync(fd, padded, done, padded.length - done, done);
  fs.ftruncateSync(fd, content.length);
}

function writeInPlace(authPath: string, content: string, replacing: string): void {
  try {
    const fd = fs.openSync(authPath, 'r+');
    try {
      const before = fs.readFileSync(fd);
      try {
        overwrite(fd, Buffer.from(content), before.length);
      } catch (error) {
        bestEffort('putting back the saved Codex login', () => overwrite(fd, before, 0));
        throw error;
      }
    } finally { fs.closeSync(fd); }
  } catch (error) {
    log.warn('renewed Codex login was not saved; only this request uses it', { code: codeOf(error), replacing });
    return;
  }
  log.warn('renewed Codex login written in place instead of replaced', { replacing });
  bestEffort('restricting the Codex login file', () => fs.chmodSync(authPath, 0o600));
}

export function commitRenewedCodexLogin<T extends StoredLogin>(authPath: string, renewedFrom: string, next: T): T | null {
  const content = JSON.stringify(next, null, 2);
  const isRenewed = (login: T | null) => login?.tokens?.refresh_token === renewedFrom;
  let staged: string | undefined;
  try {
    const target = fs.realpathSync(authPath);
    bestEffort('removing leftover staged Codex logins', () => removeLeftovers(path.dirname(target)));
    staged = stageExclusiveFileSync(target, content, 0o600, STAGED_SUFFIX);
    renameSyncWithRetry(staged, target, true, () => {
      if (!isRenewed(readStored<T>(authPath)) || fs.realpathSync(authPath) !== target || fs.statSync(target).nlink > 1) throw new NotReplaceable();
    });
    staged = undefined;
  } catch (error) {
    const stored = readStored<T>(authPath);
    if (!isRenewed(stored)) {
      log.info('renewed Codex login dropped; the saved login changed during the renewal', { saved: stored !== null });
      return stored;
    }
    writeInPlace(authPath, content, codeOf(error));
  } finally {
    const leftover = staged;
    if (leftover) bestEffort('removing a staged Codex login', () => fs.rmSync(leftover, { force: true, maxRetries: 3, retryDelay: 20 }));
  }
  return next;
}
