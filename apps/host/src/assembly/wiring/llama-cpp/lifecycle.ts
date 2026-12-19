import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostManagedModelPreflight } from '../../../agent/pi-native-providers.js';
import { createHostLlamaCppOwner } from '../../maker-llamacpp.js';
import type { SharedWiringServices } from '../services.js';

type Services = Pick<SharedWiringServices, 'profileDir' | 'captureDocument' | 'taskWriteAdmission'> & {
  inputQueue: SharedWiringServices['inputQueue'];
  providerConfig: { list(input: { assertWritable(): void }): Promise<unknown> } | null;
  hostProviderSettings: { broadcastProviderChanged(): void };
};
type Adapters = Pick<Parameters<typeof createHostLlamaCppOwner>[0], 'downloads' | 'createService'>;

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'LOCAL_LLAMACPP_NOT_READY');
}

export function wireLlamaCppLifecycle(read: () => Services, adapters: Adapters = {}) {
  type Owner = ReturnType<typeof createHostLlamaCppOwner>;
  let owner: Owner | null = null;
  let closing: Promise<void> | undefined;
  const current = () => closing ? null : owner;
  const preflight: HostManagedModelPreflight = input => (current() ?? unavailable()).preflight(input);

  function start() {
    if (owner || closing) unavailable();
    const services = read();
    const config = services.providerConfig ?? unavailable();
    const { taskWriteAdmission, inputQueue, profileDir } = services;
    const model = createHostLlamaCppOwner({
      ...adapters, profileDir, taskWriteAdmission,
      captureDocument: ctx => current() === model && config === services.providerConfig ? services.captureDocument(ctx) : null,
      hasActiveTurn: () => inputQueue.hasRunningTurns(),
      refreshCatalog: assertWritable => {
        if (current() !== model || config !== services.providerConfig) unavailable();
        return config.list({ assertWritable });
      },
      broadcastChanged: () => {
        if (current() !== model || config !== services.providerConfig) unavailable();
        services.hostProviderSettings.broadcastProviderChanged();
      },
    });
    owner = model;
    return {
      onExecutorAttach: (identity: Parameters<Owner['onExecutorAttach']>[0]) =>
        current() === model ? model.onExecutorAttach(identity) : () => {},
    };
  }

  function close(): Promise<void> {
    if (closing) return closing;
    if (!owner) return Promise.resolve();
    const previous = owner;
    closing = previous.close().then(() => { owner = null; }).finally(() => { closing = undefined; });
    return closing;
  }
  return {
    current, start, close, preflight,
    forGraph: () => (current() ?? unavailable()).preflight,
    drain: () => closing ?? owner?.hold(),
  };
}
