import { createDownloader } from '../../../desktop/src/main/downloader/service.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createLlamaCppWindowCore } from '../agent/wave4/llamaCppWindowCore.js';
import { hostOutbound } from '../outbound.mjs';
import type { HostFamilyAssembly } from './context.js';
import { createHostLlamaCppRuntime } from './llama-cpp.js';
import type { SharedWiringServices } from './wiring/services.js';

type ModelOwner = ReturnType<typeof createLlamaCppWindowCore>;
type Services = Pick<SharedWiringServices, 'captureDocument' | 'taskWriteAdmission' | 'profileDir'>;
type RuntimePorts = Parameters<typeof createHostLlamaCppRuntime>[0];
type Ports = Services & Pick<RuntimePorts, 'hasActiveTurn' | 'refreshCatalog' | 'broadcastChanged' | 'createService'> & {
  downloads?: Parameters<typeof createLlamaCppWindowCore>[0]['downloads'];
};

export function createHostLlamaCppOwner(ports: Ports) {
  const transfer = createDownloader();
  const admission = ports.taskWriteAdmission;
  const runtime = createHostLlamaCppRuntime({ ...ports, admission });
  return createLlamaCppWindowCore({
    runtime, admission, profileDir: ports.profileDir, hasActiveTurn: ports.hasActiveTurn,
    captureDocument: ctx => ports.captureDocument(ctx),
    downloads: ports.downloads ?? (verify => ({
      fetch: (url, init) => hostOutbound.outboundFetch(url, init, verify),
      transfer,
    })),
  });
}

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly llamaCppOwner: () => ModelOwner | null;
  }
}

export const llamaCppWindowFamily = {
  family: 'maker-llamacpp',
  ports: { llamaCppOwner: 'lazy' },
  resultFields: {},
  bind(ctx) {
    function action(key: keyof ModelOwner['handlers']) {
      return ((args, request) => {
        const owner = ctx.llamaCppOwner();
        if (!owner) throwIpcError('PRECONDITION_FAILED', 'LOCAL_LLAMACPP_NOT_READY');
        return owner.handlers[key](args, request);
      }) satisfies import('../ipc-bindings/index.js').HostIpcBinding;
    }
    return {
      'maker:llamacpp:status': action('maker:llamacpp:status'),
      'maker:llamacpp:ensure': action('maker:llamacpp:ensure'),
      'maker:llamacpp:start': action('maker:llamacpp:start'),
      'maker:llamacpp:stop': action('maker:llamacpp:stop'),
      'maker:llamacpp:cancel': action('maker:llamacpp:cancel'),
      'maker:llamacpp:install': action('maker:llamacpp:install'),
      'maker:llamacpp:download': action('maker:llamacpp:download'),
    };
  },
} satisfies HostFamilyAssembly;
