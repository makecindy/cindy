import { WECHAT_DEFAULTS as DEFAULTS, WECHAT_SETTINGS_VERSION as SETTINGS_VERSION, normalizeWechatSettings as normalizeSettings, type WechatChannelSettings, type WechatChannelSettingsState } from '../../savedSettingsProjections.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { normalizeWorkingDirForStorage } from '../../../shared/workingDir';
import { createLogger, maskPath } from '../../logger';
import { ownerScopedUserDataPath } from '../../appSessionState.js';

const log = createLogger('im/wechat/channel-settings');
export type { WechatChannelSettings, WechatChannelSettingsState } from '../../savedSettingsProjections.js';

function settingsFilePath(rootPath?: string): string {
  return rootPath
    ? path.join(rootPath, 'wechat-channel.json')
    : ownerScopedUserDataPath('wechat-channel.json');
}

export function readWechatChannelSettings(rootPath?: string, mode: 'display' | 'write' = 'display'): WechatChannelSettingsState {
  const file = settingsFilePath(rootPath);
  try {
    const normalized = normalizeSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
    return {
      ...normalized,
      workingDirAvailable:
        normalized.workingDir === null || isAccessibleDirectory(normalized.workingDir),
    };
  } catch (error) {
    if (nodeErrorCode(error) === 'ENOENT') return { ...DEFAULTS, workingDirAvailable: true };
    if (mode === 'write') throw error;
    log.warn('failed to read WeChat channel settings; using defaults', {
      path: maskPath(file),
      errorCode: nodeErrorCode(error),
    });
    return { ...DEFAULTS, workingDirAvailable: true };
  }
}

export function writeWechatWorkingDir(
  selectedPath: string,
  rootPath?: string,
): WechatChannelSettingsState {
  const workingDir = normalizeSelectedDirectory(selectedPath);
  writeSettings({ ...normalizeSettings(readWechatChannelSettings(rootPath, 'write')), workingDir }, rootPath);
  return readWechatChannelSettings(rootPath, 'write');
}

export function resetWechatWorkingDir(rootPath?: string, assertCurrent?: () => void): WechatChannelSettingsState {
  const current = readWechatChannelSettings(rootPath, 'write');
  if (current.companionBotId) {
    writeSettings({ version: SETTINGS_VERSION, workingDir: null, companionBotId: current.companionBotId }, rootPath, assertCurrent);
    return readWechatChannelSettings(rootPath, 'write');
  }
  const file = settingsFilePath(rootPath);
  try {
    assertCurrent?.();
    fs.rmSync(file, { force: true });
  } catch (error) {
    log.warn('failed to reset WeChat channel settings', {
      path: maskPath(file),
      errorCode: nodeErrorCode(error),
    });
    throw error;
  }
  return { ...DEFAULTS, workingDirAvailable: true };
}

export function writeWechatCompanionBinding(botId: string | null, rootPath?: string, assertCurrent?: () => void): WechatChannelSettingsState {
  if (botId !== null && (typeof botId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(botId))) {
    throw new Error('WECHAT_COMPANION_INVALID');
  }
  const current = readWechatChannelSettings(rootPath, 'write');
  writeSettings({
    version: SETTINGS_VERSION,
    workingDir: current.workingDir,
    ...(botId ? { companionBotId: botId } : {}),
  }, rootPath, assertCurrent);
  return readWechatChannelSettings(rootPath, 'write');
}

export function resolveWechatWorkingDir(botId: string, rootPath?: string): string {
  const configured = readWechatChannelSettings(rootPath);
  if (configured.workingDir && configured.workingDirAvailable) return configured.workingDir;

  const managedDirName = managedWorkingDirName(botId);
  const dir = rootPath
    ? path.join(rootPath, 'im-working-dir', managedDirName)
    : ownerScopedUserDataPath('im-working-dir', managedDirName);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function managedWorkingDirName(botId: string): string {
  if (/^[A-Za-z0-9_-]{1,128}$/.test(botId)) return `wechat-${botId}`;
  const digest = createHash('sha256').update(botId).digest('hex').slice(0, 24);
  return `wechat-external-${digest}`;
}

function normalizeSelectedDirectory(selectedPath: string): string {
  if (typeof selectedPath !== 'string' || !path.isAbsolute(selectedPath)) {
    throw new Error('WECHAT_WORKING_DIR_INVALID');
  }
  const realPath = fs.realpathSync.native(selectedPath);
  if (!fs.statSync(realPath).isDirectory()) throw new Error('WECHAT_WORKING_DIR_NOT_DIRECTORY');
  const normalized = normalizeWorkingDirForStorage(realPath);
  if (!normalized) throw new Error('WECHAT_WORKING_DIR_INVALID');
  return normalized;
}

function isAccessibleDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function nodeErrorCode(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'UNKNOWN';
}

function writeSettings(settings: WechatChannelSettings, rootPath?: string, assertCurrent?: () => void): void {
  const file = settingsFilePath(rootPath);
  const tmp = `${file}.${randomUUID()}.tmp`;
  assertCurrent?.();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    assertCurrent?.();
    fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    assertCurrent?.();
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export const __testing = {
  managedWorkingDirName,
  normalizeSettings,
  normalizeSelectedDirectory,
};
