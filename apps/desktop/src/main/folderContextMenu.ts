import { app } from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { brandExecutableName } from '@cindy/maker-shared/brand-identity';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion.js';
import { createLogger } from './logger';

const execFileAsync = promisify(execFile);
const log = createLogger('folderContextMenu');

const MENU_LABEL = `通过 ${brandExecutableName(CURRENT_CINDY_REGION)} 打开`;

const SHELL_KEY_NAME = brandExecutableName(CURRENT_CINDY_REGION);

const KEY_DIRECTORY = `HKCU\\Software\\Classes\\Directory\\shell\\${SHELL_KEY_NAME}`;
const KEY_DIRECTORY_BG = `HKCU\\Software\\Classes\\Directory\\Background\\shell\\${SHELL_KEY_NAME}`;
const FILE_CONTEXT_EXTENSIONS = ['.cshare', '.xdtshare'] as const;

const REG_TIMEOUT_MS = 5000;

function parseRegDefault(stdout: string): string | null {
  const match = /\(Default\)\s+REG_SZ\s+(.+?)(?:\r?\n|$)/.exec(stdout);
  if (!match) return null;
  return match[1]?.trim() ?? null;
}

async function regQueryDefault(keyPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('reg', ['query', keyPath, '/ve'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: REG_TIMEOUT_MS,
    });
    return parseRegDefault(stdout);
  } catch {
    return null;
  }
}

async function regSetDefault(keyPath: string, value: string): Promise<void> {
  await execFileAsync('reg', ['add', keyPath, '/ve', '/d', value, '/f'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: REG_TIMEOUT_MS,
  });
}

async function regSetNamedValue(keyPath: string, name: string, value: string): Promise<void> {
  await execFileAsync('reg', ['add', keyPath, '/v', name, '/d', value, '/f'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: REG_TIMEOUT_MS,
  });
}

async function regDeleteKey(keyPath: string): Promise<void> {
  await execFileAsync('reg', ['delete', keyPath, '/f'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: REG_TIMEOUT_MS,
  });
}

async function ensureMenuEntry(
  keyPath: string,
  label: string,
  iconValue: string,
  command: string,
): Promise<boolean> {
  const cmdKey = `${keyPath}\\command`;
  const existingCmd = await regQueryDefault(cmdKey);
  if (existingCmd === command) {
    const existingLabel = await regQueryDefault(keyPath);
    if (existingLabel === label) {
      return false;
    }
  }
  await regSetDefault(keyPath, label);
  await regSetNamedValue(keyPath, 'Icon', iconValue);
  await regSetDefault(cmdKey, command);
  return true;
}

export async function registerFolderContextMenu(): Promise<void> {
  if (process.platform !== 'win32') return;
  if (!app.isPackaged) return;

  const exePath = process.execPath;
  const iconValue = `${exePath},0`;
  const command = `"${exePath}" --open-folder "%V"`;

  try {
    const wroteDir = await ensureMenuEntry(KEY_DIRECTORY, MENU_LABEL, iconValue, command);
    const wroteBg = await ensureMenuEntry(KEY_DIRECTORY_BG, MENU_LABEL, iconValue, command);
    const fileUpdates: string[] = [];
    for (const ext of FILE_CONTEXT_EXTENSIONS) {
      const fileKey = `HKCU\\Software\\Classes\\SystemFileAssociations\\${ext}\\shell\\${SHELL_KEY_NAME}`;
      const fileCommand = `"${exePath}" --open-share-file "%1"`;
      if (await ensureMenuEntry(fileKey, MENU_LABEL, iconValue, fileCommand)) {
        fileUpdates.push(ext);
      }
    }
    if (wroteDir || wroteBg || fileUpdates.length > 0) {
      log.info('folder context menu registered', {
        exePath,
        directoryUpdated: wroteDir,
        backgroundUpdated: wroteBg,
        fileExtensionsUpdated: fileUpdates,
      });
    } else {
      log.debug('folder context menu already up-to-date, skipping');
    }
  } catch (err) {
    log.warn('failed to register folder context menu (non-fatal)', err);
  }
}

export async function unregisterFolderContextMenu(): Promise<void> {
  if (process.platform !== 'win32') return;
  const fileKeys = FILE_CONTEXT_EXTENSIONS.map(
    (ext) => `HKCU\\Software\\Classes\\SystemFileAssociations\\${ext}\\shell\\${SHELL_KEY_NAME}`,
  );
  for (const key of [KEY_DIRECTORY, KEY_DIRECTORY_BG, ...fileKeys]) {
    try {
      await regDeleteKey(key);
      log.info('folder context menu key deleted', { key });
    } catch {
    }
  }
}

export const __testing = { parseRegDefault };
