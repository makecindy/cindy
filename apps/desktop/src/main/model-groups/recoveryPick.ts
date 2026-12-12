import {
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
} from '../../shared/modelGroups.js';
import { quotaWindowsScheduleState } from '../provider-group/usage.js';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts, type ModelGroupPick } from './pick.js';

type RecoverySource = Pick<ModelGroupCandidate, 'agentKind' | 'providerId'> & { agentDeviceId?: string | null };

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
    hasImages?: boolean;
    coolingRoutes?: readonly string[];
    manual?: boolean;
  },
): ModelGroupPick | null {
  const { now, lastPickedKey, current } = options;
  const cooling = new Set(options.coolingRoutes?.map(key => key.replace(/^claude-code\u0000/, 'cc\u0000')));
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
  if (options.hasImages) prefer(index => facts[index].acceptsImage === true);
  if (options.contextTokens) prefer(index => fitsRecoveryContext(facts[index], options.contextTokens));
  if (route.strategy !== 'expiring' && !route.candidates.some(c => c.via?.strategy === 'expiring')) {
    const best = Math.min(...eligible.map(index => recoveryPriority(route.candidates[index])));
    prefer(index => recoveryPriority(route.candidates[index]) === best);
  }
  const pool = new Set(eligible);
  const candidates = route.candidates.map((candidate, index) =>
    candidate.off || pool.has(index) ? candidate : { ...candidate, off: true });
  const picked = pickModelGroupCandidate({ ...route, candidates }, facts, {
    now,
    lastPickedKey,
    needsImage: options.hasImages,
    recoveryPriority,
  });
  return picked.index !== null && !('limitedUntilMs' in picked.trace[picked.index]) ? picked : null;
}
