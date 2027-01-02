import { MODEL_REQUEST_CONTROL, resolveAgentCredentialMode, type ModelRequestControl, type SendOptions } from '@cindy/maker-core';
import type { GhostModelRoute, GhostRuntimePointData } from '../../shared/ghost.js';
import type { RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import { createRuntimePluginControl, RuntimePluginControlError, type CompanionPayloadTarget } from '../cindy-brain/runtimeControl.js';
import { createModelRequestPayloadRunner, type ModelRequestDiagnosticReason } from './runtimeModelRequestCore.js';
import { attachPiModelRequestContinuation } from './piContinuationModelRequestControl.js';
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

export function createTaskRuntimePlugins(deps: {
  control: ReturnType<typeof createRuntimePluginControl>;
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  readTaskSettings?(sessionId: string): RuntimePluginSettings | undefined;
  hasCompanionPayloadPlugins?(): boolean;
  readCompanionPayloadTargets?(sessionId: string, signal?: AbortSignal): Promise<readonly CompanionPayloadTarget[]>;
  readRoute(sessionId: string): Promise<GhostModelRoute | null>;
  routeAvailable(route: GhostModelRoute): Promise<boolean>;
  applyRoute(sessionId: string, route: GhostModelRoute, assertCurrent: () => void): Promise<void>;
  requestSupported?(sessionId: string, route: GhostModelRoute): boolean | Promise<boolean>;
  managedAcpRequestSupported?(sessionId: string): Promise<boolean>;
  changed(sessionId: string, pluginId: string, phase: string): void;
  skipped?(sessionId: string, pluginId: string, reason: 'unsupported-engine'): void;
  diagnose(stage: 'payload', reason: ModelRequestDiagnosticReason): void;
}) {
  let piPayloadRunner: ReturnType<typeof createModelRequestPayloadRunner> | undefined;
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
        const turn = deps.control.run<GhostRuntimePointData>('will-start-turn', sessionId, async () => {
          const route = await deps.readRoute(sessionId);
          if (!route) throw new Error('Task runtime unavailable');
          return { sessionId, route, text };
        }, async (result, data, assertCurrent) => {
          if (result.action !== 'route') return;
          if (!await deps.routeAvailable(result.route)) throw new Error('Unavailable model route');
          assertCurrent();
          await deps.applyRoute(sessionId, result.route, assertCurrent);
          deps.changed(sessionId, result.ghostId, 'turn');
          return { ...data, route: result.route };
        }, signal);
        if (turn) await turn;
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
        let routeLookupFailed = false;
        const selected = await deps.readRoute(sessionId).catch(async () => {
          routeLookupFailed = true;
          const failure = requiredControlFailure();
          if (failure && !await deps.managedAcpRequestSupported?.(sessionId)) throw failure;
          return undefined;
        });
        if (!selected) {
          if (!routeLookupFailed) {
            const failure = requiredControlFailure();
            if (failure && !await deps.managedAcpRequestSupported?.(sessionId)) throw failure;
            noticeSkippedRequestControl();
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
        const payloadRunner = piPayloadRunner ??= createModelRequestPayloadRunner({
          control: () => deps.control,
          readSettings: deps.readSettings,
          readTaskSettings: deps.readTaskSettings,
          changed: deps.changed,
          diagnose: deps.diagnose,
        });
        let continuationFailed = false;
        let observedRequestModel: string | undefined;
        let observedRequestProviderId: string | undefined;
        let lastSelectRouted = false;
        let requestBudget: ReturnType<typeof deps.control.requestBudget> | undefined;
        const control: ModelRequestControl = async input => {
          if (input.phase === 'select' || !requestBudget) requestBudget = deps.control.requestBudget();
          const sharedRequestBudget = requestBudget;
          if (input.phase === 'payload') requestBudget = undefined;
          if (input.phase === 'payload') {
            if (!lastSelectRouted && observedRequestModel === undefined) {
              observedRequestModel = input.model;
              observedRequestProviderId = input.providerId;
            }
            lastSelectRouted = false;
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
              onPluginFailure: () => { continuationFailed = true; },
            });
            if (outcome.kind === 'skip') { continuationFailed = true; return { skip: true as const }; }
            if (outcome.kind === 'degraded') { continuationFailed = true; return { degraded: true as const }; }
            if (outcome.kind === 'block') {
              continuationFailed = true;
              throw new RuntimePluginControlError('block', outcome.pluginId, outcome.failure, outcome.reason);
            }
            return { request: outcome.kind === 'transformed' ? outcome.request : input.request };
          }
          if (observedRequestModel === undefined) {
            observedRequestModel = input.model;
            observedRequestProviderId = input.providerId;
          }
          lastSelectRouted = false;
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
          }, signal, undefined, sharedRequestBudget, {
            taskSelectionOnly: true,
            onPluginFailure: () => { continuationFailed = true; },
          });
          if (!result) return {};
          let data;
          try { data = await result; }
          catch (error) {
            continuationFailed = true;
            if (error instanceof RuntimePluginControlError && error.action === 'skip') return { skip: true as const };
            if (error instanceof RuntimePluginControlError && error.action === 'skip-optimization') return { degraded: true as const };
            throw error;
          }
          lastSelectRouted = changedRoute;
          return changedRoute ? { route: data.route } : {};
        };
        const explicitTargets = !companionTargets?.length ? deps.readTaskSettings?.(sessionId)?.['will-model-request'] : undefined;
        if (explicitTargets?.length && !selected.agentDeviceId
          && (!deps.control.isOrdinarySession || await deps.control.isOrdinarySession(sessionId))) {
          const ownerCurrent = deps.control.captureOwner?.() ?? (() => true);
          const explicitSnapshot = JSON.stringify(explicitTargets);
          const capturedTokens = new Map<string, string>();
          let approvalsValid = ownerCurrent();
          if (approvalsValid && deps.control.readApprovalToken) {
            for (const target of explicitTargets) {
              const token = deps.control.readApprovalToken('will-model-request', target.pluginId);
              if (!token) { approvalsValid = false; break; }
              capturedTokens.set(target.pluginId, token);
            }
          }
          if (approvalsValid) {
            const initialModel = selected.model;
            const initialProviderId = selected.providerId;
            const canContinueSelection = () => {
              if (continuationFailed || !ownerCurrent()) return false;
              if (JSON.stringify(deps.readTaskSettings?.(sessionId)?.['will-model-request']) !== explicitSnapshot) return false;
              if (deps.control.readApprovalToken) {
                for (const [pluginId, token] of capturedTokens) {
                  if (deps.control.readApprovalToken('will-model-request', pluginId) !== token) return false;
                }
              }
              return true;
            };
            const canContinue = (model: string, providerId?: string | null) => {
              if (!canContinueSelection()) return false;
              if (model !== initialModel) return false;
              if (providerId !== undefined && (providerId ?? 'xd') !== initialProviderId) return false;
              return true;
            };
            const continuationControl: ModelRequestControl = async (input) => {
              if (input.phase !== 'payload') return {};
              if (!canContinueSelection()) return {};
              if (input.model !== (observedRequestModel ?? initialModel)) return {};
              if (input.providerId !== (observedRequestProviderId ?? initialProviderId)) return {};
              let outcome;
              try {
                outcome = await payloadRunner.runPayload({
                  sessionId,
                  requestIdentity: input.requestIdentity,
                  route: { agentKind: 'pi', providerId: input.providerId, model: input.model },
                  request: input.request,
                  preRetained: input.retained,
                  failure: input.failure,
                  requestBudget: deps.control.requestBudget(),
                  explicitTaskSelection: true,
                  onPluginFailure: () => { continuationFailed = true; },
                });
              } catch (error) {
                continuationFailed = true;
                throw error;
              }
              if (outcome.kind === 'skip') { continuationFailed = true; return { skip: true as const }; }
              if (outcome.kind === 'degraded') { continuationFailed = true; return { degraded: true as const }; }
              if (outcome.kind === 'block') {
                continuationFailed = true;
                throw new RuntimePluginControlError('block', outcome.pluginId, outcome.failure, outcome.reason);
              }
              return { request: outcome.kind === 'transformed' ? outcome.request : input.request };
            };
            attachPiModelRequestContinuation(control, { sessionId, canContinue, control: continuationControl });
          }
        }
        return { [MODEL_REQUEST_CONTROL]: control };
      })();
    },
  };
}
