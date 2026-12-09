import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { listInterruptedAwaitingAnswer } from '../../../desktop/src/main/localDb/interruptedResumeCandidates.js';
import { projectSessionBatch, readSessionBatch, resolveSessionReferences } from '../../../desktop/src/main/localDb/sessionBatchReads.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { InterruptedAwaitingAnswer } from '../../../desktop/src/shared/interruptedTurn.js';
import type { ContextWindowSession } from '../../../desktop/src/shared/sessionContextWindow.js';
import type { SessionReference } from '../../../desktop/src/shared/sessionReference.js';
import type { StartupResumeSummary } from '../agent/startupResumeCore.js';
import type { HostIpcBinding, ResultFields } from './index.js';

export interface HostSessionReadPorts {
  readonly startupResumeSummary: () => Promise<StartupResumeSummary>;
  readonly resolveContextWindow: (session: ContextWindowSession) => number | null;
}

export const SESSION_READ_CHANNELS = [
  'local-db:sessions:get-many', 'local-db:sessions:resolve-references', 'local-db:sessions:startup-auto-resume-summary',
  'local-db:sessions:interrupted-awaiting-answer',
] as const;

function ownerClient(ctx: HostIpcHandlerContext) {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || snapshot.userId !== ctx.owner.dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'The session database is not ready');
  }
  ctx.registerReplyCheck?.(() => getCurrentDbClientSnapshot() === snapshot);
  return snapshot.client;
}

const unique = (value: unknown) => [...new Set(value as string[])];

export function createSessionReadBindings(ports: HostSessionReadPorts) {
  return {
    async 'local-db:sessions:get-many'([value], ctx) {
      const ids = unique(value);
      if (!ids.length) return [];
      return projectSessionBatch(await readSessionBatch(ownerClient(ctx).drizzle, ids), ports.resolveContextWindow);
    },
    async 'local-db:sessions:resolve-references'([value], ctx) {
      const ids = unique(value);
      if (!ids.length) return [];
      return resolveSessionReferences(ownerClient(ctx).drizzle, ids);
    },
    'local-db:sessions:interrupted-awaiting-answer': (_, ctx) => listInterruptedAwaitingAnswer(ownerClient(ctx)),
    'local-db:sessions:startup-auto-resume-summary': () => ports.startupResumeSummary(),
  } satisfies Record<(typeof SESSION_READ_CHANNELS)[number], HostIpcBinding>;
}

export const SESSION_READS_RESULT_FIELDS = {
  'local-db:sessions:interrupted-awaiting-answer': { 'result[]': {
    sessionId: 'required', askClientId: 'required',
  } satisfies ResultFields<InterruptedAwaitingAnswer> },
  'local-db:sessions:resolve-references': { 'result[]': {
    sessionId: 'required', state: 'required', status: 'optional', title: 'optional', agentKind: 'optional', agentDeviceId: 'optional',
  } satisfies ResultFields<SessionReference> },
  'local-db:sessions:startup-auto-resume-summary': {
    result: { mode: 'required', count: 'required' } satisfies ResultFields<StartupResumeSummary>,
  },
} as const;
