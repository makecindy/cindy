import {
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupResolveRequest,
  type ModelGroupRoute,
} from '../../shared/modelGroups.js';
import { modelGroupFitsContext } from './alignmentCore.js';
import {
  modelGroupCandidateHasCreditsFallback,
  modelGroupCandidateHasQuota,
  pickModelGroupCandidate,
  type ModelGroupCandidateFacts,
  type ModelGroupPick,
} from './pick.js';
import type { ModelGroupSessionBinding } from './sessionBindings.js';

type RecoverySource = Pick<ModelGroupCandidate, 'agentKind' | 'providerId'> & { agentDeviceId?: string | null };

export function isModelGroupRecoverySource(source: string | null | undefined): boolean {
  return source !== 'review';
}

export function recoveryContext(
  binding: ModelGroupSessionBinding | null,
  current: { effort?: string | null; fastMode?: boolean | 'ultrafast' | null },
  turn?: { scheduled?: boolean; hasImages?: boolean },
): ModelGroupResolveRequest['context'] {
  const effort = (binding?.taskEffort ? binding.taskEffortLevel : undefined) ?? current.effort;
  if (!turn && !effort && !current.fastMode) return undefined;
  return {
    ...(turn?.scheduled ? { scheduled: true } : {}),
    ...(turn?.hasImages ? { hasImages: true } : {}),
    ...(effort ? { effort } : {}),
    ...(effort && binding?.taskEffort ? { taskEffort: true } : {}),
    ...(current.fastMode ? { fastMode: current.fastMode } : {}),
  };
}

export function isSameEngine(a: RecoverySource, b: RecoverySource): boolean {
  return a.agentKind === b.agentKind && (a.agentKind !== 'acp' || a.providerId === b.providerId);
}

export function pickRecoveryCandidate(
  route: ModelGroupRoute,
  facts: readonly ModelGroupCandidateFacts[],
  options: {
    now: number;
    lastPickedKey: string;
    current: RecoverySource;
    contextTokens?: number | null;
    context?: ModelGroupResolveRequest['context'];
    coolingRoutes?: readonly string[];
    manual?: boolean;
    preferBuiltIn?: boolean;
    allowCreditsFallback?: boolean;
  },
): ModelGroupPick | null {
  const { now, lastPickedKey, current, context } = options;
  const cooling = new Set(options.coolingRoutes?.map(key =>
    key.startsWith('claude-code\u0000') ? key.replace('claude-code', 'cc') : key));
  const sourceCooling = new Set(
    route.candidates.flatMap((candidate, index) => {
      const untilMs = facts[index]?.coolingUntilMs;
      return typeof untilMs === 'number' && untilMs > now ? [modelGroupCandidateKey(candidate)] : [];
    }),
  );
  const recoveryPriority = (candidate: ModelGroupCandidate) => {
    const key = modelGroupCandidateKey(candidate);
    const location = (candidate.agentDeviceId || undefined) === (current.agentDeviceId || undefined) ? 0 : 1;
    const preferredEngine = options.preferBuiltIn ? candidate.agentKind !== 'acp' : isSameEngine(candidate, current);
    const engine = !options.manual && !preferredEngine ? 2 : 0;
    const cooldown = cooling.size && cooling.has(key) ? 4 : 0;
    const failureCooldown = sourceCooling.has(key) ? 8 : 0;
    return failureCooldown + cooldown + engine + location;
  };
  let eligible = route.candidates.flatMap((candidate, index) =>
    modelGroupCandidateHasQuota(candidate, facts[index], now, route) ? [index] : []);
  if (!eligible.length && options.allowCreditsFallback) {
    eligible = route.candidates.flatMap((candidate, index) =>
      modelGroupCandidateHasCreditsFallback(candidate, facts[index], now, route) ? [index] : []);
  }
  if (!eligible.length) return null;
  const prefer = (predicate: (index: number) => boolean) => {
    const preferred = eligible.filter(predicate);
    if (preferred.length) eligible = preferred;
  };
  if (context?.hasImages) prefer(index => facts[index].acceptsImage === true);
  const { contextTokens } = options;
  if (contextTokens && Number.isFinite(contextTokens)) {
    prefer(index => modelGroupFitsContext(contextTokens, facts[index].contextWindow));
  }
  const pool = new Set(eligible);
  const candidates = route.candidates.map((candidate, index) =>
    candidate.off || pool.has(index) ? candidate : { ...candidate, off: true });
  const picked = pickModelGroupCandidate({ ...route, candidates }, facts, {
    now,
    lastPickedKey,
    needsImage: context?.hasImages,
    context,
    recoveryPriority,
  });
  const chosen = picked.index !== null ? picked.trace[picked.index] : undefined;
  return picked.index !== null
    && chosen
    && ((options.allowCreditsFallback && chosen.why === 'creditsFallback') || !('limitedUntilMs' in chosen))
    && chosen.why !== 'belowReserve'
    ? picked : null;
}
