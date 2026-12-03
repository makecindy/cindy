import { MODEL_REQUEST_CONTROL, resolveAgentCredentialMode, type ModelRequestControl, type SendOptions } from '@cindy/maker-core';
import type { GhostModelRoute, GhostRuntimePointData } from '../../shared/ghost.js';
import type { RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import { createRuntimePluginControl, RuntimePluginControlError, type CompanionPayloadTarget } from '../cindy-brain/runtimeControl.js';
import { createModelRequestPayloadRunner } from './runtimeModelRequestCore.js';
import { prependNoteToWireUserMessage, type HandoffWireMessage } from './agentHandoff.js';
import { pluginMessageText } from '../../shared/pluginMessage.js';

/** Read only the separately captured input; do not parse authored JSON as an envelope. */
export function runtimePluginInputText(message: unknown): string {
  if (typeof message === 'string') return message;
  const content = Array.isArray(message) ? message : (message as { content?: unknown } | null)?.content;
  return typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n') : '';
}

/** Ordinary reference material for normal App sends. */
export function appendRuntimePluginContext(message: HandoffWireMessage, context: string): HandoffWireMessage {
  return context ? prependNoteToWireUserMessage(message, pluginMessageText('', context).trimStart()) : message;
}

export function createTaskRuntimePlugins(deps: {
  control: ReturnType<typeof createRuntimePluginControl>;
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  hasCompanionPayloadPlugins?(): boolean;
  readCompanionPayloadTargets?(sessionId: string, signal?: AbortSignal): Promise<readonly CompanionPayloadTarget[]>;
  readRoute(sessionId: string): Promise<GhostModelRoute>;
  routeAvailable(route: GhostModelRoute): Promise<boolean>;
  applyRoute(sessionId: string, route: GhostModelRoute, assertCurrent: () => void): Promise<void>;
  requestSupported?(sessionId: string, route: GhostModelRoute): boolean | Promise<boolean>;
  changed(sessionId: string, pluginId: string, phase: string): void;
}) {
  return {
    prepare(sessionId: string, message: unknown, signal?: AbortSignal, allowCompanionPayload = false,
      onPreparation?: () => void): Promise<Partial<SendOptions>> | undefined {
      const settings = deps.readSettings(sessionId);
      const checkCompanion = allowCompanionPayload && deps.hasCompanionPayloadPlugins?.() === true;
      if (settings?.['will-model-request']?.length || settings?.['did-tool-result']?.length || settings?.['will-tool-call']?.length) {
        deps.control.warmSession?.(sessionId);
      }
      const ordinaryTargets = settings?.['will-model-request'];
      const ordinaryPreparation = !!(settings?.['will-start-turn']?.length || ordinaryTargets?.length
        || settings?.['will-compose-context']?.length || settings?.['will-search-memory']?.length);
      if (!checkCompanion && !ordinaryPreparation) return undefined;
      if (ordinaryPreparation) {
        onPreparation?.();
        deps.control.beginTurn(sessionId);
      }
      if (!checkCompanion && !settings?.['will-start-turn']?.length && !ordinaryTargets?.length) return Promise.resolve({});
      return (async () => {
        const text = runtimePluginInputText(message);
        const turn = deps.control.run<GhostRuntimePointData>('will-start-turn', sessionId, async () => ({ sessionId,
          route: await deps.readRoute(sessionId), text,
        }), async (result, data, assertCurrent) => {
          if (result.action !== 'route') return;
          if (!await deps.routeAvailable(result.route)) throw new Error('Unavailable model route');
          assertCurrent();
          await deps.applyRoute(sessionId, result.route, assertCurrent);
          deps.changed(sessionId, result.ghostId, 'turn');
          return { ...data, route: result.route };
        }, signal);
        if (turn) await turn;
        const readCompanionTargets = checkCompanion && deps.readCompanionPayloadTargets;
        // Prove canonical ownership before attaching Pi's request callback to a scoped-only send.
        const companionTargets = readCompanionTargets ? await readCompanionTargets(sessionId, signal) : undefined;
        if (!ordinaryTargets?.length && !companionTargets?.length) return {};
        // Scoped optimization is optional even if the runtime profile becomes unavailable.
        const selected = ordinaryTargets?.length
          ? await deps.readRoute(sessionId)
          : await deps.readRoute(sessionId).catch(() => undefined);
        if (!selected || (!ordinaryTargets?.length && selected.agentKind !== 'pi')) return {};
        const supportsPayloadHarness = selected.agentKind === 'pi' || selected.agentKind === 'cc' || selected.agentKind === 'codex';
        // Local Claude Code subscription sessions (`nativeCliAuth`) strip `ANTHROPIC_BASE_URL`
        // and talk directly to Anthropic without passing through the loopback proxy, so
        // `will-model-request` cannot observe or rewrite them.
        const directClaudeSubscription = selected.agentKind === 'cc'
          && resolveAgentCredentialMode({
            agentKind: 'claude-code',
            providerId: selected.providerId,
            model: selected.model,
          }) === 'oauth-bearer';
        let requestSupported = false;
        if (supportsPayloadHarness && !selected.agentDeviceId && !directClaudeSubscription) {
          try {
            requestSupported = await deps.requestSupported?.(sessionId, selected) !== false;
          } catch (error) {
            if (ordinaryTargets?.length) throw error;
          }
        }
        if (!requestSupported) {
          for (const target of ordinaryTargets ?? []) {
            if (target.onFailure !== 'allow' && target.onFailure !== 'skip-optimization') {
              throw new RuntimePluginControlError(target.onFailure, target.pluginId, true, 'unsupported-engine');
            }
          }
          return {};
        }
        // Claude Code and Codex run `will-model-request` (`phase: 'payload'`) inside their
        // local loopback proxies (anthropicCompatProxyHostCore / codex-proxy-host), so no
        // Pi-specific send option is attached here.
        if (selected.agentKind !== 'pi') return {};
        if (!ordinaryPreparation) deps.control.beginTurn(sessionId);
        const payloadRunner = createModelRequestPayloadRunner({
          control: () => deps.control,
          readSettings: deps.readSettings,
          changed: deps.changed,
        });
        let requestBudget: ReturnType<typeof deps.control.requestBudget> | undefined;
        const control: ModelRequestControl = async input => {
          if (input.phase === 'select' || !requestBudget) requestBudget = deps.control.requestBudget();
          const sharedRequestBudget = requestBudget;
          if (input.phase === 'payload') requestBudget = undefined;
          if (input.phase === 'payload') {
            const outcome = await payloadRunner.runPayload({
              sessionId,
              route: { agentKind: 'pi', providerId: input.providerId, model: input.model },
              request: input.request,
              preRetained: input.retained,
              failure: input.failure,
              signal,
              requestBudget: sharedRequestBudget,
              companionPayloadTargets: companionTargets,
              onCompanionDispatch: ordinaryPreparation ? undefined : onPreparation,
            });
            if (outcome.kind === 'skip') return { skip: true as const };
            if (outcome.kind === 'degraded') return { degraded: true as const };
            if (outcome.kind === 'block') {
              throw new RuntimePluginControlError('block', outcome.pluginId, outcome.failure, outcome.reason);
            }
            return { request: outcome.kind === 'transformed' ? outcome.request : input.request };
          }
          if (!ordinaryTargets?.length) return {};
          let changedRoute = false;
          const result = deps.control.run<GhostRuntimePointData>('will-model-request', sessionId, async () => ({ sessionId,
            route: { agentKind: 'pi', providerId: input.providerId, model: input.model },
            phase: input.phase, request: input.request,
          }), async (verdict, data, assertCurrent) => {
            if (verdict.action === 'route') {
              if (verdict.route.agentKind !== 'pi' || verdict.route.agentDeviceId || !await deps.routeAvailable(verdict.route)) {
                throw new Error('Per-request route requires an available local Pi model');
              }
              assertCurrent();
              changedRoute = true;
              deps.changed(sessionId, verdict.ghostId, 'select');
              return { ...data, route: verdict.route };
            }
          }, signal, undefined, sharedRequestBudget, { taskSelectionOnly: true });
          // 选模阶段只问任务显式选择的插件;没有就是无事可做。真正的选择变化由
          // assertCurrent 在飞行中抛出,这里返回 undefined 不代表竞态。
          if (!result) return {};
          let data;
          try { data = await result; }
          catch (error) {
            if (error instanceof RuntimePluginControlError && error.action === 'skip') return { skip: true as const };
            if (error instanceof RuntimePluginControlError && error.action === 'skip-optimization') return { degraded: true as const };
            throw error;
          }
          return changedRoute ? { route: data.route } : {};
        };
        return { [MODEL_REQUEST_CONTROL]: control };
      })();
    },
  };
}
