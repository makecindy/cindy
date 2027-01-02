import { WECHAT_DEFAULTS as DEFAULTS, WECHAT_SETTINGS_VERSION as SETTINGS_VERSION, normalizeWechatSettings as normalizeSettings, type WechatChannelSettings, type WechatChannelSettingsState } from '../../savedSettingsProjections.js';
import fs from 'node:fs';
import { resolveApprovedUserDataRoot } from '../../utils/approvedUserDataRoot.js';
import { pinDirectory } from '../../utils/pinnedDirectory.js';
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
    if (mode === 'write') revision(file);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const normalized = normalizeSettings(raw);
    if (mode === 'write' && (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || raw.version !== SETTINGS_VERSION || (raw.workingDir != null && !normalized.workingDir)
      || raw.companionBotId !== normalized.companionBotId)) throw new Error('WECHAT_SETTINGS_INVALID');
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

function changed(): never {
  throw new Error('[PRECONDITION_FAILED] WECHAT_SETTINGS_CHANGED');
}

function identity(stat: fs.BigIntStats) {
  if (!stat.ino) changed();
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function revision(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) changed();
  return [identity(stat), stat.ctimeNs, stat.mtimeNs, stat.size].join(':');
}

function settingsDirectory(dir: string) {
  const resolution = resolveApprovedUserDataRoot(dir);
  if (resolution.status === 'invalidated') changed();
  if (resolution.status === 'approved') {
    const id = identity(resolution.physicalStat);
    if (path.relative(resolution.physicalPath, fs.realpathSync.native(dir))
      || identity(fs.statSync(dir, { bigint: true })) !== id) changed();
    return { id, physical: resolution.physicalPath, approved: true };
  }
  const entry = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!entry) return;
  if (resolution.status === 'missing' || !entry.isDirectory()) changed();
  const physical = fs.realpathSync.native(dir);
  if (path.relative(dir, physical) &&
    !(process.platform === 'darwin' && /^\/(tmp|var)\//.test(dir) && physical === '/private' + dir)) changed();
  return { id: identity(entry), physical, approved: false };
}

export function captureWechatSettings(rootPath?: string) {
  const file = settingsFilePath(rootPath);
  const dir = path.dirname(file);
  let anchor = dir;
  let directory = settingsDirectory(anchor);
  while (!directory) {
    if (path.dirname(anchor) === anchor) changed();
    anchor = path.dirname(anchor);
    directory = settingsDirectory(anchor);
  }
  const { id, physical, approved } = directory;
  const target = approved ? path.join(physical, path.relative(anchor, dir)) : dir;
  const targetFile = settingsFilePath(target);
  const version = revision(targetFile);
  const state = readWechatChannelSettings(target, 'write');
  function check() {
    const live = settingsDirectory(anchor);
    if (live?.id !== id || live.physical !== physical || live.approved !== approved
      || revision(targetFile) !== version) changed();
  }
  check();
  return { file, dir, anchor, id, approved, check, state, target };
}

type Snapshot = ReturnType<typeof captureWechatSettings>;

function updateSettings(rootPath: string | undefined, assertCurrent: (() => void) | undefined,
  expected: Snapshot | undefined, update: (state: WechatChannelSettingsState) => WechatChannelSettings | null) {
  assertCurrent?.();
  const snapshot = expected ?? captureWechatSettings(rootPath);
  const { dir, file, anchor } = snapshot;
  if (file !== settingsFilePath(rootPath)) changed();
  snapshot.check();
  let expectedId = snapshot.id;
  if (dir !== anchor) {
    let current = anchor;
    for (const part of path.relative(anchor, dir).split(path.sep)) {
      const parent = pinDirectory(anchor, current, { allowChildChanges: true });
      try {
        assertCurrent?.();
        snapshot.check();
        if (identity(parent.stat) !== expectedId) changed();
        const next = path.join(parent.path, part);
        if (fs.lstatSync(next, { bigint: true, throwIfNoEntry: false })) changed();
        fs.mkdirSync(next, { mode: 0o700 });
        const created = fs.lstatSync(next, { bigint: true });
        if (!created.isDirectory()) changed();
        expectedId = identity(created);
        current = path.join(current, part);
      } finally { parent.close(); }
    }
  }
  const pin = pinDirectory(dir, dir, { allowChildChanges: true });
  const destination = settingsFilePath(pin.path);
  const lock = path.join(pin.path, 'wechat-channel.json.lock');
  const tmp = path.join(pin.path, 'wechat-channel.json.' + randomUUID() + '.tmp');
  let lockId: string | undefined;
  let tempId: string | undefined;
  const check = () => {
    assertCurrent?.();
    if (identity(pin.stat) !== expectedId || (dir !== anchor && settingsDirectory(dir)?.id !== expectedId)) changed();
    snapshot.check();
    if (lockId && !revision(lock)?.startsWith(lockId + ':')) changed();
  };
  try {
    check();
    try {
      const descriptor = fs.openSync(lock, 'wx', 0o600);
      try { lockId = identity(fs.fstatSync(descriptor, { bigint: true })); }
      finally { fs.closeSync(descriptor); }
    } catch (error) {
      if (nodeErrorCode(error) === 'EEXIST') throw new Error('[PRECONDITION_FAILED] WECHAT_SETTINGS_BUSY');
      throw error;
    }
    check();
    const current = readWechatChannelSettings(snapshot.approved ? pin.path : snapshot.target, 'write');
    if (current.companionBotId !== snapshot.state.companionBotId || current.workingDir !== snapshot.state.workingDir
      || current.syncDesktopReplies !== snapshot.state.syncDesktopReplies
      || current.longTaskProcessingNotice !== snapshot.state.longTaskProcessingNotice) changed();
    const settings = update(current);
    check();
    if (!settings) {
      fs.rmSync(destination, { force: true });
      return { ...DEFAULTS, workingDirAvailable: true };
    }
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      tempId = identity(fs.fstatSync(fd, { bigint: true }));
      fs.writeFileSync(fd, JSON.stringify(settings, null, 2) + '\n');
    } finally { fs.closeSync(fd); }
    const staged = revision(tmp);
    check();
    if (!staged || revision(tmp) !== staged || !staged.startsWith(tempId + ':')) changed();
    fs.renameSync(tmp, destination);
    tempId = undefined;
    return { ...settings, workingDirAvailable: !settings.workingDir || isAccessibleDirectory(settings.workingDir) };
  } finally {
    try {
      if (tempId && revision(tmp)?.startsWith(tempId + ':')) fs.rmSync(tmp, { force: true });
    } finally {
      try {
        if (lockId && revision(lock)?.startsWith(lockId + ':')) fs.rmSync(lock, { force: true });
      } finally { pin.close(); }
    }
  }
}

export function writeWechatWorkingDir(selectedPath: string, rootPath?: string, assertCurrent?: () => void, expected?: Snapshot) {
  const workingDir = normalizeSelectedDirectory(selectedPath);
  return updateSettings(rootPath, assertCurrent, expected, current => ({ ...normalizeSettings(current), workingDir }));
}

export function resetWechatWorkingDir(rootPath?: string, assertCurrent?: () => void, expected?: Snapshot) {
  return updateSettings(rootPath, assertCurrent, expected, current =>
    current.companionBotId || current.syncDesktopReplies || current.longTaskProcessingNotice === false
      ? {
        version: SETTINGS_VERSION, workingDir: null,
        syncDesktopReplies: current.syncDesktopReplies === true,
        longTaskProcessingNotice: current.longTaskProcessingNotice !== false,
        ...(current.companionBotId ? { companionBotId: current.companionBotId } : {}),
      } : null);
}

export function writeWechatCompanionBinding(botId: string | null, rootPath?: string, assertCurrent?: () => void, expected?: Snapshot) {
  if (botId !== null && (typeof botId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(botId))) {
    throw new Error('WECHAT_COMPANION_INVALID');
  }
  return updateSettings(rootPath, assertCurrent, expected, current => ({
    version: SETTINGS_VERSION, workingDir: current.workingDir,
    syncDesktopReplies: current.syncDesktopReplies === true,
    longTaskProcessingNotice: current.longTaskProcessingNotice !== false,
    ...(botId ? { companionBotId: botId } : {}),
  }));
}

export function writeWechatSyncDesktopReplies(enabled: boolean, rootPath?: string, assertCurrent?: () => void, expected?: Snapshot) {
  if (typeof enabled !== 'boolean') throw new Error('WECHAT_SYNC_DESKTOP_REPLIES_INVALID');
  return updateSettings(rootPath, assertCurrent, expected, current => ({
    ...normalizeSettings(current), syncDesktopReplies: enabled,
  }));
}

export function writeWechatLongTaskProcessingNotice(enabled: boolean, rootPath?: string, assertCurrent?: () => void, expected?: Snapshot) {
  if (typeof enabled !== 'boolean') throw new Error('WECHAT_LONG_TASK_PROCESSING_NOTICE_INVALID');
  return updateSettings(rootPath, assertCurrent, expected, current => ({
    ...normalizeSettings(current), longTaskProcessingNotice: enabled,
  }));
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

export function wechatManagedWorkingDirName(botId: string): string {
  if (/^[A-Za-z0-9_-]{1,128}$/.test(botId)) return `wechat-${botId}`;
  const digest = createHash('sha256').update(botId).digest('hex').slice(0, 24);
  return `wechat-external-${digest}`;
}

function managedWorkingDirName(botId: string): string {
  return wechatManagedWorkingDirName(botId);
}

function normalizeSelectedDirectory(selectedPath: string): string {
  if (typeof selectedPath !== 'string' || !path.isAbsolute(selectedPath)) {
    throw new Error('WECHAT_WORKING_DIR_INVALID');
  }
  const realPath = fs.realpathSync.native(selectedPath);
  if (!fs.statSync(realPath, { bigint: true }).isDirectory()) throw new Error('WECHAT_WORKING_DIR_NOT_DIRECTORY');
  const normalized = normalizeWorkingDirForStorage(realPath);
  if (!normalized) throw new Error('WECHAT_WORKING_DIR_INVALID');
  return normalized;
}

function isAccessibleDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate, { bigint: true }).isDirectory();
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

export const __testing = {
  managedWorkingDirName,
  normalizeSettings,
  normalizeSelectedDirectory,
};
