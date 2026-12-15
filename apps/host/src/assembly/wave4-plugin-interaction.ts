import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4PluginInteraction } from './wiring/wave4-plugin-interaction.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureLibraryOverview?: ReturnType<typeof wireWave4PluginInteraction>['captureLibraryOverview'];
  }
}

export const wave4PluginInteraction = {
  family: 'wave4-plugin-interaction',
  ports: { captureLibraryOverview: 'lazy' },
  resultFields: {
    'ghosts:library-overview': {
      result: { supported: 'required', state: 'required', reason: 'required', location: 'required',
        customCandidate: 'required', usedBytes: 'required', fileCount: 'required', diskFreeBytes: 'required',
        softLimitBytes: 'required', softLimitExceeded: 'required', orphaned: 'required',
        legacyLibrary: 'required', legacyLibraryInUse: 'required' },
      'result.legacyLibrary': { usedBytes: 'required', fileCount: 'required', provenance: 'required' },
    },
  },
  bind: ctx => ({
    'ghosts:library-overview': (args, request) => {
      const read = ctx.captureLibraryOverview?.(request);
      if (!read) throwIpcError('PRECONDITION_FAILED', 'Original plugin library unavailable');
      return read(args);
    },
  }),
} satisfies HostFamilyAssembly;
