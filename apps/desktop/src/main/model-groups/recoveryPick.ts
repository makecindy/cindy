import {
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupResolveRequest,
  type ModelGroupRoute,
} from '../../shared/modelGroups.js';
import { quotaWindowsScheduleState } from '../provider-group/usage.js';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts, type ModelGroupPick } from './pick.js';
import type { ModelGroupSessionBinding } from './sessionBindings.js';

type RecoverySource = Pick<ModelGroupCandidate, 'agentKind' | 'providerId'> & { agentDeviceId?: string | null };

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

export function fitsRecoveryContext(fact: ModelGroupCandidateFacts | undefined, tokens?: number | null): boolean {
  return !tokens || !Number.isFinite(tokens) || !fact?.contextWindow || fact.contextWindow >= Math.ceil(tokens * 1.1);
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
  },
): ModelGroupPick | null {
  const { now, lastPickedKey, current, context } = options;
  const cooling = new Set(options.coolingRoutes?.map(key =>
    key.startsWith('claude-code\u0000') ? key.replace('claude-code', 'cc') : key));
  const recoveryPriority = (candidate: ModelGroupCandidate) => {
    const location = (candidate.agentDeviceId || undefined) === (current.agentDeviceId || undefined) ? 0 : 1;
    const engine = !options.manual && !isSameEngine(candidate, current) ? 2 : 0;
    const cooldown = cooling.size && cooling.has(modelGroupCandidateKey(candidate)) ? 4 : 0;
    return cooldown + engine + location;
  };
  let eligible = route.candidates.flatMap((candidate, index) => {
    const fact = facts[index];
    if (candidate.off || !fact?.available) return [];
    const limited = fact.inner?.limited ?? (fact.windows && quotaWindowsScheduleState(fact.windows, now).limited);
    return limited ? [] : [index];
  });
  if (!eligible.length) return null;
  const prefer = (predicate: (index: number) => boolean) => {
    const preferred = eligible.filter(predicate);
    if (preferred.length) eligible = preferred;
  };
  if (context?.hasImages) prefer(index => facts[index].acceptsImage === true);
  if (options.contextTokens) prefer(index => fitsRecoveryContext(facts[index], options.contextTokens));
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
  return picked.index !== null && !('limitedUntilMs' in picked.trace[picked.index]) ? picked : null;
}
