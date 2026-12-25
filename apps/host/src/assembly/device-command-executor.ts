import { isScopedPeer } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { checkRemoteWorkingDir, expandLocalHomeWorkingDir } from '../../../desktop/src/main/device-link/remote-workdir-guard.js';
import { readCommandTask } from '../../../desktop/src/main/commands/commandTask.js';
import { currentDeviceOperation, runDeviceCommand } from '../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { captureExecutionPath, runShellCommand } from '../../../desktop/src/main/commands/shellCommandExecutor.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

export function createDeviceCommandExecutor(ports: {
  profileDir: string;
  admission(): DomainAdmissionLease | null;
  captureController(deviceId: string): (() => void) | null;
}) {
  return async (raw: unknown, signal: AbortSignal) => {
    const origin = getDeviceLinkInvokeContext();
    if (origin?.channel !== 'desktop-cmd:run' || !origin.controllerDeviceId || origin.sharedTask || isScopedPeer(origin.controllerDeviceId))
      throwIpcError('PERMISSION_DENIED', 'Paired controller required');
    const controller = ports.captureController(origin.controllerDeviceId);
    if (!controller) throwIpcError('PERMISSION_DENIED', 'Controller is unavailable');
    const operation = currentDeviceOperation();
    if (!operation) throwIpcError('PERMISSION_DENIED', 'Original device connection required');
    const lease = captureDomainAdmission(ports.profileDir, ports.admission());
    const check = () => {
      signal.throwIfAborted();
      if (getDeviceLinkInvokeContext() !== origin) throwIpcError('PERMISSION_DENIED', 'Device request changed');
      operation();
      controller();
      lease();
    };
    let directory: Awaited<ReturnType<typeof captureExecutionPath>>;
    return runDeviceCommand(raw, check, async cwd => {
      const allowed = await checkRemoteWorkingDir(cwd);
      if (!allowed.allowed) return allowed;
      directory = await captureExecutionPath(
        allowed.workingDir ?? expandLocalHomeWorkingDir(cwd),
        'directory',
        { signal },
      );
      return allowed;
    }, command => runShellCommand({
      cmdLine: command.cmdLine, cwd: directory.physical,
      assertBeforeSpawn: async () => {
        await directory.assertCurrent(signal);
      },
      assertAtSpawn: () => {
        check();
        directory.assertCurrentSync();
      },
    }), { read: readCommandTask });
  };
}
