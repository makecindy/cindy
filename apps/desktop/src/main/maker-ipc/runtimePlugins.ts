import { MODEL_REQUEST_CONTROL, resolveAgentCredentialMode, type ModelRequestControl, type SendOptions } from '@cindy/maker-core';
import type { GhostModelRoute, GhostRuntimePointData } from '../../shared/ghost.js';
import type { RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import { createRuntimePluginControl, RuntimePluginControlError, type CompanionPayloadTarget } from '../cindy-brain/runtimeControl.js';
import { createModelRequestPayloadRunner } from './runtimeModelRequestCore.js';
import { prependNoteToWireUserMessage, type HandoffWireMessage } from './agentHandoff.js';
import { pluginMessageText } from '../../shared/pluginMessage.js';

export function runtimePluginInputText(message: unknown): string {
  if (typeof message === 'string') return message;
  const content = Array.isArray(message) ? message : (message as { content?: unknown } | null)?.content;
  return typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n') : '';
}

export function appendRuntimePluginContext(message: HandoffWireMessage, context: string): HandoffWireMessage {
  return context ? prependNoteToWireUserMessage(message, pluginMessageText('', context).trimStart()) : message;
}

export type RuntimePluginSendStage = 'turn' | 'prompt' | 'context';

const INTERNAL_RUNTIME_PLUGIN_REASON_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;

function sanitizeRuntimePluginReasonCode(reason: string): string | undefined {
  const trimmed = reason.trim();
  return INTERNAL_RUNTIME_PLUGIN_REASON_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeRuntimePluginLogReason(reason: string): string | undefined {
  const normalized = reason.replace(/[\r\n\t]+/g, ' ').trim();
  return normalized ? normalized.slice(0, 120) : undefined;
}

export function formatRuntimePluginControlFailureMessage(
  stage: RuntimePluginSendStage,
  error: RuntimePluginControlError,
): string {
  const base = stage === 'prompt'
    ? 'The selected system prompt provider is unavailable.'
    : 'The selected runtime plugin stopped this reply.';
  const reasonCode = sanitizeRuntimePluginReasonCode(error.reason);
  if (reasonCode && (!error.pluginId || error.failure)) {
    return `${base} (${reasonCode})`;
  }
  return base;
}

export function logRuntimePluginSendRejection(
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn?(message: string, fields?: Record<string, unknown>): void;
  },
  sessionId: string,
  stage: RuntimePluginSendStage,
  error: unknown,
): void {
  const write = log.warn ? log.warn.bind(log) : log.info.bind(log);
  if (error instanceof RuntimePluginControlError) {
    const reason = sanitizeRuntimePluginLogReason(error.reason);
    write('runtime plugin stopped send preparation', {
      sessionId,
      stage,
      action: error.action,
      pluginId: error.pluginId || null,
      failure: error.failure,
      ...(reason ? { reason } : {}),
    });
    return;
  }
  const errorMessage = error instanceof Error ? sanitizeRuntimePluginLogReason(error.message) : undefined;
  write('runtime plugin send preparation failed unexpectedly', {
    sessionId,
    stage,
    errorType: error instanceof Error ? error.name : typeof error,
    ...(errorMessage ? { error: errorMessage } : {}),
  });
}

export function createTaskRuntimePlugins(deps: {
  control: ReturnType<typeof createRuntimePluginControl>;
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  hasCompanionPayloadPlugins?(): boolean;
  readCompanionPayloadTargets?(sessionId: string, signal?: AbortSignal): Promise<readonly CompanionPayloadTarget[]>;
  readRoute(sessionId: string): Promise<GhostModelRoute | null>;
  routeAvailable(route: GhostModelRoute): Promise<boolean>;
  applyRoute(sessionId: string, route: GhostModelRoute, assertCurrent: () => void): Promise<void>;
  requestSupported?(sessionId: string, route: GhostModelRoute): boolean | Promise<boolean>;
  managedAcpRequestSupported?(sessionId: string): Promise<boolean>;
  changed(sessionId: string, pluginId: string, phase: string): void;
  skipped?(sessionId: string, pluginId: string, reason: 'unsupported-engine'): void;
  skippedTurn?(sessionId: string, pluginId: string, reason: 'unsupported-engine'): void;
}) {
  return {
    prepare(sessionId: string, message: unknown, signal?: AbortSignal,
      onPreparation?: () => void): Promise<Partial<SendOptions>> | undefined {
      const settings = deps.readSettings(sessionId);
      const checkCompanion = deps.hasCompanionPayloadPlugins?.() === true;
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
        if (settings?.['will-start-turn']?.length) {
          const turnTargets = settings['will-start-turn'];
          const requiredTurnFailure = (reason: 'unsupported-engine' | 'task-unavailable') => {
            for (const { onFailure, pluginId } of deps.readSettings(sessionId)?.['will-start-turn'] ?? []) {
              if (onFailure === 'skip' || onFailure === 'block') {
                return new RuntimePluginControlError(onFailure, pluginId, true, reason);
              }
            }
          };
          let turnRouteLookupFailed = false;
          const turnRoute = await deps.readRoute(sessionId).catch(() => {
            turnRouteLookupFailed = true;
            return null;
          });
          if (signal?.aborted) return {};
          if (!turnRoute) {
            const failure = requiredTurnFailure(turnRouteLookupFailed ? 'task-unavailable' : 'unsupported-engine');
            if (failure) throw failure;
            if (!turnRouteLookupFailed) {
              for (const { pluginId } of turnTargets) deps.skippedTurn?.(sessionId, pluginId, 'unsupported-engine');
            }
          } else {
            const turn = deps.control.run<GhostRuntimePointData>('will-start-turn', sessionId, async () => ({
              sessionId, route: turnRoute, text,
            }), async (result, data, assertCurrent) => {
              if (result.action !== 'route') return;
              if (!await deps.routeAvailable(result.route)) throw new Error('Unavailable model route');
              assertCurrent();
              await deps.applyRoute(sessionId, result.route, assertCurrent);
              deps.changed(sessionId, result.ghostId, 'turn');
              return { ...data, route: result.route };
            }, signal);
            if (turn) await turn;
          }
        }
        const readCompanionTargets = checkCompanion && deps.readCompanionPayloadTargets;
        const companionTargets = readCompanionTargets ? await readCompanionTargets(sessionId, signal) : undefined;
        if (!ordinaryTargets?.length && !companionTargets?.length) return {};
        if (!ordinaryPreparation) deps.control.beginTurn(sessionId);
        const requiredControlFailure = () => {
          for (const { onFailure, pluginId } of deps.readSettings(sessionId)?.['will-model-request'] ?? []) {
            if (onFailure === 'skip' || onFailure === 'block') {
              return new RuntimePluginControlError(onFailure, pluginId, true, 'unsupported-engine');
            }
          }
        };
        const noticeSkippedRequestControl = () => {
          for (const { pluginId } of ordinaryTargets ?? []) deps.skipped?.(sessionId, pluginId, 'unsupported-engine');
        };
        const isManagedAcpRequestSupported = async () =>
          deps.managedAcpRequestSupported ? await deps.managedAcpRequestSupported(sessionId).catch(() => false) : false;
        let routeLookupFailed = false;
        const selected = await deps.readRoute(sessionId).catch(async () => {
          routeLookupFailed = true;
          const failure = requiredControlFailure();
          if (failure && !await isManagedAcpRequestSupported()) throw failure;
          return undefined;
        });
        if (!selected) {
          if (!routeLookupFailed) {
            const failure = requiredControlFailure();
            const managedAcpSupported = (failure || ordinaryTargets?.length) ? await isManagedAcpRequestSupported() : false;
            if (failure && !managedAcpSupported) throw failure;
            if (!managedAcpSupported) noticeSkippedRequestControl();
          }
          return {};
        }
        if (!ordinaryTargets?.length && selected.agentKind !== 'pi') return {};
        const supportsPayloadHarness = selected.agentKind === 'pi' || selected.agentKind === 'cc' || selected.agentKind === 'codex';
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
          } catch { }
        }
        if (!requestSupported) {
          const failure = requiredControlFailure();
          if (failure) throw failure;
          noticeSkippedRequestControl();
          return {};
        }
        if (selected.agentKind !== 'pi') return {};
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
              requestIdentity: input.requestIdentity,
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
