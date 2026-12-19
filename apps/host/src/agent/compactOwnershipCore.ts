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
}): () => Promise<void> {
  return async function assertCompactsOnThisHost() {
    const stored = await ports.read();
    if (!stored || !onThisHost(stored) || !onThisHost(ports.live()))
      throwIpcError('PRECONDITION_FAILED', 'Task is not active on this Host');
  };
}
