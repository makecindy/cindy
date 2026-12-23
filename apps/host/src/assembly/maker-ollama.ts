import { createLocalModelService } from '../../../desktop/src/main/local-model-runtime/service.js';
import { localGpuMemory } from '../../../desktop/src/main/local-model-runtime/localHostGpu.js';
import { getActiveLocalModelCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createOllamaWindowCore } from '../agent/wave4/ollamaWindowCore.js';
import { hostOutbound } from '../outbound.mjs';
import type { HostFamilyAssembly } from './context.js';
import type { SharedWiringServices } from './wiring/services.js';

type ModelOwner = ReturnType<typeof createOllamaWindowCore>;
type Services = Pick<SharedWiringServices, 'captureDocument' | 'taskWriteAdmission' | 'profileDir'>;
type Ports = Services & Pick<Parameters<typeof createOllamaWindowCore>[0], 'hasActiveTurn' | 'refreshCatalog' | 'broadcastChanged'> & {
  createService?: typeof createLocalModelService;
};

export function createHostOllamaOwner(ports: Ports) {
  const service = (ports.createService ?? createLocalModelService)({
    userDataDir: ports.profileDir, getLocalCatalog: getActiveLocalModelCatalog,
    gpuMemory: () => localGpuMemory(),
    installTransport: verify => ({
      fetchImpl: (url, init) => hostOutbound.outboundFetch(url, init, verify),
      request: async (url, init) => ({ response: await hostOutbound.outboundFetch(url, init, verify) }),
    }),
  });
  return createOllamaWindowCore({ ...ports, service, admission: ports.taskWriteAdmission });
}

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly ollamaOwner: () => ModelOwner | null;
  }
}

export const ollamaFamily = {
  family: 'maker-ollama',
  ports: { ollamaOwner: 'lazy' },
  resultFields: {},
  bind(ctx) {
    function action(key: Parameters<ModelOwner['handle']>[0]) {
      return ((args, request) => {
        const owner = ctx.ollamaOwner();
        if (!owner) throwIpcError('PRECONDITION_FAILED', 'LOCAL_OLLAMA_NOT_READY');
        return owner.handle(key, args, request);
      }) satisfies import('../ipc-bindings/index.js').HostIpcBinding;
    }
    return {
      'maker:local-model:status': action('status'),
      'maker:local-model:start': action('start'),
      'maker:local-model:list': action('list'),
      'maker:local-model:ensure': action('ensure'),
      'maker:local-model:pull': action('pull'),
      'maker:local-model:delete': action('delete'),
      'maker:local-model:abort': action('abort'),
      'maker:local-model:discard-paused': action('discard-paused'),
      'maker:local-model:install': action('install'),
      'maker:local-model:install-abort': action('install-abort'),
    };
  },
} satisfies HostFamilyAssembly;
