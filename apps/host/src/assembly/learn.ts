import {
  HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint, type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import type { createHostIpcRoute } from '../ipc-route.mjs';
import type { LearnFileChange, LearnProposalDiff, LearnRunPublic, LearnStartRequest } from '../../../desktop/src/shared/learnTypes.js';
import type { ToolLoopErrorDetails } from '@cindy/maker-shared/tool-loop-error';
import type { ApplyProposalResult } from '../../../desktop/src/main/learn-host/apply.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export const learnAssembly: HostFamilyAssembly = {
  family: 'learn',
  replyChannels: ['learn:start', 'learn:list-runs', 'learn:get-proposal-diff', 'learn:apply', 'learn:discard', 'learn:cancel'],
  replyScope: ctx => captureReplyIdentity(() => ctx.learn?.().readReplyDatabase()),
  resultFields: {
    'learn:start': { result: { runId: 'required' } },
    'learn:list-runs': {
      result: { runs: 'required', ready: 'required' },
      'result.runs[]': {
        runId: 'required', status: 'required', sourceKind: 'required', dataOwnerId: 'optional', ownerUserId: 'optional',
        input: 'required', hubSlug: 'optional', hubCatalogScope: 'optional', sessionId: 'optional', originSessionId: 'optional',
        skillName: 'optional', proposalFiles: 'optional', proposalFingerprint: 'optional',
        reviewedProposalFingerprint: 'optional', reviewTargetFingerprint: 'optional', usedSessionEvidence: 'required',
        error: 'optional', errorReason: 'optional', toolLoop: 'optional', assistantText: 'optional',
        redactionWarnings: 'optional', createdAt: 'required', updatedAt: 'required',
      } satisfies ResultFields<LearnRunPublic>,
      'result.runs[].toolLoop': { kind: 'required', count: 'required' } satisfies ResultFields<ToolLoopErrorDetails>,
    },
    'learn:get-proposal-diff': {
      result: {
        targetExists: 'required', targetPath: 'optional', changes: 'required',
      } satisfies ResultFields<LearnProposalDiff>,
      'result.changes[]': {
        path: 'required', kind: 'required', isBinary: 'required', oldContent: 'required',
        newContent: 'required', oldSize: 'required', newSize: 'required',
      } satisfies ResultFields<LearnFileChange>,
    },
    'learn:apply': { result: {
      name: 'required', absolutePath: 'required', replacedBackupPath: 'optional',
    } satisfies ResultFields<ApplyProposalResult> },
    'learn:discard': { result: { ok: 'required' } },
    'learn:cancel': { result: { ok: 'required' } },
  },
  bind(ctx) {
    const learn = () => ctx.learn?.() ?? throwIpcError('PRECONDITION_FAILED', 'Learn runtime is unavailable');
    const runId = (input: unknown) => input as { runId: string };
    return {
      'learn:start': ([input], call) => learn().operations(call).start(input as LearnStartRequest),
      'learn:list-runs': (_, call) => learn().operations(call).listRuns(),
      'learn:get-proposal-diff': ([input], call) => learn().operations(call).getProposalDiff(runId(input)),
      'learn:apply': ([input], call) => learn().operations(call).apply(runId(input)),
      'learn:discard': ([input], call) => learn().operations(call).discard(runId(input)),
      'learn:cancel': ([input], call) => learn().operations(call).cancel(runId(input)),
    };
  },
};

export type LearnCall = Pick<HostIpcHandlerContext, 'owner' | 'signal' | 'assertCallerAuthorized'>;

/** Only reached from the Device Link same-account registry after peer admission. */
export async function invokeHostLearnFromDevice(
  route: ReturnType<typeof createHostIpcRoute>, instance: string, owner: HostIpcOwnerStamp,
  channel: string, args: unknown[], assertCallerAuthorized?: () => void,
) {
  const entry = HOST_IPC_FAMILIES.learn.find(item => item.channel === channel);
  if (!entry) throwIpcError('NOT_FOUND', 'Unknown Learn channel');
  const response = await route.handle({
    channel, caller: 'local-api:learn-device-bridge',
    headers: { 'x-cindy-host-instance': instance, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
    body: { args, owner }, assertCallerAuthorized,
  });
  const reply = response.finalizeReply?.() ?? response;
  if (!reply.body.ok) throw new Error(`[${reply.body.error.code}] ${reply.body.error.message}`);
  return reply.body.result;
}

export function isHostLearnEvent(event: { type?: string; channel?: string }): boolean {
  return event.type === 'plugin_push' && event.channel === 'learn:event';
}
