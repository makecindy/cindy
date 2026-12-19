import { currentDeviceOperation } from '../commands/remoteTaskCommandsCore.js';

export async function prepareMoveContinuation(restore: () => Promise<unknown>) {
  const check = currentDeviceOperation();
  check?.();
  if (check) await restore();
  else await restore().catch(() => undefined);
  check?.();
  return check;
}
