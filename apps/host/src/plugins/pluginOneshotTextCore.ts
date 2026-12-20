import type { Maker } from '@cindy/maker-core';
import type { AgentKind, Catalog, ModelDisableOverrides, Provider } from '@cindy/model-providers';

import type { CindySlotDeps } from '../../../desktop/src/main/cindy-brain/cindySlot.js';
import type { PluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { UtilityTextRequestOptions } from '../../../desktop/src/main/utility-model/oneShotCandidatesCore.js';
import { resolveOneshotCatalogModel } from '../../../desktop/src/main/utility-model/textOneshotPinOptions.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { ModelGroupCandidate } from '../../../desktop/src/shared/modelGroups.js';
import type { UtilityTextResult } from '../../../desktop/src/shared/utilityTextResult.js';

export type HostPluginOneshotSelection = { providerId?: string; agentKind: AgentKind; model: string };

export interface HostPluginOneshotModelPorts {
  readTaskConfig(ghostId: string): PluginTaskConfig;
  routeCandidates(routeId: string): readonly ModelGroupCandidate[];
  catalog(): Catalog;
  disableOverrides(): ModelDisableOverrides | undefined;
  providerOrder(): readonly string[];
  hasCredential(provider: Provider, agentKind: AgentKind): boolean;
}

export interface HostPluginOneshotAgent {
  maker: Maker;
  requestUtilityText(maker: Maker, prompt: string, options: UtilityTextRequestOptions): Promise<UtilityTextResult>;
}

export interface HostPluginOneshotTextPorts {
  models: HostPluginOneshotModelPorts;
  agent(): HostPluginOneshotAgent | null;
  modelAccess: { ready(): boolean; transient(): boolean };
  inflightLimit(ghostId: string): number | null;
  pendingCallSignal?(ghostId: string, callId: string): AbortSignal | null;
  now?(): number;
  agentPollMs?: number;
  livenessPollMs?: number;
}

export type HostPluginOneshotRefusal = 'account' | 'page';
export type HostPluginOneshotGuard = () => HostPluginOneshotRefusal | null;
/** `signal` is the pipe request's delivery signal; a Desktop handover or runtime close aborts it synchronously. */
export interface HostPluginOneshotRequestScope {
  refused: HostPluginOneshotGuard;
  signal?: AbortSignal;
}

const TIMEOUT_MESSAGE = '快问快答超时,请稍后再试';
const PAGE_UNAVAILABLE_MESSAGE = '插件页面已不可用,本次结果已丢弃';
const AGENT_POLL_MS = 100;
const LIVENESS_POLL_MS = 100;

type SlotOneshotDeps = Required<Pick<CindySlotDeps,
  | 'oneshotText'
  | 'getOneshotModelSelection'
  | 'resolveOneshotModel'
  | 'getInflightLimit'
  | 'isModelAccessReady'
  | 'isModelAccessTransientlyUnavailable'
>> & Pick<CindySlotDeps, 'getPendingCallSignal'>;

/** Same choice order as Desktop `getPluginOneshotModelSelection`: model group, then a stored model, else the auxiliary chain. */
export function createHostPluginOneshotModels(ports: HostPluginOneshotModelPorts) {
  const resolve = (model: string, order: readonly string[]) => resolveOneshotCatalogModel(
    ports.catalog(),
    ports.disableOverrides(),
    model,
    order,
    (provider, agentKind) => ports.hasCredential(provider, agentKind),
  );
  return {
    select(ghost: InstalledGhost | null, ghostId: string): HostPluginOneshotSelection | null {
      const config: PluginTaskConfig = ghost && ghost.manifest.showTaskPreferences !== false
        ? ports.readTaskConfig(ghostId) ?? {}
        : {};
      if (config.modelGroup) {
        for (const candidate of ports.routeCandidates(config.modelGroup)) {
          if (candidate.agentKind === 'acp') continue;
          if (candidate.agentKind === 'pi') {
            const resolved = resolve(candidate.model, [candidate.providerId, ...ports.providerOrder()]);
            if (resolved && resolved.providerId === candidate.providerId) return resolved;
            continue;
          }
          return {
            agentKind: candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind,
            model: candidate.model,
            providerId: candidate.providerId,
          };
        }
      }
      if (config.agentKind === 'acp') return null;
      if (!config.model || config.agentDeviceId) return null;
      if (!config.agentKind || config.agentKind === 'pi') {
        const resolved = resolve(
          config.model,
          config.providerId ? [config.providerId, ...ports.providerOrder()] : ports.providerOrder(),
        );
        if (resolved && (!config.providerId || resolved.providerId === config.providerId)) return resolved;
      }
      return {
        agentKind: config.agentKind === 'cc' ? 'claude-code' : (config.agentKind ?? 'codex'),
        model: config.model,
        ...(config.providerId ? { providerId: config.providerId } : {}),
      };
    },
    resolveDeclared(modelId: string) {
      return resolve(modelId, ports.providerOrder());
    },
  };
}

function waitForAgent(
  ports: HostPluginOneshotTextPorts,
  deadline: number,
  refused: HostPluginOneshotGuard,
  signal?: AbortSignal,
): Promise<HostPluginOneshotAgent | null> {
  const now = ports.now ?? (() => performance.now());
  const ready = ports.agent();
  if (ready) return Promise.resolve(ready);
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: HostPluginOneshotAgent | null) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    const poll = () => {
      timer = null;
      const agent = ports.agent();
      if (agent || signal?.aborted || refused() || now() >= deadline) return finish(agent);
      timer = setTimeout(poll, Math.min(ports.agentPollMs ?? AGENT_POLL_MS, Math.max(1, deadline - now())));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    poll();
  });
}

/**
 * Plugin `oneshot_text` on the Host. `captureScope` is called once per request inside the
 * pipe call; its guard reports whether the same account and the same writable page still hold.
 * The model is dispatched at most once, never after the guard fails, and a result that
 * returns after the guard fails is dropped. A call in flight is aborted at once when the pipe
 * delivery signal aborts (Desktop handover, runtime close) and within one poll when the guard
 * fails for another reason (maintenance, retirement), so the pipe drains without waiting for
 * the model and no usage is recorded after Desktop takes the profile.
 */
export function createHostPluginOneshotText(
  ports: HostPluginOneshotTextPorts,
  getGhost: (id: string) => InstalledGhost | null,
  captureScope: () => HostPluginOneshotRequestScope,
): SlotOneshotDeps {
  const models = createHostPluginOneshotModels(ports.models);
  const now = ports.now ?? (() => performance.now());
  const refusalMessage = (refusal: HostPluginOneshotRefusal) =>
    refusal === 'account' ? 'ACCOUNT_CHANGED' : PAGE_UNAVAILABLE_MESSAGE;
  return {
    getOneshotModelSelection: ghostId => models.select(getGhost(ghostId), ghostId),
    resolveOneshotModel: modelId => models.resolveDeclared(modelId),
    getInflightLimit: ghostId => ports.inflightLimit(ghostId),
    isModelAccessReady: () => ports.modelAccess.ready(),
    isModelAccessTransientlyUnavailable: () => ports.modelAccess.transient(),
    ...(ports.pendingCallSignal
      ? { getPendingCallSignal: (ghostId: string, callId: string) => ports.pendingCallSignal!(ghostId, callId) }
      : {}),
    oneshotText: async ({ prompt, maxTokens, timeoutMs, route, signal }) => {
      signal?.throwIfAborted();
      const { refused, signal: delivery } = captureScope();
      const deadline = now() + timeoutMs;
      const agent = await waitForAgent(ports, deadline, refused, signal);
      signal?.throwIfAborted();
      const early = refused();
      if (early) return { ok: false, reason: 'failed', message: refusalMessage(early) };
      if (!agent) return { ok: false, reason: 'timeout', message: TIMEOUT_MESSAGE };
      const remainingMs = Math.floor(deadline - now());
      if (remainingMs <= 0) return { ok: false, reason: 'timeout', message: TIMEOUT_MESSAGE };
      const lifetime = new AbortController();
      const watch = setInterval(() => { if (refused()) lifetime.abort(); }, ports.livenessPollMs ?? LIVENESS_POLL_MS);
      let result: UtilityTextResult;
      try {
        result = await agent.requestUtilityText(agent.maker, prompt, {
          source: 'plugin-text',
          maxTokens,
          timeoutMs: remainingMs,
          signal: AbortSignal.any([lifetime.signal, ...(signal ? [signal] : []), ...(delivery ? [delivery] : [])]),
          ...(route
            ? {
                ...(route.providerId ? { providerId: route.providerId } : {}),
                agentKind: route.agentKind,
                model: route.model,
                disableReasoning: true,
              }
            : {}),
          beforeDispatch: async () => refused() === null && ports.agent() === agent,
        });
      } catch (error) {
        const lost = refused();
        if (lost) return { ok: false, reason: 'failed', message: refusalMessage(lost) };
        throw error;
      } finally {
        clearInterval(watch);
      }
      const late = refused();
      if (late) return { ok: false, reason: 'failed', message: refusalMessage(late) };
      if (result.ok) return { ok: true, text: result.text, model: `${result.providerId}/${result.model}` };
      if (result.reason === 'no_candidate') {
        return {
          ok: false,
          reason: 'no_candidate',
          ...(result.attempts[0]?.providerId ? { providerId: result.attempts[0].providerId } : {}),
          message: '当前没有可用的快速通道模型(用户未配置或凭证不可用),请如实告知用户并优雅降级',
        };
      }
      if (result.reason === 'timeout') return { ok: false, reason: 'timeout', message: TIMEOUT_MESSAGE };
      return { ok: false, reason: 'failed', message: '快速通道各候选均失败,请稍后再试' };
    },
  };
}
