import { pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import {
  connectedProvidersForAgent,
  isModelVisible,
  isModelSelectableForNewRoute,
  type ProviderView,
} from '@cindy/model-providers';
import type { GhostAgentModelsResult } from '../../shared/ghost.js';
import type { ModelGroupRoute } from '../../shared/modelGroups.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineModelDisabled,
  isPureHostRoutedPluginEngine,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';

export const GHOST_AGENT_MODELS_CACHE_MS = 60_000;
export const GHOST_AGENT_MODELS_CACHE_MAX_CATALOGS = 64;
export const GHOST_REMOTE_AGENT_MODELS = ['codex', 'claude-code', 'pi'] as const;
export type GhostAgentLocation = { agentDeviceId: string; name: string };
export type GhostAgentLocationsReadResult =
  | { status: 'complete'; locations: GhostAgentLocation[] }
  | { status: 'degraded'; locations: GhostAgentLocation[] };
type GhostAgentModelsOk = Extract<GhostAgentModelsResult, { ok: true }>;

export function projectGhostPluginEngineModels(
  engines: readonly PluginEngineView[],
  options: { respectHidden?: boolean } = {},
): GhostAgentModelsOk['models'] {
  const models: GhostAgentModelsOk['models'] = [];
  const respectHidden = options.respectHidden === true;
  for (const engine of engines) {
    if (engine.suspended || engine.availability.state === 'unavailable' || isPureHostRoutedPluginEngine(engine)) continue;
    const visible = respectHidden ? engine.hidden !== true : true;
    const disabledIds = engine.disabledModels?.map((item) => item.id);
    const harnessName = pluginEngineHarnessName({ ...engine, name: engine.declaredName?.trim() || engine.name });
    const brand = typeof engine.harnessBrand === 'string' && engine.harnessBrand ? engine.harnessBrand : undefined;
    const offered = engine.models.filter((model) => !isPluginEngineModelDisabled(model.id, disabledIds));
    if (offered.length > 0) {
      for (const model of offered) {
        models.push({
          visible,
          id: model.id,
          name: model.displayName,
          agent: 'acp',
          providerId: engine.providerId,
          providerName: engine.name,
          ...(harnessName ? { harnessName } : {}),
          efforts: [...(model.efforts ?? [])],
          defaultEffort: model.defaultEffort ?? null,
          ...(typeof model.description === 'string' && model.description ? { description: model.description } : {}),
          ...(typeof model.group === 'string' && model.group ? { group: model.group } : {}),
          ...(brand ? { icon: brand, logoKind: brand } : {}),
          supportsFastMode: false,
        });
      }
      continue;
    }
    if (engine.defaultModelAllowed !== false && !isPluginEngineModelDisabled(PLUGIN_ENGINE_DEFAULT_MODEL, disabledIds)) {
      models.push({
        visible,
        id: PLUGIN_ENGINE_DEFAULT_MODEL,
        name: engine.name,
        agent: 'acp',
        providerId: engine.providerId,
        providerName: engine.name,
        ...(harnessName ? { harnessName } : {}),
        efforts: [],
        defaultEffort: null,
        ...(typeof engine.description === 'string' && engine.description ? { description: engine.description } : {}),
        ...(brand ? { icon: brand, logoKind: brand } : {}),
        supportsFastMode: false,
      });
    }
  }
  return models;
}

export function projectGhostAgentModels(
  views: ProviderView[],
  availableAgents: readonly string[],
  visibilityOverride: (agent: 'codex' | 'claude-code' | 'pi', providerId: string, modelId: string) => boolean | undefined = () => undefined,
  pluginEngines?: readonly PluginEngineView[],
): GhostAgentModelsResult {
  const models: GhostAgentModelsOk['models'] = [];
  for (const agent of GHOST_REMOTE_AGENT_MODELS) {
    if (!availableAgents.includes(agent)) continue;
    for (const provider of connectedProvidersForAgent(views, agent)) {
      for (const model of provider.models[agent] ?? []) {
        if (!isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }))
          continue;
        models.push({
          visible: isModelVisible(visibilityOverride(agent, provider.id, model.id), model.defaultEnabled),
          id: model.id,
          name: model.name,
          agent,
          providerId: provider.id,
          providerName: provider.name,
          efforts: [...model.efforts],
          defaultEffort: model.defaultEffort,
          ...(typeof model.icon === 'string' && model.icon ? { icon: model.icon } : {}),
          ...(typeof model.group === 'string' && model.group ? { group: model.group } : {}),
          ...(Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
          supportsFastMode: model.supportsFastMode === true,
          ...(model.supportsUltrafastMode === true ? { supportsUltrafastMode: true as const } : {}),
          ...displayNames(model.effortDisplayNames),
          ...(typeof provider.logoKind === 'string' ? { logoKind: provider.logoKind } : {}),
        });
      }
    }
  }
  if (pluginEngines?.length) {
    models.push(...projectGhostPluginEngineModels(pluginEngines, { respectHidden: true }));
  }
  return { ok: true, models };
}

export function projectGhostModelGroups(
  routes: readonly ModelGroupRoute[],
): NonNullable<GhostAgentModelsOk['modelGroups']> {
  return routes
    .filter((route) => !route.hidden)
    .map((route) => ({
      id: route.id,
      name: route.name,
      ...(route.note ? { note: route.note } : {}),
      strategy: route.strategy,
      candidateCount: route.candidates.filter((c) => !c.off).length,
      ...(route.effort ? { effort: route.effort } : {}),
      ...(route.parent ? { parent: { id: route.parent.id, name: route.parent.name } } : {}),
    }));
}

function displayNames(value: Partial<Record<string, string>> | undefined): { effortDisplayNames?: Record<string, string> } {
  const entries = Object.entries(value ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0);
  return entries.length ? { effortDisplayNames: Object.fromEntries(entries) } : {};
}

export function withGhostModelDescriptions(
  result: GhostAgentModelsResult,
  describe: (model: { id: string; group?: string }) => string | undefined,
): GhostAgentModelsResult {
  if (!result.ok) return result;
  return {
    ...result,
    models: result.models.map((model) => {
      if (model.agent === 'acp' && (model.description || model.id === PLUGIN_ENGINE_DEFAULT_MODEL)) return model;
      const description = describe({ id: model.id, ...(model.group ? { group: model.group } : {}) });
      return description ? { ...model, description } : model;
    }),
  };
}

export function createGhostAgentModelsCache(options: { now?: () => number; ttlMs?: number; accessRevision?: (deviceId?: string) => string | undefined } = {}) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? GHOST_AGENT_MODELS_CACHE_MS;
  let locations: { owner: string; at: number; value: GhostAgentLocation[] } | null = null;
  const locationReads = new Map<string, Promise<GhostAgentLocation[] | undefined>>();
  const catalogs = new Map<string, { at: number; value: GhostAgentModelsOk }>();
  const catalogReads = new Map<string, Promise<GhostAgentModelsResult>>();
  const pruneExpiredCatalogs = (at: number) => {
    for (const [key, entry] of catalogs) {
      if (at - entry.at >= ttlMs) catalogs.delete(key);
    }
  };
  const storeCatalog = (key: string, value: GhostAgentModelsOk) => {
    const at = now();
    pruneExpiredCatalogs(at);
    catalogs.delete(key);
    while (catalogs.size >= GHOST_AGENT_MODELS_CACHE_MAX_CATALOGS) {
      const oldestKey = catalogs.keys().next().value;
      if (oldestKey === undefined) break;
      catalogs.delete(oldestKey);
    }
    catalogs.set(key, { at, value });
  };

  return {
    locations(
      owner: string,
      read: () => Promise<GhostAgentLocationsReadResult>,
    ): Promise<GhostAgentLocation[] | undefined> {
      const revision = options.accessRevision?.();
      owner = JSON.stringify([owner, revision]);
      if (locations && locations.owner === owner && now() - locations.at < ttlMs) {
        return Promise.resolve(locations.value);
      }
      const inFlight = locationReads.get(owner);
      if (inFlight) return inFlight;

      let pending: Promise<GhostAgentLocation[] | undefined>;
      pending = Promise.resolve()
        .then(read)
        .then((result) => {
          if (result.status !== 'complete' || revision !== options.accessRevision?.()) return undefined;
          const value = result.locations;
          locations = { owner, at: now(), value };
          return value;
        })
        .catch(() => undefined)
        .finally(() => {
          if (locationReads.get(owner) === pending) locationReads.delete(owner);
        });
      locationReads.set(owner, pending);
      return pending;
    },
    catalog(
      owner: string,
      agentDeviceId: string,
      read: () => Promise<ProviderView[]>,
      readPluginEngines?: () => Promise<readonly PluginEngineView[]>,
    ): Promise<GhostAgentModelsResult> {
      const revision = options.accessRevision?.(agentDeviceId);
      const key = JSON.stringify([owner, agentDeviceId, revision]);
      const requestedAt = now();
      pruneExpiredCatalogs(requestedAt);
      const hit = catalogs.get(key);
      if (hit) {
        catalogs.delete(key);
        catalogs.set(key, hit);
        return Promise.resolve(hit.value);
      }
      const inFlight = catalogReads.get(key);
      if (inFlight) return inFlight;

      let pending: Promise<GhostAgentModelsResult>;
      pending = Promise.allSettled([
        Promise.resolve().then(read),
        readPluginEngines ? Promise.resolve().then(readPluginEngines) : Promise.resolve<readonly PluginEngineView[]>([]),
      ])
        .then(([viewsResult, enginesResult]): GhostAgentModelsResult => {
          if (revision !== options.accessRevision?.(agentDeviceId)) {
            return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model source access changed' };
          }
          const viewsOk = viewsResult.status === 'fulfilled';
          const enginesOk = enginesResult.status === 'fulfilled';
          if (!viewsOk && (!readPluginEngines || !enginesOk)) {
            return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model catalog unavailable' };
          }
          const projected = viewsOk
            ? projectGhostAgentModels(viewsResult.value, GHOST_REMOTE_AGENT_MODELS)
            : ({ ok: true as const, models: [] as GhostAgentModelsOk['models'] });
          if (!projected.ok) return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model catalog unavailable' };
          const pluginModels = enginesOk
            ? projectGhostPluginEngineModels(enginesResult.value, { respectHidden: false })
            : [];
          const value: GhostAgentModelsOk = {
            ok: true,
            models: [...projected.models, ...pluginModels],
            agentDeviceId,
          };
          if (viewsOk && enginesOk) storeCatalog(key, value);
          return value;
        })
        .catch((): GhostAgentModelsResult => ({
          ok: false,
          errorCode: 'NOT_AVAILABLE',
          message: 'Model catalog unavailable',
        }))
        .finally(() => {
          if (catalogReads.get(key) === pending) catalogReads.delete(key);
        });
      catalogReads.set(key, pending);
      return pending;
    },
  };
}
