import type { BotModelRoute } from '../../shared/botModelChain.js';
import { modelRouteLocationKey } from '@cindy/maker-shared/model-route';
import { expandMergedSources, findModelGroupRoute, isAutoModelGroupId, isExpandedModelGroupId, modelGroupCandidateEffort, type ModelGroupCandidate, type ModelGroupRoute, type ModelGroupsConfig } from '../../shared/modelGroups.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import type { BotModelGroupPick } from '../maker-host/bot-model-chain-settingsCore.js';

const harnessOf = (kind: ModelGroupCandidate['agentKind']): BotModelRoute['harness'] => (kind === 'cc' ? 'claude' : kind);

const runtimeKey = (route: BotModelRoute) =>
  `${route.harness}\u0000${route.providerId ?? ''}\u0000${route.model}${modelRouteLocationKey(route.agentDeviceId)}`;

export function modelGroupCandidateRoute(
  candidate: Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId'>,
  groupId: string,
  effort: string | undefined,
): BotModelRoute {
  return {
    harness: harnessOf(candidate.agentKind),
    model: candidate.model,
    providerId: candidate.providerId,
    effort: effort ?? '',
    fastMode: false,
    ...(candidate.agentDeviceId ? { agentDeviceId: candidate.agentDeviceId } : {}),
    modelGroup: groupId,
  };
}

export function botModelGroupPreviewOptions(pick?: BotModelGroupPick) {
  return {
    dryRun: true,
    ...(pick?.localOnly ? { readOnlyLocal: true } : {}),
    ...(pick?.savedEffort ? { context: { effort: pick.savedEffort } } : {}),
  };
}

const members = (route: ModelGroupRoute | undefined, groupId: string) =>
  (route?.candidates ?? []).filter((candidate) => !candidate.off)
    .map((candidate) => modelGroupCandidateRoute(candidate, groupId, route ? (modelGroupCandidateEffort(route, candidate) ?? undefined) : undefined));

function reachableGroupIds(start: readonly string[], config: ModelGroupsConfig): string[] {
  const ids: string[] = [];
  const queue = [...start];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (ids.includes(id)) continue;
    ids.push(id);
    for (const item of config.routes.find((route) => route.id === id)?.exceptions ?? []) {
      if (item.use !== 'vision') queue.push(item.use.routeId);
    }
  }
  return ids;
}

export function isDeletedCustomRoute(id: string | null | undefined, config: ModelGroupsConfig): boolean {
  return !!id && !isExpandedModelGroupId(id) && !isAutoModelGroupId(id)
    && !findModelGroupRoute(config, { type: 'route', id });
}

export async function resolveBotLaneSelection(
  lane: BotModelRoute | null,
  inheritedEffort: string | undefined,
  groups: () => ModelGroupsConfig,
  readBuddy: () => Promise<{ chain: BotModelRoute[]; followsCindyDefault: boolean }>,
) {
  if (lane && !(lane.modelGroup && isDeletedCustomRoute(lane.modelGroup, groups()))) {
    return { chain: [lane], followsCindyDefault: false, inheritedEffort: undefined, fixed: !lane.modelGroup };
  }
  const selection = await readBuddy();
  const chain = inheritedEffort ? selection.chain.map(route => ({ ...route, effort: inheritedEffort })) : selection.chain;
  return { ...selection, chain, inheritedEffort, fixed: false };
}

export function expandBotModelGroups(chain: readonly BotModelRoute[], config: ModelGroupsConfig, now: number): BotModelRoute[] {
  const seen = new Set<string>();
  const out: BotModelRoute[] = [];
  const push = (route: BotModelRoute) => {
    const key = runtimeKey(route);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(route);
  };
  for (const entry of chain) {
    const { modelGroup, ...plain } = entry;
    if (!modelGroup) {
      push(plain);
      continue;
    }
    const target = modelGroupRouteFor(config, { type: 'route', id: modelGroup }, now);
    if (target.outcome === 'missing') continue;
    const others = reachableGroupIds([modelGroup], config).filter((id) => id !== target.route.id);
    const segment = [
      ...members(target.route, modelGroup),
      ...others.flatMap((id) => {
        const other = config.routes.find((route) => route.id === id);
        return members(other ? expandMergedSources(other, config) : undefined, modelGroup);
      }),
    ];
    for (const route of segment) push(route);
  }
  return out;
}

export function botModelGroupsSignature(chain: readonly BotModelRoute[], config: ModelGroupsConfig): string | undefined {
  const start = chain.flatMap((route) => (route.modelGroup ? [route.modelGroup] : []));
  if (start.length === 0) return undefined;
  return JSON.stringify(reachableGroupIds(start, config).sort()
    .map((id) => {
      const route = config.routes.find((item) => item.id === id);
      return route ? expandMergedSources(route, config) : { id, missing: true };
    }));
}
