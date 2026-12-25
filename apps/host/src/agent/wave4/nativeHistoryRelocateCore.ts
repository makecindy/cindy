import type { InvokeResultPayload } from '@cindy/device-link';
import {
  createNativeHistoryRelocatorCore,
  type NativeHistoryRelocationInput,
} from '../../../../desktop/src/main/remote-agent/controller/relocateNativeHistoryCore.js';
import { remoteAgentInvoker } from '../../../../desktop/src/main/remote-agent/controller/runClient.js';
import type { createNativeHistoryTransfer } from '../../../../desktop/src/main/remote-agent/nativeHistoryTransfer.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  assertHostTaskOwner,
  captureHostTaskWriteAdmission,
  type HostTaskWriteAdmissionDeps,
} from '../provisional-session-commit.js';

export interface HostNativeHistoryLink {
  captureRemoteAgentAccess(peer: string): () => void;
  invokeRemoteAgent(peer: string, channel: string, args: unknown[], options?: { beforeDispatch?: () => void }): Promise<InvokeResultPayload>;
}

export interface HostNativeHistoryRelocationPorts {
  readonly admission: HostTaskWriteAdmissionDeps;
  readonly transfer: ReturnType<typeof createNativeHistoryTransfer>;
  link(): HostNativeHistoryLink | null;
}

export interface HostNativeHistoryRelocation {
  relocate(input: NativeHistoryRelocationInput): Promise<string | null>;
  close(): Promise<void>;
}

export function createHostNativeHistoryRelocation(ports: HostNativeHistoryRelocationPorts): HostNativeHistoryRelocation {
  const lifetime = new AbortController();
  const running = new Set<Promise<unknown>>();

  const run = async (input: NativeHistoryRelocationInput): Promise<string | null> => {
    lifetime.signal.throwIfAborted();
    const owner = ports.admission.readOwnerStamp();
    if (!owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'An active account is required');
    const assertWrite = captureHostTaskWriteAdmission(ports.admission, { owner, signal: lifetime.signal });
    assertWrite();
    const link = ports.link();
    const assertLink = () => {
      if (ports.link() !== link) throwIpcError('PRECONDITION_FAILED', 'The Host Device Link changed during history relocation');
    };
    const relocate = createNativeHistoryRelocatorCore({
      local: ports.transfer,
      captureOwner: () => ({
        key: `${owner.dataOwnerId}:${owner.ownerGeneration}`,
        assertCurrent: () => assertHostTaskOwner(ports.admission, owner),
      }),
      remote: (device, preSend) => {
        if (!link) throw new Error('[REMOTE_AGENT_UNAVAILABLE] The Host Device Link is unavailable.');
        const access = link.captureRemoteAgentAccess(device);
        return remoteAgentInvoker(device, (peer, channel, args) => link.invokeRemoteAgent(peer, channel, args, {
          beforeDispatch: () => {
            access();
            preSend();
          },
        }));
      },
    });
    return relocate({
      ...input,
      assertCurrent: () => {
        assertWrite();
        assertLink();
        input.assertCurrent();
      },
    });
  };

  return {
    relocate(input) {
      const work = run(input);
      const settled = work.then(() => undefined, () => undefined);
      running.add(settled);
      void settled.then(() => running.delete(settled));
      return work;
    },
    async close() {
      lifetime.abort(new Error('Native history relocation closed'));
      await Promise.all(running);
    },
  };
}
