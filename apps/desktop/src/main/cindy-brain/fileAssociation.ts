import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { app } from 'electron';

import { brandExecutableName } from '@cindy/maker-shared/brand-identity';
import { CINDY_MIME_TYPE, SHARE_MIME_TYPE } from '../../shared/fileTypes.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { createLogger } from '../logger.js';

const log = createLogger('ghosts:file-assoc');
const execFileAsync = promisify(execFile);
const REG_TIMEOUT_MS = 5_000;

const PROG_ID = `${brandExecutableName(CURRENT_CINDY_REGION)}.CindyGhost`;
const KEY_EXT = 'HKCU\\Software\\Classes\\.cindy';
const KEY_PROG = `HKCU\\Software\\Classes\\${PROG_ID}`;
const KEY_EXT_SHARE = 'HKCU\\Software\\Classes\\.cshare';

const CINDY_MIME = CINDY_MIME_TYPE;
const SHARE_MIME = SHARE_MIME_TYPE;

async function regQueryDefault(keyPath: string): Promise<string | null> {
  return regQuery(keyPath, ['/ve']);
}

async function regQueryNamed(keyPath: string, valueName: string): Promise<string | null> {
  return regQuery(keyPath, ['/v', valueName]);
}

async function regQuery(keyPath: string, selector: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('reg', ['query', keyPath, ...selector], {
      timeout: REG_TIMEOUT_MS,
    });
    const match = stdout.match(/REG_SZ\s+(.+)$/m);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

async function regSetDefault(keyPath: string, value: string): Promise<void> {
  await execFileAsync('reg', ['add', keyPath, '/ve', '/d', value, '/f'], { timeout: REG_TIMEOUT_MS });
}

async function regSetNamed(keyPath: string, valueName: string, value: string): Promise<void> {
  await execFileAsync('reg', ['add', keyPath, '/v', valueName, '/d', value, '/f'], {
    timeout: REG_TIMEOUT_MS,
  });
}

export function registerCindyFileAssociation(): void {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  void (async () => {
    try {
      const exe = process.execPath;
      const command = `"${exe}" "%1"`;
      const commandKey = `${KEY_PROG}\\shell\\open\\command`;
      const upToDate =
        (await regQueryDefault(KEY_EXT)) === PROG_ID &&
        (await regQueryDefault(commandKey)) === command &&
        (await regQueryNamed(KEY_EXT, 'Content Type')) === CINDY_MIME &&
        (await regQueryNamed(KEY_EXT_SHARE, 'Content Type')) === SHARE_MIME;
      if (upToDate) return;

      await regSetDefault(KEY_EXT, PROG_ID);
      await regSetNamed(KEY_EXT, 'Content Type', CINDY_MIME);
      await regSetDefault(KEY_PROG, 'Cindy Ghost');
      await regSetDefault(`${KEY_PROG}\\DefaultIcon`, `"${exe}",0`);
      await regSetDefault(commandKey, command);
      await regSetNamed(KEY_EXT_SHARE, 'Content Type', SHARE_MIME);
      log.info('registered .cindy file association and MIME types', { exe });
    } catch (err) {
      log.warn('register file association / MIME failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}
