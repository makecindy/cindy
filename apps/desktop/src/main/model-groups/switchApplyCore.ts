import type {
  ModelGroupApplySwitchOfferResult,
  ModelGroupSwitchOffer,
} from '../../shared/modelGroups.js';
import type { ModelGroupRecovery } from '../maker-ipc/botCandidateRecovery.js';

export interface SafetyRefusalTurnReference {
  clientId: string;
  retrySourceClientId?: string;
  supersedesUserClientId?: string;
  originalSyntheticTrigger?: string;
}

export interface SafetyRefusalRetryIds {
  retryClientId?: string;
  refusedTurnClientId?: string;
}

export interface ModelGroupSwitchOfferApplyHint {
  providerGroupExhausted?: boolean;
  excludeCurrentModel?: boolean;
}

export type SwitchOfferRecoveryProjection =
  | { kind: 'active-turn'; item: SafetyRefusalTurnReference }
  | { kind: 'queue-head'; clientId: string }
  | null
  | undefined;

export interface ModelGroupSwitchOfferFallbackPlan {
  recovery: ModelGroupRecovery;
  fallbackReason?: 'provider_safety_refusal';
}

export function deriveSafetyRefusalRetryIds(
  turn: SafetyRefusalTurnReference,
  refusedTurnClientId: string = turn.clientId,
): SafetyRefusalRetryIds {
  const retryClientId = turn.originalSyntheticTrigger === 'continue'
    ? (turn.supersedesUserClientId ?? refusedTurnClientId)
    : (turn.retrySourceClientId ?? turn.supersedesUserClientId ?? refusedTurnClientId);
  return {
    ...(retryClientId ? { retryClientId } : {}),
    ...(refusedTurnClientId ? { refusedTurnClientId } : {}),
  };
}

export function deriveSafetyRefusalRecoveryIdsFromProjection(
  recovery: SwitchOfferRecoveryProjection,
): SafetyRefusalRetryIds {
  if (recovery?.kind === 'active-turn') {
    return deriveSafetyRefusalRetryIds(recovery.item);
  }
  if (recovery?.kind === 'queue-head') {
    return recovery.clientId ? { retryClientId: recovery.clientId } : {};
  }
  return {};
}

export function isSameModelGroupSwitchOffer(
  latest: ModelGroupSwitchOffer | null | undefined,
  expected: ModelGroupSwitchOffer,
): latest is ModelGroupSwitchOffer {
  return !!latest
    && latest.agentKind === expected.agentKind
    && latest.providerId === expected.providerId
    && latest.model === expected.model
    && (latest.agentDeviceId ?? null) === (expected.agentDeviceId ?? null)
    && (latest.accountId ?? null) === (expected.accountId ?? null)
    && latest.selection.type === expected.selection.type
    && latest.selection.id === expected.selection.id;
}

export function buildManualSwitchOfferFallbackPlan(
  offer: ModelGroupSwitchOffer,
  hint: ModelGroupSwitchOfferApplyHint,
  recoveryState?: SwitchOfferRecoveryProjection,
): ModelGroupSwitchOfferFallbackPlan {
  const safetyIds = hint.excludeCurrentModel
    ? deriveSafetyRefusalRecoveryIdsFromProjection(recoveryState)
    : {};
  return {
    recovery: {
      retrySameSource: false,
      accountUnavailable: !hint.excludeCurrentModel,
      hasImages: false,
      manual: true,
      manualOffer: offer,
      ...(hint.providerGroupExhausted ? { providerGroupExhausted: true as const } : {}),
      ...(hint.excludeCurrentModel ? { excludeCurrentModel: true as const } : {}),
      ...safetyIds,
    },
    ...(hint.excludeCurrentModel ? { fallbackReason: 'provider_safety_refusal' as const } : {}),
  };
}

export interface ApplyModelGroupSwitchOfferCorePorts {
  readOffer(
    sessionId: string,
    hint: ModelGroupSwitchOfferApplyHint,
  ): Promise<ModelGroupSwitchOffer | null>;
  readRecovery?(sessionId: string): SwitchOfferRecoveryProjection;
  applyFallback(
    sessionId: string,
    plan: ModelGroupSwitchOfferFallbackPlan,
  ): Promise<{ outcome?: string } | null | undefined>;
  logWarn?(message: string, details: Record<string, unknown>): void;
}

export async function applyModelGroupSwitchOfferCore(
  ports: ApplyModelGroupSwitchOfferCorePorts,
  sessionId: string,
  expected: ModelGroupSwitchOffer,
  hint: ModelGroupSwitchOfferApplyHint,
): Promise<ModelGroupApplySwitchOfferResult> {
  const latest = await ports.readOffer(sessionId, hint).catch(() => null);
  if (!isSameModelGroupSwitchOffer(latest, expected)) return 'stale';
  const recoveryState = hint.excludeCurrentModel
    ? ports.readRecovery?.(sessionId)
    : undefined;
  const plan = buildManualSwitchOfferFallbackPlan(latest, hint, recoveryState);
  const fallback = await ports.applyFallback(sessionId, plan).catch((error: unknown) => {
    ports.logWarn?.('model group switch offer apply failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  if (fallback?.outcome !== 'switched') {
    ports.logWarn?.('model group switch offer not applied', {
      sessionId,
      outcome: fallback?.outcome ?? 'error',
    });
    return 'failed';
  }
  return 'switched';
}
