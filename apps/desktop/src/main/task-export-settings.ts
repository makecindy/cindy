import fs from 'node:fs';
import path from 'node:path';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from './appSessionState.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { readBoundedFileNoFollow } from './utils/readBoundedFile.js';
import { createLogger } from './logger.js';
import type { TaskExportDirectoryState } from '../shared/taskExportDirectory.js';

interface Settings {
  directory: string | null;
  realPath: string | null;
}

function validDirectory(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32768 && !value.includes('\0') && path.isAbsolute(value);
}

const SETTINGS_FILE = 'task-export-settings.json';
const SETTINGS_MAX_BYTES = 1024 * 1024;
const NOT_SET: Settings = { directory: null, realPath: null };

function normalizeSettings(raw: unknown): Settings {
  const value = raw as Partial<Settings>;
  return validDirectory(value.directory) && validDirectory(value.realPath)
    ? { directory: path.normalize(value.directory), realPath: path.normalize(value.realPath) }
    : NOT_SET;
}

const store = createOverrideSettingsFile<Settings>({
  filePath: () => ownerScopedUserDataPath(SETTINGS_FILE),
  defaults: NOT_SET,
  normalize: normalizeSettings,
  scopeKey: () => activeOwnerScopeKey(),
  preserveUnreadableFile: true,
  logLoadedValue: false,
  maxBytes: 1024 * 1024,
  log: createLogger('task-export-settings'),
  label: 'task-export',
});

async function readSettings(): Promise<Settings | 'unreadable'> {
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedFileNoFollow(ownerScopedUserDataPath(SETTINGS_FILE), SETTINGS_MAX_BYTES);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? NOT_SET : 'unreadable';
  }
  if (!bytes) return 'unreadable';
  try {
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? normalizeSettings(raw) : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

export async function readTaskExportDirectory(): Promise<{ realPath: string } | null | 'unreadable'> {
  const settings = await readSettings();
  if (settings === 'unreadable') return 'unreadable';
  return settings.realPath ? { realPath: settings.realPath } : null;
}

function assertScope(scope: string): void {
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) {
    throwIpcError('PRECONDITION_FAILED', 'task export directory owner changed');
  }
}

async function readState(scope = activeOwnerScopeKey()): Promise<TaskExportDirectoryState> {
  assertScope(scope);
  const settings = await readSettings();
  assertScope(scope);
  if (settings === 'unreadable') return { path: null, exists: false, unreadable: true };
  const { directory } = settings;
  if (!directory) return { path: null, exists: false, unreadable: false };
  const exists = await fs.promises.stat(directory, { bigint: true }).then((stat) => stat.isDirectory(), () => false);
  assertScope(scope);
  return { path: directory, exists, unreadable: false };
}

export function createTaskExportDirectoryHandlers(deps: { chooseDirectory(): Promise<string | null> }) {
  const choose = async () => {
    const scope = activeOwnerScopeKey();
    const directory = await deps.chooseDirectory();
    if (directory === null) return readState(scope);
    assertScope(scope);
    if (!validDirectory(directory)) throwIpcError('INVALID_PARAMS', 'invalid task export directory');
    const realPath = await fs.promises.realpath(directory).catch(() => null);
    if (!realPath) throwIpcError('NOT_FOUND', 'task export directory is not available');
    assertScope(scope);
    if (await readSettings() === 'unreadable') await store.resetAtomic();
    assertScope(scope);
    await store.updateAtomic(() => ({ directory, realPath }));
    return readState(scope);
  };
  const reset = async (lease?: { assertCurrent(): void; assertDelivery(): void }) => {
    const scope = activeOwnerScopeKey();
    assertScope(scope);
    const committed = await store.resetAtomic({ assertWritable: () => { assertScope(scope); lease?.assertCurrent(); } });
    assertScope(scope);
    lease?.assertDelivery();
    return { path: committed.directory, exists: false, unreadable: false };
  };
  return { get: () => readState(), choose, reset };
}
