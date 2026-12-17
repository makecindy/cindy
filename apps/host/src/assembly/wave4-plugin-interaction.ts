import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostPluginLibraryChannel } from '../agent/wave4/plugin43/libraryProductionCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4PluginInteraction } from './wiring/wave4-plugin-interaction.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureLibraryOverview?: ReturnType<typeof wireWave4PluginInteraction>['captureLibraryOverview'];
    readonly pluginLibrary?: ReturnType<typeof wireWave4PluginInteraction>['pluginLibrary'];
  }
}

const libraryChannels = [
  'ghosts:library-delete',
  'ghosts:library-pick-location',
  'ghosts:library-reattach-legacy',
  'ghosts:library-relocate',
  'ghosts:library-revert-default',
  'ghosts:library-unbind',
] as const satisfies readonly HostPluginLibraryChannel[];

const replyChannels = [
  'ghosts:library-delete',
  'ghosts:library-overview',
  'ghosts:library-pick-location',
  'ghosts:library-reattach-legacy',
  'ghosts:library-relocate',
  'ghosts:library-revert-default',
  'ghosts:library-unbind',
] as const;

const mutateResult = { result: { ok: 'required', message: 'optional' } } as const;
const confirmResult = { result: { ok: 'required', cancelled: 'optional', message: 'optional' } } as const;

export const wave4PluginInteraction = {
  family: 'wave4-plugin-interaction',
  ports: { captureLibraryOverview: 'lazy', pluginLibrary: 'lazy' },
  replyChannels,
  replyScope(ctx) {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending()
      && matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
  resultFields: {
    'ghosts:library-delete': confirmResult,
    'ghosts:library-overview': {
      result: { supported: 'required', state: 'required', reason: 'required', location: 'required',
        customCandidate: 'required', usedBytes: 'required', fileCount: 'required', diskFreeBytes: 'required',
        softLimitBytes: 'required', softLimitExceeded: 'required', orphaned: 'required',
        legacyLibrary: 'required', legacyLibraryInUse: 'required' },
      'result.legacyLibrary': { usedBytes: 'required', fileCount: 'required', provenance: 'required' },
    },
    'ghosts:library-pick-location': {
      result: { ok: 'required', cancelled: 'optional', candidate: 'optional', warnings: 'optional', message: 'optional' },
    },
    'ghosts:library-reattach-legacy': confirmResult,
    'ghosts:library-relocate': mutateResult,
    'ghosts:library-revert-default': mutateResult,
    'ghosts:library-unbind': mutateResult,
  },
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {
      'ghosts:library-overview': (args, request) => {
        const read = ctx.captureLibraryOverview?.(request);
        if (!read) throwIpcError('PRECONDITION_FAILED', 'Original plugin library unavailable');
        return read(args);
      },
    };
    for (const channel of libraryChannels) {
      bindings[channel] = (args, request) => {
        const handlers = ctx.pluginLibrary?.();
        if (!handlers) throwIpcError('PRECONDITION_FAILED', 'Original plugin library unavailable');
        return handlers[channel](args, request);
      };
    }
    return bindings;
  },
} satisfies HostFamilyAssembly;
