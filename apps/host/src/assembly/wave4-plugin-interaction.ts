import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostPluginLibraryChannel } from '../agent/wave4/plugin43/libraryProductionCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4PluginInteraction } from './wiring/wave4-plugin-interaction.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureLibraryOverview?: ReturnType<typeof wireWave4PluginInteraction>['captureLibraryOverview'];
    readonly capturePluginInteraction?: ReturnType<typeof wireWave4PluginInteraction>['capturePluginInteraction'];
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

function shape(required: string, optional = '') {
  const fields: Record<string, 'required' | 'optional'> = {};
  for (const key of required.split(' ').filter(Boolean)) fields[key] = 'required';
  for (const key of optional.split(' ').filter(Boolean)) fields[key] = 'optional';
  return fields;
}

const pendingView = shape('clickId actionId phase', 'label note');

export const wave4PluginInteraction = {
  family: 'wave4-plugin-interaction',
  ports: { captureLibraryOverview: 'lazy', capturePluginInteraction: 'lazy', pluginLibrary: 'lazy' },
  replyChannels,
  replyScope(ctx) {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending()
      && matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
  resultFields: {
    'ghosts:card:action': {
      'result|0': shape('ok'),
      'result|1': shape('ticket inline'),
    },
    'ghosts:card:get-remote': {
      result: shape('card', 'unsupported failed'),
      'result.card': shape('ghostId html height revision externalLinks', 'mailUpload pending'),
      'result.card.pending': pendingView,
    },
    'ghosts:card:pending-snapshot': {
      'result[*]': pendingView,
    },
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
    'ghosts:mail-preview': {
      result: shape('supported', 'message draftCallId error providerId providers'),
      'result.message': shape(
        'accountId messageId from to cc bcc subject date bodyText bodyHtml attachments',
        'participantPhotos conversation conversationUnavailable markReadFailed',
      ),
      'result.message.attachments[]': shape('key filename', 'bytes contentId mimeType previewUrl'),
      'result.message.participantPhotos[]': shape('email url'),
      'result.message.conversation': shape('threadId messages'),
      'result.message.conversation.messages[]': shape('messageId url from date subject snippet'),
      'result.providers[]': shape('id name namespace'),
    },
    'ghosts:start-task:route': {
      'result|0': shape('outcome pluginName route modelName reason'),
      'result|0.route': shape('agentKind model providerId', 'agentDeviceId effort fastMode'),
      'result|1': shape('outcome pluginName why modelName'),
    },
    'maker:answer-plugin-call:v1': {
      'result|0': shape('ok result'),
      'result|1': shape('ok message'),
    },
  },
  bind(ctx) {
    const interaction = (request: Parameters<NonNullable<typeof ctx.capturePluginInteraction>>[0]) => {
      const bound = ctx.capturePluginInteraction?.(request);
      if (!bound) throwIpcError('PRECONDITION_FAILED', 'Original plugin interaction runtime unavailable');
      return bound;
    };
    const bindings: Record<string, HostIpcBinding> = {
      'ghosts:card:action': (args, request) => interaction(request).cardAction(args[0]),
      'ghosts:card:get-remote': (args, request) => interaction(request).cardGetRemote(args),
      'ghosts:card:pending-snapshot': (_args, request) => interaction(request).cardPendingSnapshot(),
      'ghosts:library-overview': (args, request) => {
        const read = ctx.captureLibraryOverview?.(request);
        if (!read) throwIpcError('PRECONDITION_FAILED', 'Original plugin library unavailable');
        return read(args);
      },
      'ghosts:mail-preview': (args, request) => interaction(request).mailPreview(args),
      'ghosts:record-view-activation': (args, request) => interaction(request).recordViewActivation(args[0]),
      'ghosts:start-task:route': (args, request) => interaction(request).startTaskRoute(args[0], args[1]),
      'maker:answer-plugin-call:v1': async (args, request) => {
        if (!request.nativeHostInstance) throwIpcError('PERMISSION_DENIED', 'Original native plugin request required');
        return interaction(request).answerPluginCall(args[0], args[1]);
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
