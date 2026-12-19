import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface CompactPlacement {
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
}

function onThisHost(task: CompactPlacement | null | undefined): boolean {
  return !task?.agentDeviceId && !task?.remoteHostId;
}

export function createCompactOwnership(ports: {
  read(): Promise<CompactPlacement | null | undefined>;
  live(): CompactPlacement | null | undefined;
}) {
  async function assertCompactsOnThisHost(expected?: CompactPlacement) {
    const stored = await ports.read();
    const live = ports.live();
    if (!stored || !onThisHost(stored) || !onThisHost(live))
      throwIpcError('PRECONDITION_FAILED', 'Task is not active on this Host');
    if (expected && live !== expected) throwIpcError('PRECONDITION_FAILED', 'The active task changed');
  }
  return Object.assign(assertCompactsOnThisHost, {
    before(authorize: () => Promise<void>, expected?: CompactPlacement) {
      return async () => {
        await assertCompactsOnThisHost(expected);
        await authorize();
      };
    },
  });
}
