import {
  HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint, type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import type { createHostIpcRoute } from '../ipc-route.mjs';
import type { LearnEventPayload, LearnFileChange, LearnProposalDiff, LearnRunPublic, LearnStartRequest } from '../../../desktop/src/shared/learnTypes.js';
import type { ToolLoopErrorDetails } from '@cindy/maker-shared/tool-loop-error';
import type { ApplyProposalResult } from '../../../desktop/src/main/learn-host/apply.js';
import { createLogger, maskPath } from '../../../desktop/src/main/logger.js';
import type { getNewTaskDraftSelection } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import type { createInputQueue } from '../agent/input-queue.mjs';
import { createHostLearnRuntime, type HostLearnRuntimeDeps } from '../agent/learn-runtime.js';
import type { LearnPorts } from '../agent/learn-ports.js';
import type { createProviderCatalog } from '../agent/providers.mjs';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

type ProviderCatalog = ReturnType<typeof createProviderCatalog>;

export type HostLearnAssemblyPorts = Pick<HostLearnRuntimeDeps,
  'getDatabase' | 'readOwnerStamp' | 'isOwnerBoundaryPending' | 'profileHoldGeneration' |
  'maker' | 'isReady' | 'isEnabled'> & Pick<LearnPorts,
  'market' | 'pendingHandoff' | 'insertMessage' | 'recoverInstalls' | 'admitPluginEngine'> & {
  inputQueue: ReturnType<typeof createInputQueue> | HostLearnRuntimeDeps['input'];
  listProviders(options: Parameters<ProviderCatalog>[0]): Promise<Pick<Awaited<ReturnType<ProviderCatalog>>, 'providers'>>;
  readGateway(): NonNullable<Parameters<ProviderCatalog>[0]>['gateway'];
  readOwnerScopeKey(): string;
  readDraft: typeof getNewTaskDraftSelection;
  sessions: {
    emitSessionCreated(id: string): void;
    notifyPluginSessionCreated(input: { sessionId: string; workdir: string }): void;
  };
  broadcastWindow(channel: 'learn:event', payload: LearnEventPayload, owner: HostIpcOwnerStamp): void;
};

const runtimes = new WeakMap<HostAssemblyContext, ReturnType<typeof createHostLearnRuntime>>();

export function learnRuntimeFor(ctx: HostAssemblyContext) {
  const existing = runtimes.get(ctx);
  if (existing) return existing;
  const ports = ctx.learn;
  if (!ports) throwIpcError('PRECONDITION_FAILED', 'Learn runtime is unavailable');
  const { inputQueue, getDatabase, readOwnerStamp, isOwnerBoundaryPending, profileHoldGeneration, maker, isReady, isEnabled } = ports;
  const runtime = createHostLearnRuntime({
    profileDir: ctx.profileDir, assertWritable: ctx.assertWritable,
    getDatabase, readOwnerStamp, isOwnerBoundaryPending, profileHoldGeneration, maker, isReady, isEnabled,
    input: {
      withLearnTurn: inputQueue.withLearnTurn,
      drainLearnTurn: inputQueue.drainLearnTurn,
      learnRevisionActive: inputQueue.learnRevisionActive,
      learnRevisionSettled: inputQueue.learnRevisionSettled,
      discardLearnRevision: inputQueue.discardLearnRevision,
      profileRouteStartupSignal: inputQueue.profileRouteStartupSignal,
    },
    ports: {
      listProviders: async () => (await ports.listProviders({ gateway: ports.readGateway(), ownerId: ctx.ownerId() })).providers,
      draft: agent => ports.readDraft(ports.readOwnerScopeKey(), agent),
      admitPluginEngine: ports.admitPluginEngine,
      market: ports.market,
      pendingHandoff: ports.pendingHandoff,
      insertMessage: ports.insertMessage,
      sessionCreated(id, workDir) {
        ports.sessions.emitSessionCreated(id);
        ports.sessions.notifyPluginSessionCreated({ sessionId: id, workdir: workDir });
      },
      getAppLocale: () => Intl.DateTimeFormat().resolvedOptions().locale,
      recoverInstalls: ports.recoverInstalls,
    },
    log: createLogger('learn-host'), maskPath,
    publish(payload, ownerStamp) {
      ctx.publish({ type: 'plugin_push', channel: 'learn:event', payload, ownerStamp });
      ports.broadcastWindow('learn:event', payload, ownerStamp);
    },
  });
  runtimes.set(ctx, runtime);
  return runtime;
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly learn?: HostLearnAssemblyPorts; }
}

export const learnAssembly = {
  ports: { learn: 'lazy' },
  family: 'learn',
  nativeOwnerPushChannels: ['learn:event'],
  replyChannels: ['learn:start', 'learn:list-runs', 'learn:get-proposal-diff', 'learn:apply', 'learn:discard', 'learn:cancel'],
  replyScope: ctx => captureReplyIdentity(() => ctx.learn?.getDatabase()),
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
      'result.runs[].toolLoop': { kind: 'required', count: 'required' } satisfies ResultFields<Pick<ToolLoopErrorDetails, 'kind' | 'count'>>,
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
    const learn = () => learnRuntimeFor(ctx);
    const runId = (input: unknown) => input as { runId: string };
    return {
      'learn:start': ([input], call) => learn().operations(call).start(input as LearnStartRequest),
      'learn:list-runs': async (_, call) => {
        const result = await learn().operations(call).listRuns();
        // Older clients require the original fingerprint and reject extra result fields.
        const runs = result.runs.map(run => run.toolLoop
          ? { ...run, toolLoop: { kind: run.toolLoop.kind, count: run.toolLoop.count } }
          : run);
        return { ...result, runs };
      },
      'learn:get-proposal-diff': ([input], call) => learn().operations(call).getProposalDiff(runId(input)),
      'learn:apply': ([input], call) => learn().operations(call).apply(runId(input)),
      'learn:discard': ([input], call) => learn().operations(call).discard(runId(input)),
      'learn:cancel': ([input], call) => learn().operations(call).cancel(runId(input)),
    };
  },
} satisfies HostFamilyAssembly;

export type LearnCall = Pick<HostIpcHandlerContext, 'owner' | 'signal' | 'assertCallerAuthorized'>;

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
  const finalizeReply = await response.prepareReply?.();
  const reply = finalizeReply ? finalizeReply() : response;
  if (!reply.body.ok) throw new Error(`[${reply.body.error.code}] ${reply.body.error.message}`);
  return reply.body.result;
}
