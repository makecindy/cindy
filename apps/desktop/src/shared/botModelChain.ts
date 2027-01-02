import { normalizeCompanionModelRoute, modelRouteLocationKey, type CompanionModelRoute } from '@cindy/maker-shared/model-route';

export const BOT_MODEL_CHAIN_MAX = 1;

export const BOT_MODEL_CHAIN_INPUT_MAX = 5;

export type BotHarness = CompanionModelRoute['harness'];

export type BotModelRoute = CompanionModelRoute;

export function botModelRouteRuntimeKey(
  route: Pick<BotModelRoute, 'harness' | 'providerId' | 'model' | 'agentDeviceId'>,
): string {
  const agentKind = route.harness === 'claude' ? 'claude-code' : route.harness;
  return `${agentKind}\u0000${route.providerId ?? ''}\u0000${route.model}${modelRouteLocationKey(route.agentDeviceId)}`;
}

export function normalizeBotHarness(value: unknown): BotHarness {
  return value === 'codex' || value === 'pi' || value === 'claude' || value === 'acp' ? value : 'claude';
}

export const normalizeBotModelRoute = normalizeCompanionModelRoute;

export function normalizeBotModelChain(
  value: unknown,
  legacy?: Record<string, unknown> | null,
): BotModelRoute[] {
  const candidates = Array.isArray(value)
    ? value.map(normalizeBotModelRoute).filter((item): item is BotModelRoute => item !== null)
    : [];
  if (candidates.length === 0 && legacy) {
    const single = normalizeBotModelRoute(legacy);
    if (single) candidates.push(single);
  }
  return uniqueBotModelRoutes(candidates).slice(0, BOT_MODEL_CHAIN_MAX);
}

export function parseRemoteBotModelChain(value: unknown): BotModelRoute[] | null {
  if (!Array.isArray(value) || !value.length || value.length > BOT_MODEL_CHAIN_INPUT_MAX
    || value.some(route => !route || normalizeBotHarness(route.harness) !== route.harness)) return null;
  const routes = value.map(normalizeBotModelRoute);
  if (routes.some(route => route === null)) return null;
  if (uniqueBotModelRoutes(routes as BotModelRoute[]).length !== routes.length) return null;
  return normalizeBotModelChain(routes);
}

function uniqueBotModelRoutes(routes: readonly BotModelRoute[]): BotModelRoute[] {
  const seen = new Set<string>();
  return routes.filter((item) => {
    const key = `${item.harness}\u0000${item.providerId ?? ''}\u0000${item.model}${modelRouteLocationKey(item.agentDeviceId)}\u0000${item.modelGroup ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function projectedBotModelOverride(config: Record<string, unknown>, effective: readonly BotModelRoute[]): BotModelRoute[] | null {
  const explicit = readExplicitBotModelChain(config);
  if (!explicit || !effective.length || explicit[0]?.modelGroup !== effective[0]?.modelGroup) return null;
  return [...effective];
}

export function readExplicitBotModelChain(config: Record<string, unknown>): BotModelRoute[] | null {
  const override = normalizeBotModelChain(config.modelChainOverride);
  if (override.length) return override;
  if (config.modelChainOverride === null || config.modelOverride === null) return null;
  const legacy = normalizeBotModelChain(config.modelChain, config);
  return legacy.length ? legacy : null;
}

export function primaryBotModelRoute(
  value: unknown,
  legacy?: Record<string, unknown> | null,
): BotModelRoute | null {
  return normalizeBotModelChain(value, legacy)[0] ?? null;
}

export function botModelRouteIndex(
  chain: readonly BotModelRoute[],
  current: Pick<BotModelRoute, 'harness' | 'model' | 'providerId' | 'agentDeviceId'>,
): number {
  const exact = chain.findIndex((route) =>
    route.harness === current.harness
    && route.model === current.model
    && route.providerId === current.providerId
    && (route.agentDeviceId ?? null) === (current.agentDeviceId ?? null));
  if (exact >= 0) return exact;
  const implicitMatches = chain
    .map((route, index) => ({ route, index }))
    .filter(({ route }) =>
      route.harness === current.harness
      && route.model === current.model
      && route.providerId === null
      && (route.agentDeviceId ?? null) === (current.agentDeviceId ?? null));
  if (implicitMatches.length === 1) return implicitMatches[0]!.index;
  const legacyMatches = chain
    .map((route, index) => ({ route, index }))
    .filter(({ route }) => route.harness === current.harness && route.model === current.model
      && (route.agentDeviceId ?? null) === (current.agentDeviceId ?? null));
  return legacyMatches.length === 1 ? legacyMatches[0]!.index : -1;
}

const range = (from: number, to: number): number[] =>
  Array.from({ length: Math.max(0, to - from) }, (_, at) => from + at);

function fallbackOrder(chain: readonly BotModelRoute[], currentIndex: number): number[] {
  const group = currentIndex >= 0 ? chain[currentIndex]!.modelGroup : undefined;
  if (!group) return range(currentIndex + 1, chain.length);
  let start = currentIndex;
  while (start > 0 && chain[start - 1]!.modelGroup === group) start -= 1;
  let end = currentIndex + 1;
  while (end < chain.length && chain[end]!.modelGroup === group) end += 1;
  return [...range(currentIndex + 1, end), ...range(start, currentIndex), ...range(end, chain.length)];
}

export function nextBotModelRoute(
  value: unknown,
  current: Pick<BotModelRoute, 'harness' | 'model' | 'providerId' | 'agentDeviceId'>,
  visitedRoutes: readonly string[] = [],
  isUsable: (route: BotModelRoute) => boolean = () => true,
): BotModelRoute | null {
  const chain = uniqueBotModelRoutes(Array.isArray(value)
    ? value.map(normalizeBotModelRoute).filter((item): item is BotModelRoute => item !== null)
    : []);
  const currentIndex = botModelRouteIndex(chain, current);
  for (const index of fallbackOrder(chain, currentIndex)) {
    const route = chain[index]!;
    if (!isUsable(route)) continue;
    const runtimeKey = botModelRouteRuntimeKey(route);
    if (visitedRoutes.includes(runtimeKey)) continue;
    return route;
  }
  return null;
}

export function selectBotFallbackRoute(
  chain: readonly BotModelRoute[],
  current: Pick<BotModelRoute, 'harness' | 'model' | 'providerId' | 'agentDeviceId'>,
  visited: readonly string[],
  remoteHostId: string | null | undefined,
  readMergedAccount: (providerId: string) => string | undefined,
  eligibleForSchedule?: (candidate: BotModelRoute) => boolean,
  unavailableDeviceId?: string,
  readOnlyLocal?: boolean,
) {
  const currentIndex = botModelRouteIndex(chain, current);
  if (eligibleForSchedule && currentIndex < 0) return { route: null, routeLocked: undefined };
  const usable = (candidate: BotModelRoute) => {
    if (unavailableDeviceId && candidate.agentDeviceId === unavailableDeviceId) return false;
    if (eligibleForSchedule && !eligibleForSchedule(candidate)) return false;
    if (readOnlyLocal && (candidate.harness === 'acp' || !!candidate.agentDeviceId)) return false;
    if (remoteHostId) return candidate.harness !== 'acp' && candidate.harness === current.harness;
    return candidate.harness === 'acp' || !!candidate.agentDeviceId || !candidate.providerId
      || !readMergedAccount(candidate.providerId);
  };
  const route = nextBotModelRoute(chain, current, visited, usable);
  const routeLocked = !route && !chain.some((candidate, index) => index !== currentIndex && usable(candidate));
  return { route, routeLocked };
}

export function botProfileModelSelectionChanged(previous: Record<string, unknown>, next: Record<string, unknown>): boolean {
  previous = normalizeBotProfileModelChain(previous);
  next = normalizeBotProfileModelChain(next);
  return ['modelChainOverride', 'modelOverride', 'modelChain', 'harness', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode']
    .some((key) => JSON.stringify(previous[key] ?? null) !== JSON.stringify(next[key] ?? null));
}

export function normalizeBotProfileModelChain(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...value };
  if (Object.prototype.hasOwnProperty.call(next, 'modelChain')) {
    const chain = normalizeBotModelChain(next.modelChain);
    if (chain.length === 0 && next.modelChainOverride !== null && next.modelOverride !== null) {
      throw new Error('modelChain must contain at least one valid route');
    }
    const primary = chain[0];
    next.modelChain = chain;
    if (primary) {
      next.harness = primary.harness;
      next.model = primary.model;
      next.providerId = primary.providerId;
      if (primary.agentDeviceId || Object.prototype.hasOwnProperty.call(next, 'agentDeviceId')) {
        next.agentDeviceId = primary.agentDeviceId ?? null;
      }
      next.effort = primary.effort;
      next.fastMode = primary.fastMode;
    }
  }
  if (Array.isArray(next.modelChainOverride)) {
    const override = normalizeBotModelChain(next.modelChainOverride);
    if (override.length === 0) {
      throw new Error('modelChainOverride must contain at least one valid route');
    }
    next.modelChainOverride = override;
  } else if (next.modelChainOverride !== null && next.modelChainOverride !== undefined) {
    throw new Error('modelChainOverride must be an ordered route list or null');
  }
  return next;
}
