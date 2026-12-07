import { normalizeCompanionModelRoute, modelRouteLocationKey, type CompanionModelRoute } from '@cindy/maker-shared/model-route';

/**
 * 伙伴只用一个模型(或一条智能路由)：2026-11-26 用户裁决取消备用模型，想要出问题时自动换来源就选一条智能路由，
 * 由路由接替(model-groups.md §6.2)。存下、生效、展示都只认第一条。
 */
export const BOT_MODEL_CHAIN_MAX = 1;

/**
 * 旧版电脑、手机、云端记录与 Agent 工具仍可能发来最多 5 条(原来的首选 + 备用)：照样接受，不让保存失败，只用第一条。
 */
export const BOT_MODEL_CHAIN_INPUT_MAX = 5;

export type BotHarness = CompanionModelRoute['harness'];

export type BotModelRoute = CompanionModelRoute;

/** Runtime-control uses the same full route identity as the Bot editor. */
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

/**
 * Read the ordered route chain while preserving every legacy single-model Bot.
 * Duplicate routes are dropped because retrying the same endpoint cannot recover it.
 */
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

/** A remote form must save every submitted route, in order, or reject the entire edit. */
export function parseRemoteBotModelChain(value: unknown): BotModelRoute[] | null {
  if (!Array.isArray(value) || !value.length || value.length > BOT_MODEL_CHAIN_INPUT_MAX
    || value.some(route => !route || normalizeBotHarness(route.harness) !== route.harness)) return null;
  // 每一条都要合法、互不重复(旧版表单发来的备用项也一样；#12944：不同写法归成同一条路由时不悄悄丢掉一项)，
  // 否则整份拒绝；合法时只存第一条。
  const routes = value.map(normalizeBotModelRoute);
  if (routes.some(route => route === null)) return null;
  if (uniqueBotModelRoutes(routes as BotModelRoute[]).length !== routes.length) return null;
  return normalizeBotModelChain(routes);
}

/** A group entry and a plain route with the same fallback model are different choices. */
function uniqueBotModelRoutes(routes: readonly BotModelRoute[]): BotModelRoute[] {
  const seen = new Set<string>();
  return routes.filter((item) => {
    const key = `${item.harness}\u0000${item.providerId ?? ''}\u0000${item.model}${modelRouteLocationKey(item.agentDeviceId)}\u0000${item.modelGroup ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function primaryBotModelRoute(
  value: unknown,
  legacy?: Record<string, unknown> | null,
): BotModelRoute | null {
  return normalizeBotModelChain(value, legacy)[0] ?? null;
}

/**
 * Where the current route sits in the companion's chain, or -1 when the chain
 * does not contain it (for example a task whose model the user chose).
 */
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
  // A null provider is a single explicit "let the harness resolve it" route,
  // not a wildcard over every source serving the same model. Prefer a real
  // provider match above; only use this legacy/default route when unique.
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

/**
 * The order to try after the current route. A model group expands into consecutive
 * routes tagged with its id and its strategy may have started anywhere in them, so
 * the rest of that group (wrapping to the ones before the current) comes first.
 */
function fallbackOrder(chain: readonly BotModelRoute[], currentIndex: number): number[] {
  const group = currentIndex >= 0 ? chain[currentIndex]!.modelGroup : undefined;
  if (!group) return range(currentIndex + 1, chain.length);
  let start = currentIndex;
  while (start > 0 && chain[start - 1]!.modelGroup === group) start -= 1;
  let end = currentIndex + 1;
  while (end < chain.length && chain[end]!.modelGroup === group) end += 1;
  return [...range(currentIndex + 1, end), ...range(start, currentIndex), ...range(end, chain.length)];
}

/**
 * Select the next explicit route; never invent one from the global catalog.
 * The chain may be one already expanded from model groups, so it is not cut to
 * BOT_MODEL_CHAIN_MAX here (that limit is for what the owner saves).
 */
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

/** The candidate and whether the companion has any alternative for this execution location. */
export function selectBotFallbackRoute(
  chain: readonly BotModelRoute[],
  current: Pick<BotModelRoute, 'harness' | 'model' | 'providerId' | 'agentDeviceId'>,
  visited: readonly string[],
  remoteHostId: string | null | undefined,
  readMergedAccount: (providerId: string) => string | undefined,
  eligibleForSchedule?: (candidate: BotModelRoute) => boolean,
  unavailableDeviceId?: string,
) {
  const currentIndex = botModelRouteIndex(chain, current);
  if (eligibleForSchedule && currentIndex < 0) return { route: null, routeLocked: undefined };
  const usable = (candidate: BotModelRoute) => {
    if (unavailableDeviceId && candidate.agentDeviceId === unavailableDeviceId) return false;
    if (eligibleForSchedule && !eligibleForSchedule(candidate)) return false;
    if (remoteHostId) return candidate.harness !== 'acp' && candidate.harness === current.harness;
    // A plugin or another device owns its provider namespace. Placement here describes local accounts.
    return candidate.harness === 'acp' || !!candidate.agentDeviceId || !candidate.providerId
      || !readMergedAccount(candidate.providerId);
  };
  const route = nextBotModelRoute(chain, current, visited, usable);
  const routeLocked = !route && !chain.some((candidate, index) => index !== currentIndex && usable(candidate));
  return { route, routeLocked };
}

/** A saved model selection supersedes an earlier runtime-only fallback. */
export function botProfileModelSelectionChanged(previous: Record<string, unknown>, next: Record<string, unknown>): boolean {
  // Legacy profiles may contain only modelChain. Compare the same canonical
  // shape the settings save uses, so adding mirror fields is not a model edit.
  previous = normalizeBotProfileModelChain(previous);
  next = normalizeBotProfileModelChain(next);
  return ['modelChainOverride', 'modelOverride', 'modelChain', 'harness', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode']
    .some((key) => JSON.stringify(previous[key] ?? null) !== JSON.stringify(next[key] ?? null));
}

/** Main-owned persistence boundary for the ordered Bot runtime routes. */
export function normalizeBotProfileModelChain(
  value: Record<string, unknown>,
): Record<string, unknown> {
  // `taskModelOverride` (the retired teammate task model) is not read here: a stored value stays as
  // it is, opaque, so a profile carrying it loads and saves, and the cloud still carries it for an
  // older computer (companion-cloud/capabilities.ts).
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
      // The scalar fields mirror the first route, including returning to this
      // computer. Do not introduce a new field into untouched legacy local profiles.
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
