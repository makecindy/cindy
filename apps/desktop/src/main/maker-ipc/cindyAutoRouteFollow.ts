import {
  effectiveSourceIdForModel,
  isCindyAutoModelId,
  isCindyDistributedProvider,
  movedCindyAutoSourceId,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';

import { isSupportedRuntimeEffort } from './runtimeSelectionAxes.js';
import type { PendingAgentSwitchIntent } from './sessionAgentSwitchHandler.js';
import type { SessionRuntimeControlSnapshot } from './sessionRuntimeControl.js';

export interface CindyAutoRoute {
  agentKind: AgentKind;
  model: string;
  providerId: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
}

export function movedCindyAutoProviderId(
  providers: readonly ProviderView[],
  route: CindyAutoRoute,
): string | null {
  return movedCindyAutoSourceId(providers, {
    agent: route.agentKind,
    model: route.model,
    providerId: route.providerId,
  });
}

export interface CindyAutoRuntimeState {
  effective: CindyAutoRoute;
  control: Pick<SessionRuntimeControlSnapshot, 'fallbackHop'>;
  hasPendingSelection: boolean;
}

export function cindyAutoRouteToFollow(state: CindyAutoRuntimeState): CindyAutoRoute | null {
  if (state.hasPendingSelection || state.control.fallbackHop > 0) return null;
  return state.effective;
}

export interface StagedCindyAutoSwitch {
  current: CindyAutoRoute;
  targetProviderId: string | null;
  cindyAutoRelocation?: PendingAgentSwitchIntent['cindyAutoRelocation'];
}

export function stagedCindyAutoSwitch(
  intent: PendingAgentSwitchIntent | undefined,
  current: CindyAutoRoute,
): StagedCindyAutoSwitch | null {
  if (!intent?.configStaged || !intent.sameAgentSelection) return null;
  if (intent.targetAgentDeviceId !== undefined) return null;
  if (intent.targetAgentKind !== current.agentKind || intent.model !== current.model) return null;
  if (!isCindyAutoModelId(intent.model)) return null;
  return {
    current,
    targetProviderId: intent.providerId ?? null,
    ...(intent.cindyAutoRelocation ? { cindyAutoRelocation: intent.cindyAutoRelocation } : {}),
  };
}

function cindySourceId(agentKind: AgentKind, providerId: string | null): string | null {
  return providerId ?? (agentKind === 'pi' ? 'xd' : null);
}

export interface CindyAutoRouteFollowDeps {
  isReady?(): boolean;
  listCandidates(): Promise<readonly ({ sessionId: string } & CindyAutoRoute)[]>;
  listProviders(): Promise<readonly ProviderView[]>;
  withSessionLock(sessionId: string, run: () => Promise<void>): Promise<void>;
  readRoute(sessionId: string): Promise<CindyAutoRoute | null>;
  readStagedSwitch?(sessionId: string): Promise<StagedCindyAutoSwitch | null>;
  cancelStagedSwitch?(sessionId: string): Promise<void>;
  stage(
    sessionId: string,
    route: CindyAutoRoute,
    identity: NonNullable<PendingAgentSwitchIntent['cindyAutoRelocation']>,
  ): Promise<void>;
  assertCurrent(): void;
  logger?: { info(message: string, meta?: Record<string, unknown>): void };
}

export async function followMovedCindyAutoRoutes(deps: CindyAutoRouteFollowDeps): Promise<number> {
  if (deps.isReady && !deps.isReady()) return 0;
  const candidates = await deps.listCandidates();
  if (candidates.length === 0) return 0;
  const providers = await deps.listProviders();
  deps.assertCurrent();
  let staged = 0;
  for (const candidate of candidates) {
    try {
      if (deps.readStagedSwitch && (await deps.readStagedSwitch(candidate.sessionId))) {
        await deps.withSessionLock(candidate.sessionId, async () => {
          deps.assertCurrent();
          const switchToCheck = await deps.readStagedSwitch?.(candidate.sessionId);
          if (
            switchToCheck &&
            (await recheckStagedSwitch(deps, providers, candidate.sessionId, switchToCheck))
          ) {
            staged += 1;
          }
        });
        continue;
      }
      if (!movedCindyAutoProviderId(providers, candidate)) continue;
      await deps.withSessionLock(candidate.sessionId, async () => {
        deps.assertCurrent();
        const route = await deps.readRoute(candidate.sessionId);
        const providerId = route ? movedCindyAutoProviderId(providers, route) : null;
        if (!route || !providerId) return;
        const effort = isSupportedRuntimeEffort(route.effort) ? route.effort : null;
        const fromProviderId = cindySourceId(route.agentKind, route.providerId);
        if (!fromProviderId) return;
        await deps.stage(
          candidate.sessionId,
          { ...route, providerId, effort },
          {
            fromProviderId,
            targetProviderId: providerId,
          },
        );
        staged += 1;
        deps.logger?.info('Cindy Auto moved provider; staged switch for next message', {
          sessionId: candidate.sessionId,
          model: route.model,
          from: route.providerId,
          to: providerId,
        });
      });
    } catch (error) {
      deps.assertCurrent();
      deps.logger?.info('Cindy Auto provider follow failed; task keeps its route', {
        sessionId: candidate.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return staged;
}

async function recheckStagedSwitch(
  deps: CindyAutoRouteFollowDeps,
  providers: readonly ProviderView[],
  sessionId: string,
  { current, targetProviderId, cindyAutoRelocation }: StagedCindyAutoSwitch,
): Promise<boolean> {
  const from = cindySourceId(current.agentKind, current.providerId);
  if (!from) return false;
  const target = cindySourceId(current.agentKind, targetProviderId);
  const rememberedIdentity =
    cindyAutoRelocation?.fromProviderId === from && cindyAutoRelocation.targetProviderId === target;
  const fromProvider = providers.find((provider) => provider.id === from);
  const targetProvider = providers.find((provider) => provider.id === target);
  if (fromProvider && !isCindyDistributedProvider(fromProvider)) return false;
  if (targetProvider && !isCindyDistributedProvider(targetProvider)) return false;
  if (!rememberedIdentity && (!fromProvider || !targetProvider)) return false;
  const now = fromProvider
    ? effectiveSourceIdForModel([...providers], from, current.model, current.agentKind)
    : effectiveSourceIdForModel(
        providers.filter(isCindyDistributedProvider),
        null,
        current.model,
        current.agentKind,
      );
  if (now === target) return false;
  if (!now || now === from) {
    await deps.cancelStagedSwitch?.(sessionId);
    deps.logger?.info('Cindy Auto staged switch withdrawn', {
      sessionId,
      model: current.model,
      from,
      to: target,
    });
    return false;
  }
  const effort = isSupportedRuntimeEffort(current.effort) ? current.effort : null;
  await deps.stage(
    sessionId,
    { ...current, providerId: now, effort },
    {
      fromProviderId: from,
      targetProviderId: now,
    },
  );
  deps.logger?.info('Cindy Auto staged switch retargeted', {
    sessionId,
    model: current.model,
    from,
    to: now,
    previousTarget: target,
  });
  return true;
}
