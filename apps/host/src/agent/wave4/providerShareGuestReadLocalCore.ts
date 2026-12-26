import {
  createProviderShareGuestReads,
  isProviderShareGuestReadAction,
  parseProviderShareGuestReadCommand,
  type ProviderShareGuestInvoke,
  type ProviderShareGuestReadCommand,
} from '../../../../desktop/src/main/device-link/providerShareGuestReadCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostReceivedShareAccess } from './providerShareAccessCore.js';

type Prepared = { result: unknown } | { commit(check: () => void): Promise<unknown> };

export interface ProviderShareGuestReadLocalPort {
  readonly registration: DocumentRegistration;
  assertCurrent(): void;
  prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<Prepared>;
}

export type ProviderShareGuestReadLocal = (registration: DocumentRegistration, action: string) => ProviderShareGuestReadLocalPort | undefined;

export interface ProviderShareGuestReadLocalSources {
  receivedShares(): HostReceivedShareAccess | null;
  invokeShare?(): ProviderShareGuestInvoke | null;
  writable(): void;
  assertCurrent(): void;
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createProviderShareGuestReadLocal(sources: ProviderShareGuestReadLocalSources): ProviderShareGuestReadLocal {
  function reads(received: HostReceivedShareAccess, guard: () => void) {
    const requests = received.requests(), reads = received.reads();
    return createProviderShareGuestReads({
      running: () => received.state() === 'confirmed',
      findReceivedShare: shareId => { guard(); return requests.find(shareId); },
      accessEpoch: shareId => received.accessEpoch(shareId),
      invoke: () => sources.invokeShare?.() ?? null,
      received: () => received.list(),
      refresh: reason => requests.refresh(reason),
      snapshot: recovery => received.snapshot(recovery),
      changeSequence: () => reads.changeSequence(),
      resolveWhenReady: (agentDeviceId, options) => {
        guard();
        sources.writable();
        return reads.resolveWhenReady(agentDeviceId, options);
      },
    });
  }

  function run(command: ProviderShareGuestReadCommand, guard: () => void) {
    const received = sources.receivedShares() ?? unavailable('Received provider shares are unavailable on this computer');
    return reads(received, guard).execute(command, guard);
  }

  return (registration, action) => {
    if (!isProviderShareGuestReadAction(action)) return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw, scope): Promise<Prepared> {
        if (raw.action !== action) throwIpcError('INVALID_PARAMS', 'Unknown command');
        scope.assertCurrent();
        const command = parseProviderShareGuestReadCommand(raw);
        if (command.action === 'retry-model-catalog') {
          sources.writable();
          return { async commit(check) { check(); return run(command, check); } };
        }
        const read = () => scope.assertCurrent();
        const result = await run(command, read);
        scope.assertCurrent();
        return { result };
      },
    };
  };
}
