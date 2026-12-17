import fs from 'node:fs/promises';
import path from 'node:path';

import type { WindowsEditableFailure } from '../../../desktop/src/main/remote-desktop/windowsEditable.js';
import type { WindowsSupervisorSyncFailure } from '../service/windowsNodeRuntime.js';
import type { WindowsMuteFailure } from './windowsMute.js';

type WindowsDiagnosticFailure = {
  hostMute: WindowsMuteFailure;
  editableClick: WindowsEditableFailure;
  supervisorSync: WindowsSupervisorSyncFailure;
};

const LOG_FILES: Record<keyof WindowsDiagnosticFailure, string> = {
  hostMute: 'host-mute.log',
  editableClick: 'editable-click.log',
  supervisorSync: 'supervisor-sync.log',
};

export function createWindowsDiagnosticLog<K extends keyof WindowsDiagnosticFailure>(
  logsDir: string,
  operation: K,
): WindowsDiagnosticFailure[K] {
  const file = path.join(logsDir, LOG_FILES[operation]);
  let pending = Promise.resolve();

  return ((...[stage, code]: Parameters<WindowsDiagnosticFailure[K]>) => {
    const line = JSON.stringify({ level: 'warn', operation, stage, code }) + '\n';
    pending = pending.then(async () => {
      const info = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (info && (!info.isFile() || info.nlink !== 1)) return;
      const rotate = info && info.size >= 64 * 1024;
      if (rotate) await fs.rename(file, file + '.1');
      await fs.appendFile(file, line, { mode: 0o600, flag: !info || rotate ? 'ax' : 'a' });
    }).catch(() => undefined);
  }) as WindowsDiagnosticFailure[K];
}
