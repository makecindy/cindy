import type { ComposerDraftAttachment, ComposerDraftRecord, ComposerDraftListResult, ComposerDraftMutateResult } from '@cindy/device-link';
import { COMPOSER_DRAFT_CHANGED_CHANNEL } from '@cindy/device-link';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4SessionRecords } from './wiring/wave4-session-records.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureComposerDraft?: ReturnType<typeof wireWave4SessionRecords>['captureComposerDraft'];
  }
}

const draftFields = {
  sessionKey: 'required', text: 'required', richDoc: 'optional', richDocText: 'optional', attachments: 'required',
  revision: 'required', updatedAt: 'required', sourceDeviceId: 'optional',
} satisfies ResultFields<ComposerDraftRecord>;
const attachmentFields = {
  id: 'required', name: 'required', mimeType: 'required', size: 'required', ext: 'required', category: 'required',
  mediaUrl: 'optional', stagedPath: 'optional', originalName: 'optional', addedAt: 'required', sourceDeviceId: 'optional',
} satisfies ResultFields<ComposerDraftAttachment>;

export const wave4SessionRecords = {
  family: 'wave4-session-records',
  ports: { captureComposerDraft: 'lazy' },
  resultFields: {
    'maker:composer-draft:list': {
      result: { drafts: 'required', revision: 'required', clearedBySessionKey: 'optional' } satisfies ResultFields<ComposerDraftListResult>,
      'result.drafts[]': draftFields, 'result.drafts[].attachments[]': attachmentFields,
    },
    'maker:composer-draft:mutate': {
      result: {
        applied: 'required', draft: 'required', revision: 'required', clearedAt: 'optional', attachment: 'optional',
      } satisfies ResultFields<ComposerDraftMutateResult>,
      'result.draft': draftFields, 'result.draft.attachments[]': attachmentFields, 'result.attachment': attachmentFields,
    },
  },
  nativeOwnerPushChannels: [COMPOSER_DRAFT_CHANGED_CHANNEL],
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {};
    for (const { channel } of HOST_IPC_FAMILIES['wave4-session-records']) {
      bindings[channel] = (args, request) => {
        const execute = ctx.captureComposerDraft?.(request, channel);
        if (!execute) throwIpcError('PRECONDITION_FAILED', 'Original draft writer unavailable');
        return execute(args);
      };
    }
    return bindings;
  },
} satisfies HostFamilyAssembly;
