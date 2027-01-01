import fs from 'node:fs/promises';
import path from 'node:path';

import type { WindowsEditableFailure } from '../../../desktop/src/main/remote-desktop/windowsEditable.js';
import type { WindowsRuntimeSyncFailure } from '../service/windowsNodeRuntime.js';
import type { WindowsClipboardFailure } from './standbyClipboard.js';
import type { WindowsMuteFailure } from './windowsMute.js';

type WindowsDiagnosticFailure = {
  hostMute: WindowsMuteFailure;
  editableClick: WindowsEditableFailure;
  clipboard: WindowsClipboardFailure;
  supervisorSync: WindowsRuntimeSyncFailure;
  nodeRuntime: WindowsRuntimeSyncFailure;
};

const LOG_FILES: Record<keyof WindowsDiagnosticFailure, string> = {
  hostMute: 'host-mute.log',
  editableClick: 'editable-click.log',
  clipboard: 'clipboard.log',
  supervisorSync: 'supervisor-sync.log',
  nodeRuntime: 'node-runtime.log',
};

export type WindowsTaskMigrationStage = 'launcher' | 'authorize' | 'script' | 'command' | 'result' | 'registration' | 'cleanup';
export type WindowsTaskMigrationCode =
  | 'DIGEST_MISMATCH'
  | 'LAUNCHER_INVALID'
  | 'IO_ERROR'
  | 'ABORTED'
  | 'COMMAND_FAILED'
  | 'OUTPUT_ENCODING_FAILED'
  | 'RETRY_EXHAUSTED'
  | 'MIGRATED_LEGACY_NODE'
  | 'MIGRATED_PREVIOUS_LAUNCHER'
  | 'TASK_CURRENT'
  | 'TASK_MISSING'
  | 'TASK_UNEXPECTED'
  | 'UNKNOWN';

export interface WindowsTaskMigrationFailure {
  stage: WindowsTaskMigrationStage;
  code: WindowsTaskMigrationCode;
}

export function createWindowsTaskMigrationLog(logsDir: string) {
  const append = createDiagnosticWriter(logsDir, 'task-migration.log');
  return (stage: WindowsTaskMigrationStage, code: WindowsTaskMigrationCode, onWritten?: () => void) =>
    append({ stage, code }, onWritten);
}

type WindowsStartupEvent =
  | { event: 'started'; version: string; pid: number }
  | { event: 'startup_failed'; code: 'DAEMON_START_FAILED' | 'NODE_RUNTIME_FAILED' | 'SPAWN_FAILED' }
  | { event: 'rolled_back' };

export function createWindowsStartupLog(logsDir: string) {
  if (process.platform !== 'win32') return undefined;
  const append = createDiagnosticWriter(logsDir, 'startup.log');
  return (record: WindowsStartupEvent) => append({ time: new Date().toISOString(), ...record });
}

export function createWindowsDiagnosticLog<K extends keyof WindowsDiagnosticFailure>(
  logsDir: string,
  operation: K,
): WindowsDiagnosticFailure[K] {
  const append = createDiagnosticWriter(logsDir, LOG_FILES[operation]);
  return ((...[stage, code]: Parameters<WindowsDiagnosticFailure[K]>) =>
    append({ level: 'warn', operation, stage, code })) as WindowsDiagnosticFailure[K];
}

function createDiagnosticWriter(logsDir: string, filename: string) {
  const file = path.join(logsDir, filename);
  let pending = Promise.resolve();

  return (record: object, onWritten?: () => void) => {
    const line = JSON.stringify(record) + '\n';
    pending = pending.then(async () => {
      const dir = await fs.lstat(logsDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (!dir) await fs.mkdir(logsDir, { recursive: true, mode: 0o700 });
      else if (!dir.isDirectory()) return;
      const info = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (info && (!info.isFile() || info.nlink !== 1)) return;
      const rotate = info && info.size >= 64 * 1024;
      if (rotate) await fs.rename(file, file + '.1');
      await fs.appendFile(file, line, { mode: 0o600, flag: !info || rotate ? 'ax' : 'a' });
      onWritten?.();
    }).catch(() => undefined);
    return pending;
  };
}
