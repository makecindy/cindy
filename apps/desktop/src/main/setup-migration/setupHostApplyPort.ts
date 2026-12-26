import type { IpcMainInvokeEvent } from 'electron';
import { SETUP_HOST_EXECUTION_IPC, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { SetupHostApplyPort } from './setupWindowCore.js';

type Document = { id: string; signal: AbortSignal };

export function createSetupHostApplyPort(input: {
  instance: string;
  document(sender: IpcMainInvokeEvent['sender']): Document | null | undefined;
  invoke(entry: HostIpcEntry, args: readonly unknown[], document: Document): Promise<unknown>;
}): SetupHostApplyPort {
  return {
    instance: input.instance,
    document: sender => input.document(sender) ?? null,
    call: (document, body) => input.invoke(SETUP_HOST_EXECUTION_IPC, [body], document),
  };
}
