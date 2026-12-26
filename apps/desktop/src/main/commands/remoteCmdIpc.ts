import { ipcMain } from 'electron';

import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { captureFilePeerScope } from '../device-link/filePeerScope.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { currentDeviceOperation, runDeviceCommand } from './remoteTaskCommandsCore.js';
import { checkRemoteWorkingDir } from '../device-link/remote-workdir-guard.js';
import { runShellCommand, type CmdExecutionResult } from './builtins.js';
import { readCommandTask } from './commandTask.js';
import type { SshCommandInput } from './sshCommandExecutor.js';

const log = createLogger('desktop-commands:remote-cmd');

export const DESKTOP_CMD_RUN_CHANNEL = 'desktop-cmd:run';

let _registered = false;

export function registerRemoteCmdIpc(
  runSshCommand: (input: SshCommandInput, assertCurrent: () => void) => Promise<CmdExecutionResult>,
): void {
  if (_registered) return;
  _registered = true;
  ipcMain.handle(
    DESKTOP_CMD_RUN_CHANNEL,
    async (event, input: unknown): Promise<CmdExecutionResult> => {
      const operation = currentDeviceOperation();
      const peer = getDeviceLinkInvokeContext()?.controllerDeviceId;
      const owner = peer && captureFilePeerScope(peer);
      const frame = event.senderFrame;
      const check = () => {
        operation?.();
        if (owner && !owner()) throwIpcError('PERMISSION_DENIED', 'Device authority changed');
        if (!peer && frame && (event.sender.isDestroyed() || event.sender.mainFrame !== frame))
          throwIpcError('PERMISSION_DENIED', 'Command window changed');
      };
      return runDeviceCommand(input, check, checkRemoteWorkingDir, async command => {
        log.info('remote /cmd exec ▶', command);
        check();
        const result = await runShellCommand(command);
        log.info('remote /cmd exec ◀', { ...command, exitCode: result.exitCode, elapsedMs: result.elapsedMs,
          timedOut: result.timedOut, spawnError: result.spawnError ?? null });
        return result;
      }, { read: readCommandTask, runSsh: runSshCommand });
    },
  );
  log.info('remote cmd IPC handler registered');
}
