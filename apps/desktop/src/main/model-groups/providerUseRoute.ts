import {
  modelGroupCandidateBaseKey,
  modelGroupCandidateKey,
  type ModelGroupAgentKind,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../shared/modelGroups.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import type { SameAccountFailoverExpansion } from './sourceRoutes.js';

export type ModelGroupProviderUseDecision =
  | { mode: 'direct' }
  | { mode: 'via'; via: string }
  | { mode: 'off' };

export interface ModelGroupPlacementDeps {
  providerUseFor?(providerId: string, agentDeviceId?: string | null): ModelGroupProviderUseDecision | null;
  augmentFailoverRoute?(route: ModelGroupRoute, config: ModelGroupsConfig): SameAccountFailoverExpansion;
}

export interface ModelGroupRunningSource {
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string | null;
  accountId?: string | null;
}

export interface ModelGroupPlacedRoute {
  route: ModelGroupRoute;
  failoverCovers: ReadonlyMap<string, readonly string[]> | undefined;
  notUsedHere: ReadonlySet<number>;
  configured: readonly (ModelGroupCandidate | undefined)[];
  tablePlaceIdx?: number;
}

function placeCandidates(
  route: ModelGroupRoute,
  providerUseFor: ModelGroupPlacementDeps['providerUseFor'],
): { route: ModelGroupRoute; notUsedHere: Set<number> } {
  const notUsedHere = new Set<number>();
  if (!providerUseFor) return { route, notUsedHere };
  let changed = false;
  const candidates = route.candidates.map((candidate, index) => {
    if (candidate.off) return candidate;
    const decision = providerUseFor(candidate.providerId, candidate.agentDeviceId);
    if (!decision) return candidate;
    if (decision.mode === 'off') {
      notUsedHere.add(index);
      return candidate;
    }
    const via = decision.mode === 'via' ? decision.via : undefined;
    if ((candidate.agentDeviceId || undefined) === via && !(via && candidate.accountId)) return candidate;
    changed = true;
    const next = { ...candidate };
    if (via) {
      next.agentDeviceId = via;
      delete next.accountId;
    } else {
      delete next.agentDeviceId;
    }
    return next;
  });
  return { route: changed ? { ...route, candidates } : route, notUsedHere };
}

function addUnusedBackups(
  route: ModelGroupRoute,
  notUsedHere: Set<number>,
  failoverCovers: ReadonlyMap<string, readonly string[]> | undefined,
): void {
  if (notUsedHere.size === 0 || !failoverCovers?.size) return;
  const unusedKeys = new Set([...notUsedHere].map((index) => modelGroupCandidateKey(route.candidates[index])));
  route.candidates.forEach((candidate, index) => {
    const covered = failoverCovers.get(modelGroupCandidateKey(candidate));
    if (covered?.length && covered.every((key) => unusedKeys.has(key))) notUsedHere.add(index);
  });
}

function runsOn(running: ModelGroupRunningSource): (candidate: ModelGroupCandidate) => boolean {
  const base = modelGroupCandidateBaseKey(modelGroupCandidateKey(running));
  return (candidate) => modelGroupCandidateBaseKey(modelGroupCandidateKey(candidate)) === base
    && (!candidate.accountId || candidate.accountId === running.accountId);
}

export function runningSourceRow(
  configured: ModelGroupRoute,
  running: ModelGroupRunningSource,
  providerUseFor: ModelGroupPlacementDeps['providerUseFor'],
): number {
  if (!providerUseFor || isProviderShareAgentDeviceId(running.agentDeviceId)) return -1;
  const here = runsOn(running);
  const elsewhere = (candidate: ModelGroupCandidate) => candidate.agentKind === running.agentKind
    && candidate.providerId === running.providerId
    && candidate.model === running.model
    && (candidate.agentDeviceId || null) !== (running.agentDeviceId || null);
  const followsTable = (candidate: ModelGroupCandidate) =>
    providerUseFor(candidate.providerId, candidate.agentDeviceId) !== null;
  for (const matches of [here, elsewhere]) {
    for (const off of [false, true]) {
      const index = configured.candidates.findIndex((candidate) =>
        (candidate.off === true) === off && matches(candidate) && followsTable(candidate));
      if (index >= 0) return index;
    }
  }
  return -1;
}

const insertAt = <T>(items: readonly T[], row: number, item: T): T[] => [...items.slice(0, row), item, ...items.slice(row)];
const shiftFrom = (indexes: ReadonlySet<number>, row: number) => new Set([...indexes].map((index) => (index >= row ? index + 1 : index)));

function keepRunningMember(
  placed: ModelGroupPlacedRoute,
  configured: ModelGroupRoute,
  running: ModelGroupRunningSource,
  providerUseFor: NonNullable<ModelGroupPlacementDeps['providerUseFor']>,
  config: ModelGroupsConfig,
): ModelGroupPlacedRoute {
  const members = config.sourceRoutes?.find((route) => route.id === configured.parent?.id)?.sources ?? [];
  const matching = members.flatMap((member, index) => member.providerId === running.providerId && !member.agentDeviceId
    && (!member.accountId || !running.accountId || member.accountId === running.accountId) ? [index] : []);
  const at = matching.find((index) => running.accountId && members[index].accountId === running.accountId)
    ?? matching.find((index) => !members[index].off)
    ?? matching[0] ?? -1;
  const decision = at >= 0 && !isProviderShareAgentDeviceId(running.agentDeviceId) ? providerUseFor(running.providerId) : null;
  if (!decision || decision.mode === 'off') return placed;
  if ((decision.mode === 'via' ? decision.via : null) === (running.agentDeviceId || null)) return placed;
  const { off, weight, tier } = members[at];
  const kept: ModelGroupCandidate = {
    agentKind: running.agentKind, providerId: running.providerId, model: running.model,
    ...(running.agentDeviceId ? { agentDeviceId: running.agentDeviceId } : {}),
    ...(running.accountId ? { accountId: running.accountId } : {}),
    ...(off ? { off } : {}), ...(weight ? { weight } : {}), ...(tier ? { tier } : {}),
  };
  const later = new Set(members.slice(at + 1).map((member) => member.providerId));
  const next = configured.candidates.findIndex((candidate) => later.has(candidate.providerId));
  const row = next >= 0 ? next : configured.candidates.length;
  return {
    route: { ...placed.route, candidates: insertAt(placed.route.candidates, row, kept) },
    failoverCovers: placed.failoverCovers,
    notUsedHere: shiftFrom(placed.notUsedHere, row),
    configured: insertAt(placed.configured, row, undefined),
  };
}

function keepRunningSource(
  placed: ModelGroupPlacedRoute & { notUsedHere: Set<number> },
  configured: ModelGroupRoute,
  running: ModelGroupRunningSource,
  providerUseFor: NonNullable<ModelGroupPlacementDeps['providerUseFor']>,
  config: ModelGroupsConfig,
): ModelGroupPlacedRoute {
  const here = runsOn(running);
  if (placed.route.candidates.some(here)) return placed;
  const row = runningSourceRow(configured, running, providerUseFor);
  if (row < 0) return keepRunningMember(placed, configured, running, providerUseFor, config);
  const source = configured.candidates[row];
  let kept = source;
  if ((source.agentDeviceId || null) !== (running.agentDeviceId || null)) {
    kept = { ...source };
    if (running.agentDeviceId) kept.agentDeviceId = running.agentDeviceId;
    else delete kept.agentDeviceId;
    if (running.accountId) kept.accountId = running.accountId;
    else delete kept.accountId;
  }
  const notUsedHere = shiftFrom(placed.notUsedHere, row);
  if (placed.notUsedHere.has(row)) notUsedHere.add(row);
  return {
    route: { ...placed.route, candidates: insertAt(placed.route.candidates, row, kept) },
    failoverCovers: placed.failoverCovers,
    notUsedHere,
    configured: insertAt(placed.configured, row, source),
    tablePlaceIdx: row + 1,
  };
}

export function placeModelGroupRoute(
  deps: ModelGroupPlacementDeps,
  route: ModelGroupRoute,
  config: ModelGroupsConfig,
  options: { table: boolean; backups: boolean; running?: ModelGroupRunningSource },
): ModelGroupPlacedRoute {
  const providerUseFor = options.table && deps.providerUseFor
    ? (providerId: string, agentDeviceId?: string | null) => deps.providerUseFor!(providerId, agentDeviceId)
    : undefined;
  const { route: tabled, notUsedHere } = placeCandidates(route, providerUseFor);
  const augmented = options.backups && deps.augmentFailoverRoute
    ? deps.augmentFailoverRoute(tabled, config)
    : { route: tabled, failoverCovers: undefined };
  addUnusedBackups(augmented.route, notUsedHere, augmented.failoverCovers);
  const placed = {
    route: augmented.route,
    failoverCovers: augmented.failoverCovers,
    notUsedHere,
    configured: route.candidates,
  };
  return options.running && providerUseFor ? keepRunningSource(placed, route, options.running, providerUseFor, config) : placed;
}
