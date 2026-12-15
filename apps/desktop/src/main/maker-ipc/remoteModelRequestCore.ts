import { pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import type { ModelRequestIdentity } from '@cindy/maker-core/tool-lifecycle';
import type { RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import type {
  RemoteModelRequestEnvelope,
  RemoteModelRequestFailureAction,
  RemoteModelRequestVerdict,
} from '../../shared/remoteModelRequest.js';
import type { CompanionPayloadTarget, createRuntimePluginControl } from '../cindy-brain/runtimeControl.js';
import type { ModelRequestPayloadRunInput, ModelRequestPayloadRunResult } from './runtimeModelRequestCore.js';

export type RemoteModelRequestSkipReason = 'peer-too-old' | 'not-permitted' | 'route';

export interface RemoteModelRequestReviewerDeps {
  control(): Pick<ReturnType<typeof createRuntimePluginControl>, 'requestBudget'>;
  runPayload(input: ModelRequestPayloadRunInput): Promise<ModelRequestPayloadRunResult>;
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  readTaskSettings(sessionId: string): RuntimePluginSettings | undefined;
  hasCompanionPayloadPlugins(): boolean;
  readCompanionPayloadTargets(sessionId: string, signal?: AbortSignal): Promise<readonly CompanionPayloadTarget[]>;
  unsupported?(sessionId: string, pluginId: string, reason: RemoteModelRequestSkipReason): void;
}

function remoteRoute(input: {
  providerId: string | null;
  envelope: RemoteModelRequestEnvelope;
}): ModelRequestPayloadRunInput['route'] {
  const { agentKind, request } = input.envelope;
  const model = typeof request.model === 'string' ? request.model : '';
  if (agentKind !== 'acp') return { agentKind, providerId: input.providerId ?? 'xd', model };
  const harnessId = pluginEngineKeyFromProviderId(input.providerId);
  const providerId = pluginEngineHostProviderIdFromProviderId(input.providerId);
  if (!harnessId || !providerId) throw new Error('Managed task engine route is unavailable');
  return { agentKind, harnessId, providerId, model };
}

export function createRemoteModelRequestReviewer(deps: RemoteModelRequestReviewerDeps) {
  const readCompanions = async (sessionId: string, signal?: AbortSignal): Promise<readonly CompanionPayloadTarget[]> => {
    if (!deps.hasCompanionPayloadPlugins()) return [];
    try { return await deps.readCompanionPayloadTargets(sessionId, signal); }
    catch { return []; }
  };
  const selectedTargets = (sessionId: string, managed: boolean) =>
    (managed ? deps.readTaskSettings : deps.readSettings)(sessionId)?.['will-model-request'] ?? [];

  return {
    async failurePolicy(sessionId: string, signal?: AbortSignal, managed = false): Promise<RemoteModelRequestFailureAction | null> {
      const actions = selectedTargets(sessionId, managed).map(target => target.onFailure);
      if (actions.includes('block')) return 'block';
      if (actions.includes('skip')) return 'skip';
      if (actions.length) return 'allow';
      return (await readCompanions(sessionId, signal)).length ? 'allow' : null;
    },
    async run(input: {
      sessionId: string;
      providerId: string | null;
      envelope: RemoteModelRequestEnvelope;
      signal: AbortSignal;
    }): Promise<RemoteModelRequestVerdict> {
      const { sessionId, envelope, signal } = input;
      const managed = envelope.agentKind === 'acp';
      const deadline = performance.now() + envelope.budgetMs;
      const assertLive = () => {
        signal.throwIfAborted();
        if (performance.now() >= deadline) throw new Error('Remote model request expired');
      };
      const requestBudget = deps.control().requestBudget(envelope.budgetMs);
      let companionRewriteCurrent: (() => Promise<boolean>) | undefined;
      const companionPayloadTargets = await readCompanions(sessionId, signal);
      assertLive();
      const outcome = await deps.runPayload({
        sessionId,
        requestIdentity: { requestId: envelope.requestId as ModelRequestIdentity['requestId'], requestStartedAt: envelope.requestStartedAt },
        route: remoteRoute(input),
        request: envelope.request,
        preRetained: envelope.retained,
        companionPayloadTargets,
        explicitTaskSelection: managed,
        signal,
        requestBudget,
        onCompanionRewrite: isCurrent => { companionRewriteCurrent = isCurrent; },
      });
      const rewriteCurrent = outcome.kind !== 'transformed' || !companionRewriteCurrent || await companionRewriteCurrent();
      assertLive();
      if (!rewriteCurrent) return { action: 'allow' };
      if (outcome.kind === 'transformed') return { action: 'transform', request: outcome.request };
      if (outcome.kind === 'skip' || outcome.kind === 'block') return { action: outcome.kind, reason: outcome.reason };
      return { action: 'allow' };
    },
    onUnsupported(sessionId: string, reason: RemoteModelRequestSkipReason): void {
      for (const { pluginId } of deps.readSettings(sessionId)?.['will-model-request'] ?? []) {
        deps.unsupported?.(sessionId, pluginId, reason);
      }
    },
  };
}
