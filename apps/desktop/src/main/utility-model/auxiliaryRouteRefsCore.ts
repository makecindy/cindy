import { encodeAuxiliaryRouteRef } from '../../shared/auxiliaryModelChain.js';
import { OWN_ROUTES_PROVIDER_ID, type AuxiliaryModelOption } from '../../shared/auxiliaryModelSettings.js';
import { encodeCatalogModelPin, type CatalogModelPinRoute } from '../../shared/catalogModelPin.js';
import type {
  ModelGroupCandidate,
  ModelGroupResolveRequest,
  ModelGroupResolveResult,
  ModelGroupRoute,
} from '../../shared/modelGroups.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import { readModelGroupsConfig, readModelGroupsConfigForSelected } from '../model-groups/store.js';

const PREFERRED_TTL_MS = 30_000;
const MINE = OWN_ROUTES_PROVIDER_ID;

type BuiltinModelGroupCandidate = ModelGroupCandidate & {
  agentKind: Exclude<ModelGroupCandidate['agentKind'], 'acp'>;
};

const isBuiltinCandidate = (candidate: ModelGroupCandidate): candidate is BuiltinModelGroupCandidate =>
  candidate.agentKind !== 'acp';

const agentOf = (kind: BuiltinModelGroupCandidate['agentKind']): CatalogModelPinRoute['agentKind'] =>
  (kind === 'cc' ? 'claude-code' : kind);

function pinOf(candidate: Pick<BuiltinModelGroupCandidate, 'agentKind' | 'providerId' | 'model'>): string {
  return encodeCatalogModelPin({ providerId: candidate.providerId, agentKind: agentOf(candidate.agentKind), model: candidate.model });
}

function localCandidates(route: ModelGroupRoute): BuiltinModelGroupCandidate[] {
  return route.candidates.filter(
    (candidate): candidate is BuiltinModelGroupCandidate =>
      !candidate.off && !candidate.agentDeviceId && isBuiltinCandidate(candidate),
  );
}

function readRoutesSafely(): ModelGroupRoute[] {
  try {
    return readModelGroupsConfig().routes;
  } catch {
    return [];
  }
}

export interface AuxiliaryRouteRefsPorts {
  resolveLocalRoute(request: ModelGroupResolveRequest): Promise<ModelGroupResolveResult>;
  mayResolve?: () => boolean;
  scope?: () => string;
  now?: () => number;
}

export function createAuxiliaryRouteRefs(ports: AuxiliaryRouteRefsPorts) {
  const scopeOf = ports.scope ?? activeOwnerScopeKey;
  const now = ports.now ?? Date.now;
  const preferred = new Map<string, { scope: string; pin: string | null; at: number }>();
  const refreshing = new Set<string>();

  function refreshPreferred(routeId: string): void {
    const scope = scopeOf();
    const key = `${scope}\u0000${routeId}`;
    const known = preferred.get(key);
    if (refreshing.has(key) || (known && now() - known.at < PREFERRED_TTL_MS)) return;
    if (ports.mayResolve?.() === false) return;
    refreshing.add(key);
    void ports.resolveLocalRoute({
      selection: { type: 'route', id: routeId },
      dryRun: true,
      cachedQuota: true,
      location: { agentDeviceId: null },
    })
      .then((result) => {
        if (scopeOf() !== scope) return;
        preferred.set(key, {
          scope,
          pin: result.outcome === 'routed' && !result.route.agentDeviceId && result.route.agentKind !== 'acp'
            ? pinOf(result.route as BuiltinModelGroupCandidate)
            : null,
          at: now(),
        });
      })
      .catch(() => {
        if (scopeOf() === scope) preferred.set(key, { scope, pin: null, at: now() });
      })
      .finally(() => refreshing.delete(key));
  }

  function localRouteCandidates(routeId: string): BuiltinModelGroupCandidate[] {
    let config: ReturnType<typeof readModelGroupsConfigForSelected>;
    try {
      config = readModelGroupsConfigForSelected();
    } catch {
      return [];
    }
    const target = modelGroupRouteFor(config, { type: 'route', id: routeId }, now());
    if (target.outcome !== 'found') return [];
    return localCandidates(target.route);
  }

  function localRouteCandidatesInPickOrder(routeId: string): BuiltinModelGroupCandidate[] {
    const members = localRouteCandidates(routeId);
    if (members.length === 0) return [];
    refreshPreferred(routeId);
    const first = preferred.get(`${scopeOf()}\u0000${routeId}`)?.pin;
    const at = first ? members.findIndex((candidate) => pinOf(candidate) === first) : -1;
    return at > 0 ? [members[at]!, ...members.filter((_, index) => index !== at)] : members;
  }

  function expandAuxiliaryRouteRef(routeId: string): string[] {
    return [...new Set(localRouteCandidatesInPickOrder(routeId).map(pinOf))];
  }

  function expandAuxiliaryRouteRefStable(routeId: string): string[] {
    return [...new Set(localRouteCandidates(routeId).map(pinOf))];
  }

  function clear(): void {
    preferred.clear();
    refreshing.clear();
  }

  return {
    localRouteCandidatesInPickOrder,
    expandAuxiliaryRouteRef,
    expandAuxiliaryRouteRefStable,
    buildAuxiliaryRouteOptions,
    clear,
  };
}

export function buildAuxiliaryRouteOptions(
  usable: ReadonlyMap<string, Pick<AuxiliaryModelOption, 'modelName' | 'subscription' | 'agentSuffix' | 'icon' | 'routing'>>,
  selected: readonly string[],
): AuxiliaryModelOption[] {
  const options: AuxiliaryModelOption[] = [];
  const knownRoutes = readRoutesSafely();
  for (const route of knownRoutes) {
    const id = encodeAuxiliaryRouteRef(route.id);
    if (route.hidden && !selected.includes(id)) continue;
    const members = localCandidates(route);
    const usableMembers = members.filter((candidate) => usable.has(pinOf(candidate)));
    const head = usableMembers[0] ?? members[0] ?? route.candidates.find(isBuiltinCandidate);
    if (!head) continue;
    const sample = usableMembers.length > 0 ? usable.get(pinOf(head)) : undefined;
    const agentKind = agentOf(head.agentKind);
    options.push({
      id,
      label: route.name,
      group: route.parent?.name ?? route.name,
      providerId: route.parent ? `sroute:${route.parent.id}` : MINE,
      agentKind,
      modelId: route.parent ? head.model : route.id,
      modelName: route.parent ? (sample?.modelName ?? head.model) : route.name,
      budget: false,
      subscription: usableMembers.length > 0 && usableMembers.every((candidate) => usable.get(pinOf(candidate))?.subscription),
      agentSuffix: sample?.agentSuffix ?? '',
      ...(sample?.icon ? { icon: sample.icon } : {}),
      ...(route.parent && sample?.routing ? { routing: sample.routing } : {}),
      available: usableMembers.length > 0,
      route: { kind: route.parent ? 'merged' : 'route', name: route.parent?.name ?? route.name, members: members.length },
    });
  }
  for (const ref of selected) {
    if (!ref.startsWith('route:') || options.some((option) => option.id === ref)) continue;
    const existing = knownRoutes.find((route) => encodeAuxiliaryRouteRef(route.id) === ref);
    const name = existing?.name ?? '';
    options.push({
      id: ref, label: name, group: existing?.parent?.name ?? name, providerId: MINE, agentKind: 'codex',
      modelId: existing ? existing.id : ref, modelName: name,
      budget: false, subscription: false, agentSuffix: '', available: false,
      route: { kind: existing?.parent ? 'merged' : 'route', name: existing?.parent?.name ?? name, members: 0 },
    });
  }
  return options;
}
