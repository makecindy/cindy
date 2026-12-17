import type { GhostEventRemoteUsageData, GhostRemoteToolApprovalData } from '../../shared/ghost.js';
import type { RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import type { Logger } from '../logger.js';
import type { RemotePluginPort } from '../remote-agent/controller/pluginController.js';
import { RuntimePluginControlError, type createRuntimePluginControl } from './runtimeControl.js';
import type { GhostSubscriptionGateway } from './subscriptionGateway.js';

const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'] as const;

export function createRemotePluginPort(deps: {
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  control(): Pick<ReturnType<typeof createRuntimePluginControl>, 'run'>;
  gateway(): Pick<GhostSubscriptionGateway, 'preparePublish'>;
  isEligibleSession(sessionId: string): Promise<boolean>;
  log: Pick<Logger, 'warn' | 'info'>;
}): Required<RemotePluginPort> {
  return {
    usage(sessionId, agent, reported) {
      const usage: GhostEventRemoteUsageData['usage'] = {};
      for (const field of USAGE_FIELDS) {
        const count = reported[field];
        if (typeof count === 'number' && Number.isFinite(count) && count >= 0) usage[field] = count;
      }
      if (!Object.keys(usage).length) return;
      void (async () => {
        const publish = await deps.gateway().preparePublish('turn');
        if (!publish || !await deps.isEligibleSession(sessionId)) return;
        publish('did-remote-usage', { sessionId, agent, usage });
      })().catch(() => deps.log.warn('remote plugin usage delivery failed', { sessionId }));
    },
    async review(sessionId, agent, toolName, requestId, signal) {
      if (signal.aborted || !deps.readSettings(sessionId)?.['will-tool-call']?.length) return 'continue';
      try {
        await deps.control().run<GhostRemoteToolApprovalData>('will-tool-call', sessionId,
          async () => ({ sessionId, remoteApproval: true, phase: 'call', agent, toolName, requestId }),
          async (result) => {
            if (result.action !== 'tool') return;
            const { decision, reason, ...changes } = result.tool;
            if (Object.keys(changes).length) throw new Error('Remote tool approval hooks cannot change a call');
            if (decision === 'deny') throw new RuntimePluginControlError('block', result.ghostId, false, reason);
          }, signal, undefined, undefined, { cancelDispatch: true });
        return 'continue';
      } catch (error) {
        if (signal.aborted) return 'continue';
        if (error instanceof RuntimePluginControlError) {
          if (error.failure && error.reason === 'selection-changed') return 'continue';
          if (error.action === 'block') {
            deps.log.info('remote tool approval denied by plugin', { sessionId, pluginId: error.pluginId, failure: error.failure });
            return 'deny';
          }
          return 'continue';
        }
        deps.log.warn('remote tool approval review failed', { sessionId });
        return 'continue';
      }
    },
  };
}
