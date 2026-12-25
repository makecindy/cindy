import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';

export const CODEX_RENEWED_LOGIN_NOTES = {
  replace: 'The Host shares the Codex login file with a desktop app that may open, sign in or sign out while a renewal is in flight. '
    + 'The saved login is compared with the renewed one in the same synchronous step that renames the complete new file over it.',
  windows: 'On Windows a renamed file brings the permissions of its folder along and loses the private ones the desktop gave the login. '
    + 'Node cannot carry them over, so there the login is never staged or replaced, only written in place.',
  inPlace: 'Whatever keeps the file from being replaced (a hard link, a directory that refuses new files, a full disk, '
    + 'a login path that now leads elsewhere), the login is still written in place, as it was before.',
  opened: 'Writing in place compares the login read from the opened file itself, and afterwards the one the login path leads to: '
    + 'a sign-in or sign-out in between decides which login is used, never the renewed one.',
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

function readStored<T extends StoredLogin>(file: string | number): { login: T | null; failure?: string } {
  try {
    return { login: JSON.parse(fs.readFileSync(file, 'utf8')) as T };
  } catch (error) {
    return { login: null, failure: codeOf(error) };
  }
}

const holds = (login: StoredLogin | null, refreshToken: string | undefined) => refreshToken !== undefined && login?.tokens?.refresh_token === refreshToken;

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

function replaceLogin(authPath: string, renewedFrom: string, content: string): string | undefined {
  let staged: string | undefined;
  try {
    const target = fs.realpathSync(authPath);
    bestEffort('removing leftover staged Codex logins', () => removeLeftovers(path.dirname(target)));
    staged = stageExclusiveFileSync(target, content, 0o600, STAGED_SUFFIX);
    renameSyncWithRetry(staged, target, false, () => {
      if (!holds(readStored(authPath).login, renewedFrom) || fs.realpathSync(authPath) !== target || fs.statSync(target).nlink > 1) throw new NotReplaceable();
    });
    staged = undefined;
    return undefined;
  } catch (error) {
    return codeOf(error);
  } finally {
    const leftover = staged;
    if (leftover) bestEffort('removing a staged Codex login', () => fs.rmSync(leftover, { force: true }));
  }
}

function overwrite(fd: number, content: Buffer, covering: number): void {
  const padded = Buffer.alloc(Math.max(content.length, covering), ' ');
  content.copy(padded);
  for (let done = 0; done < padded.length;) done += fs.writeSync(fd, padded, done, padded.length - done, done);
  fs.ftruncateSync(fd, content.length);
}

function writeInPlace(authPath: string, renewedFrom: string, content: string): string | undefined {
  try {
    const fd = fs.openSync(authPath, 'r+');
    try {
      const before = fs.readFileSync(fd);
      if (!holds(JSON.parse(before.toString('utf8')) as StoredLogin, renewedFrom)) return 'LOGIN_CHANGED';
      if (process.platform !== 'win32') bestEffort('restricting the Codex login file', () => fs.fchmodSync(fd, 0o600));
      try {
        overwrite(fd, Buffer.from(content), before.length);
      } catch (error) {
        bestEffort('putting back the saved Codex login', () => overwrite(fd, before, 0));
        throw error;
      }
    } finally { fs.closeSync(fd); }
    return undefined;
  } catch (error) {
    return codeOf(error);
  }
}

export function commitRenewedCodexLogin<T extends StoredLogin>(authPath: string, renewedFrom: string, next: T): T | null {
  const content = JSON.stringify(next, null, 2);
  let replacing: string | undefined;
  if (process.platform !== 'win32') {
    replacing = replaceLogin(authPath, renewedFrom, content);
    if (replacing === undefined) return next;
  }
  const writing = writeInPlace(authPath, renewedFrom, content);
  const { login, failure } = readStored<T>(authPath);
  const saved = holds(login, next.tokens?.refresh_token);
  if (!saved && !holds(login, renewedFrom)) {
    const unreadable = failure !== undefined && failure !== 'ENOENT';
    log[unreadable ? 'warn' : 'info']('renewed Codex login dropped; the saved login changed during the renewal', { saved: login !== null, code: failure });
    return login;
  }
  if (writing !== undefined || !saved) log.warn('renewed Codex login was not saved; only this request uses it', { code: writing ?? 'LOGIN_MOVED', replacing });
  else if (replacing !== undefined) log.warn('renewed Codex login written in place instead of replaced', { replacing });
  return next;
}
