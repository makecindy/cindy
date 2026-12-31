import { effectiveSourceIdForModel, type ProviderView } from '@cindy/model-providers';
import { createAutomaticContinueEligibility, type CompanionFailoverSnapshot } from '../../../../../desktop/src/main/maker-ipc/automaticContinueEligibility.js';
import { countProviderRunningTurns, type ProviderLocalLoadRoute } from '../../../../../desktop/src/main/provider-group/localLoad.js';
import type { ProviderGroupEligibilityContext } from '../../../../../desktop/src/main/provider-group/service.js';

type EligibilityDeps = Parameters<typeof createAutomaticContinueEligibility>[0];
type SessionSnapshot = Awaited<ReturnType<EligibilityDeps['readSession']>>;
type Failure = Extract<ProviderGroupEligibilityContext, { kind: 'failure' }>;

export type ProviderGroupHostEligibilityContext = Exclude<ProviderGroupEligibilityContext, Failure>
  | (Omit<Failure, 'token'> & { token?: number });

export interface ProviderGroupLocalLoadSources {
  listTurnRunningSessions(): readonly string[];
  readSessionRoutes(sessionIds: readonly string[]): Promise<readonly ProviderLocalLoadRoute[]>;
  hostRunningProviders(): readonly string[];
  listLocalProviders(): Promise<ProviderView[]>;
}

export interface ProviderGroupGoalSource {
  ownsAutomaticRecovery(sessionId: string): Promise<boolean>;
}

export interface ProviderGroupEligibilitySources {
  ownerKey(): string;
  isPaused(sessionId: string): boolean;
  readSession(sessionId: string): Promise<SessionSnapshot>;
  isShared(sessionId: string): boolean;
  goal(): ProviderGroupGoalSource | null;
  companionShadow(): ((botId: string) => boolean) | null;
  readCompanion(sessionId: string, isShadowed: (botId: string) => boolean): Promise<CompanionFailoverSnapshot | null>;
  ownsCompanionInput(sessionId: string, context: ProviderGroupEligibilityContext): boolean;
  ownsScheduledQuotaInput(sessionId: string, clientId?: string): boolean;
}

export function createProviderGroupLocalLoad(sources: ProviderGroupLocalLoadSources, check: () => void) {
  return async (): Promise<ReadonlyMap<string, number>> => {
    check();
    let providers: Promise<ProviderView[]> | null = null;
    const counts = await countProviderRunningTurns({
      listTurnRunningSessions: sources.listTurnRunningSessions,
      readSessionRoutes: sources.readSessionRoutes,
      hostRunningProviders: sources.hostRunningProviders,
      resolveImplicitProvider: async (agentKind, model) =>
        effectiveSourceIdForModel(await (providers ??= sources.listLocalProviders()), null, model, agentKind),
    });
    check();
    return counts;
  };
}

export function createProviderGroupAutomaticEligibility(sources: ProviderGroupEligibilitySources, owned = true) {
  return createAutomaticContinueEligibility({
    ownerEpoch: sources.ownerKey,
    isPaused: sources.isPaused,
    readSession: sources.readSession,
    isShared: sources.isShared,
    async goalOwnsRecovery(sessionId) {
      const goal = sources.goal();
      return goal ? await goal.ownsAutomaticRecovery(sessionId).catch(() => true) : true;
    },
    async readCompanion(sessionId) {
      const shadowed = sources.companionShadow();
      return shadowed ? await sources.readCompanion(sessionId, shadowed) : null;
    },
    ownsCompanionInput: owned ? sources.ownsCompanionInput : () => false,
    ownsScheduledQuotaInput: owned ? sources.ownsScheduledQuotaInput : () => false,
  });
}

export function createProviderGroupRebalanceEligibility(sources: ProviderGroupEligibilitySources, live: () => boolean) {
  const proven = createProviderGroupAutomaticEligibility(sources), unproven = createProviderGroupAutomaticEligibility(sources, false);
  return async (sessionId: string, context: ProviderGroupHostEligibilityContext = { kind: 'rebalance' }): Promise<boolean> => {
    if (!live()) return false;
    const eligible = context.kind !== 'failure' ? await proven.providerGroup(sessionId, context)
      : context.token !== undefined && context.lease ? await proven.providerGroup(sessionId, { ...context, token: context.token })
        : await unproven.providerGroup(sessionId, { kind: 'failure', token: Number.NaN, lease: null, ...(context.reason ? { reason: context.reason } : {}) });
    return eligible && live();
  };
}
