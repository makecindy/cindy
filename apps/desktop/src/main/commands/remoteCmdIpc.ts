import { ipcMain } from 'electron';

import { createLogger } from '../logger.js';
import { throwIpcError, requireString, requireObject } from '../utils/ipcValidate.js';
import { checkRemoteWorkingDir } from '../device-link/remote-workdir-guard.js';
import { runShellCommand, type CmdExecutionResult } from './builtins.js';

const log = createLogger('desktop-commands:remote-cmd');

export const DESKTOP_CMD_RUN_CHANNEL = 'desktop-cmd:run';

let _registered = false;

export function registerRemoteCmdIpc(): void {
  if (_registered) return;
  _registered = true;
  ipcMain.handle(
    DESKTOP_CMD_RUN_CHANNEL,
    async (_event, input: unknown): Promise<CmdExecutionResult> => {
      const obj = requireObject(input, 'input');
      const cmdLine = requireString(obj.cmdLine, 'cmdLine').trim();
      const cwd = requireString(obj.cwd, 'cwd');
      if (!cmdLine) throwIpcError('INVALID_PARAMS', 'cmdLine must not be empty');
      const guardResult = await checkRemoteWorkingDir(cwd);
      if (!guardResult.allowed) {
        throwIpcError('INVALID_PARAMS', `working directory not allowed: ${cwd}`);
      }
      const resolvedCwd = guardResult.workingDir ?? cwd;
      log.info('remote /cmd exec ▶', { cmdLine, cwd: resolvedCwd });
      const result = await runShellCommand({ cmdLine, cwd: resolvedCwd });
      log.info('remote /cmd exec ◀', {
        cmdLine,
        cwd: resolvedCwd,
        exitCode: result.exitCode,
        elapsedMs: result.elapsedMs,
        timedOut: result.timedOut,
        spawnError: result.spawnError ?? null,
      });
      return result;
    },
  );
  log.info('remote cmd IPC handler registered');
}
