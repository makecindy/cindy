import type { LlamaCppFile } from '../../../desktop/src/shared/llamaCpp.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4Credentials } from './wiring/wave4-credentials.js';

type Source = ReturnType<typeof wireWave4Credentials>;

declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

const lsp = 'maker:lsp-mode:set';
const files = 'maker:llamacpp:files';

export const wave4CredentialsFamily = {
  family: 'wave4-credentials',
  ports: { captureCredentialsRequest: 'lazy', setLspMode: 'lazy' },
  resultFields: {
    [lsp]: { result: { effective: 'required' } },
    [files]: { 'result[]': { name: 'required', size: 'required' } satisfies ResultFields<LlamaCppFile> },
  },
  bind(ctx) {
    return {
      [files]: (args, req) => {
        const list = ctx.captureCredentialsRequest(req)?.operation('credentials', files);
        if (!list) throwIpcError('PRECONDITION_FAILED', 'Repository file listing is unavailable');
        return list(args);
      },
      [lsp]: (args, req) => ctx.setLspMode(req, args[0]),
    };
  },
} satisfies HostFamilyAssembly;
