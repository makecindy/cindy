import type { ComposerDraftAttachment, ComposerDraftRecord, ComposerDraftListResult, ComposerDraftMutateResult } from '@cindy/device-link';
import { COMPOSER_DRAFT_CHANGED_CHANNEL } from '@cindy/device-link';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  SESSION_IMPORT_PROGRESS_CHANNEL, type ImportJobView, type ImportScanResult, type OriginalSessionList, type OriginalSessionOpening,
} from '../../../desktop/src/shared/sessionImport.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4SessionRecords } from './wiring/wave4-session-records.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureSessionRecord?: ReturnType<typeof wireWave4SessionRecords>['captureSessionRecord'];
  }
}

const draftFields = {
  sessionKey: 'required', text: 'required', richDoc: 'optional', richDocText: 'optional', attachments: 'required',
  revision: 'required', updatedAt: 'required', sourceDeviceId: 'optional',
} satisfies ResultFields<ComposerDraftRecord>;
const attachmentFields = {
  id: 'required', name: 'required', mimeType: 'required', size: 'required', ext: 'required', category: 'required',
  mediaUrl: 'optional', stagedPath: 'optional', originalName: 'optional', cacheUrlShared: 'optional',
  stagedPathShared: 'optional', annotationStrokes: 'optional', annotationImageSize: 'optional',
  addedAt: 'required', sourceDeviceId: 'optional',
} satisfies ResultFields<ComposerDraftAttachment>;

const jobFields = {
  result: {
    requestId: 'required', status: 'required', items: 'required', startedAt: 'required', finishedAt: 'required',
  } satisfies ResultFields<ImportJobView>,
  'result.items[]': {
    key: 'required', source: 'required', title: 'required', status: 'required', step: 'required', messagesWritten: 'required',
    mode: 'required', harness: 'required', harnessLabel: 'optional', issue: 'required', sessionId: 'required',
  } satisfies ResultFields<ImportJobView['items'][number]>,
};

export const wave4SessionRecords = {
  family: 'wave4-session-records',
  ports: { captureSessionRecord: 'lazy' },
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
    'local-db:session-import:relocate': { result: { ok: 'required' } },
    'local-db:session-import:list-original': {
      result: {
        listable: 'required', canContinue: 'required', sessions: 'required', truncated: 'required', issue: 'required',
      } satisfies ResultFields<OriginalSessionList>,
      'result.sessions[]': {
        id: 'required', title: 'required', cwd: 'required', updatedAt: 'required', taskId: 'required', copied: 'required',
      } satisfies ResultFields<OriginalSessionList['sessions'][number]>,
    },
    'local-db:session-import:open-original': {
      result: {
        taskId: 'required', history: 'required', issue: 'required',
      } satisfies ResultFields<OriginalSessionOpening>,
    },
    'local-db:session-import:start': jobFields,
    'local-db:session-import:status': jobFields,
    'local-db:session-import:scan': {
      result: {
        candidates: 'required', hiddenCounts: 'required', sources: 'required', sourceErrors: 'required', scannedAt: 'required',
      } satisfies ResultFields<ImportScanResult>,
      'result.candidates[]': {
        key: 'required', source: 'required', id: 'required', title: 'required', cwd: 'required', groupKey: 'required',
        groupName: 'required', groupPath: 'required', dialogue: 'required', updatedAt: 'required', archived: 'required',
        sizeBytes: 'required', missingDir: 'required', hidden: 'required', unsupportedVersion: 'required',
      } satisfies ResultFields<ImportScanResult['candidates'][number]>,
      'result.hiddenCounts': {
        cindy: 'required', temp: 'required', internal: 'required', imported: 'required',
      } satisfies ResultFields<ImportScanResult['hiddenCounts']>,
      'result.sources[]': { id: 'required', label: 'required', count: 'required' } satisfies ResultFields<ImportScanResult['sources'][number]>,
      'result.sourceErrors[]': { id: 'required', message: 'required' } satisfies ResultFields<ImportScanResult['sourceErrors'][number]>,
    },
  },
  nativeOwnerPushChannels: [COMPOSER_DRAFT_CHANGED_CHANNEL, SESSION_IMPORT_PROGRESS_CHANNEL],
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {};
    for (const { channel } of HOST_IPC_FAMILIES['wave4-session-records']) {
      bindings[channel] = (args, request) => {
        const execute = ctx.captureSessionRecord?.(request, channel);
        if (!execute) throwIpcError('PRECONDITION_FAILED', 'Original session record writer unavailable');
        return execute(channel.startsWith('local-db:session-import:') ? args[0] : args);
      };
    }
    return bindings;
  },
} satisfies HostFamilyAssembly;
