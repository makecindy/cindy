import {
  findModelGroupRoute, isAutoModelGroupId, modelGroupCandidateKey,
  type ModelGroupCandidate, type ModelGroupSelection, type ModelGroupsConfig,
} from './modelGroups.js';
import { modelGroupRouteFor } from './modelGroupRouteFor.js';
import { normalizeDbEngineKind } from './agentKindConversion.js';

export interface ModelGroupSourceTarget {
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  agentDeviceId?: string | null;
  accountId?: string | null;
}

export function modelGroupSourceMatches(candidate: ModelGroupCandidate, current: ModelGroupSourceTarget, selfDeviceId?: string | null): boolean {
  const device = (id?: string | null) => id && id !== selfDeviceId ? id : null;
  return candidate.providerId === current.providerId && candidate.model === current.model
    && (!current.accountId || candidate.accountId === current.accountId)
    && candidate.agentKind === normalizeDbEngineKind(current.agentKind)
    && device(candidate.agentDeviceId) === device(current.agentDeviceId);
}

export function disabledModelGroupNextTurn(
  config: ModelGroupsConfig,
  selection: ModelGroupSelection | null,
  current: ModelGroupSourceTarget,
  now: number,
  selfDeviceId?: string | null,
) {
  const route = findModelGroupRoute(config, selection);
  if (!selection || !route?.parent || !isAutoModelGroupId(route.parent.id)) return null;
  const target = modelGroupRouteFor(config, selection, now);
  if (target.outcome !== 'found') return null;
  const matches = (candidate: ModelGroupCandidate) => modelGroupSourceMatches(candidate, current, selfDeviceId);
  const effective = target.route.candidates.filter(matches);
  const candidates = effective.length ? effective : route.candidates.filter(matches);
  if (effective.length && !isAutoModelGroupId(target.route.parent?.id ?? '')) return null;
  if (!candidates.length || candidates.some(candidate => !candidate.off)) return null;
  const alternatives = target.route.candidates.filter(candidate => !candidate.off && !matches(candidate));
  return { route, target, alternatives };
}

export function modelGroupAlignmentTarget(
  config: ModelGroupsConfig,
  selection: ModelGroupSelection,
  key: string,
  now: number,
): ModelGroupCandidate | null {
  const target = modelGroupRouteFor(config, selection, now);
  if (target.outcome !== 'found') return null;
  return target.route.candidates.find(candidate => !candidate.off && !candidate.agentDeviceId
    && modelGroupCandidateKey(candidate) === key) ?? null;
}
