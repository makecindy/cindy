import { createHostOllamaOwner } from '../../maker-ollama.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostManagedModelPreflight } from '../../../agent/pi-native-providers.js';
import { createHostLlamaCppOwner } from '../../maker-llamacpp.js';
import type { SharedWiringServices } from '../services.js';

type Services = Pick<SharedWiringServices, 'profileDir' | 'captureDocument' | 'taskWriteAdmission'> & {
  inputQueue: SharedWiringServices['inputQueue'];
  providerConfig: { list(input: { assertWritable(): void }): Promise<unknown> } | null;
  hostProviderSettings: { broadcastProviderChanged(): void };
};
type Adapters = Pick<Parameters<typeof createHostLlamaCppOwner>[0], 'downloads' | 'createService'> & {
  createOllama?: Parameters<typeof createHostOllamaOwner>[0]['createService'];
};

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'LOCAL_LLAMACPP_NOT_READY');
}

export function wireLlamaCppLifecycle(read: () => Services, adapters: Adapters = {}) {
  type Owner = ReturnType<typeof createHostLlamaCppOwner>;
  let owner: Owner | null = null;
  let closing: Promise<void> | undefined;
  let local: ReturnType<typeof createHostOllamaOwner> | null = null;
  const ollama = () => closing ? null : local;
  const ollamaForGraph = () => {
    const runtime = ollama();
    if (!runtime) throwIpcError('PRECONDITION_FAILED', 'LOCAL_OLLAMA_NOT_READY');
    return runtime.preflight;
  };
  const ollamaPreflight: HostManagedModelPreflight = input => ollamaForGraph()(input);
  const current = () => closing ? null : owner;
  const preflight: HostManagedModelPreflight = input => (current() ?? unavailable()).preflight(input);

  function start() {
    if (owner || closing) unavailable();
    const services = read();
    const config = services.providerConfig ?? unavailable();
    const { taskWriteAdmission, inputQueue, profileDir } = services;
    const shared: Parameters<typeof createHostOllamaOwner>[0] = {
      profileDir, taskWriteAdmission,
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
    };
    const model = createHostLlamaCppOwner({ ...shared, createService: adapters.createService, downloads: adapters.downloads });
    const other = createHostOllamaOwner({ ...shared, createService: adapters.createOllama });
    local = other;
    owner = model;
    return {
      onExecutorAttach: (identity: Parameters<Owner['onExecutorAttach']>[0]) => {
        if (current() !== model) return () => {};
        const detach = model.onExecutorAttach(identity);
        const remove = other.onExecutorAttach(identity);
        return () => { detach(); remove(); };
      },
    };
  }

  function close(): Promise<void> {
    if (closing) return closing;
    if (!owner) return Promise.resolve();
    const previous = owner;
    closing = Promise.all([previous.close(), local?.close()]).then(() => { owner = local = null; }).finally(() => { closing = undefined; });
    return closing;
  }
  return {
    current: Object.assign(current, { ollama }), start, close,
    preflight: Object.assign(preflight, { ollama: ollamaPreflight }), ollama,
    forGraph: () => Object.assign((current() ?? unavailable()).preflight, { ollama: ollamaForGraph() }),
    drain: () => closing ?? Promise.all([owner?.hold(), local?.hold()]).then(() => {}),
  };
}
