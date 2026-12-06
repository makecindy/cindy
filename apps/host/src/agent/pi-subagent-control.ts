import { createPiSubagentControl, type PiSubagentControlPorts } from '../../../desktop/src/main/maker-ipc/piSubagentControlCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { holdError, type ProfileHold } from './profile-hold.js';

type HostControlPorts = Omit<PiSubagentControlPorts, 'captureWriteAuthority'> & {
  currentOwner(): unknown;
  profileHoldGeneration(): number;
  profileHoldReason(): ProfileHold | null;
  runtimeReady(): boolean;
  boundaryPending(): boolean;
};

/** Host ownership admission for both detached mailbox writes and live exact stop. */
export function createHostPiSubagentControl(ports: HostControlPorts) {
  const captureWriteAuthority = () => {
    const owner = ports.currentOwner();
    const generation = ports.profileHoldGeneration();
    return () => {
      if (!owner || owner !== ports.currentOwner() || !ports.runtimeReady() || ports.boundaryPending())
        throwIpcError('PRECONDITION_FAILED', 'Host account changed');
      const held = ports.profileHoldReason();
      if (held) throw holdError(held);
      if (generation !== ports.profileHoldGeneration())
        throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
    };
  };
  return {
    ...createPiSubagentControl({ ...ports, captureWriteAuthority }),
    getLiveSession: (sessionId: string) => {
      const live = ports.getLiveSession(sessionId);
      if (!live) return undefined;
      const assertCurrent = captureWriteAuthority();
      return { stopBackgroundTask: (taskId: string) => {
        assertCurrent();
        return live.stopBackgroundTask(taskId);
      } };
    },
  };
}
