import { readRemotePluginEngines, readRemoteVisibleProviders } from '../remote-agent/controller/deviceCatalog.desktop.js';
import { randomUUID } from 'node:crypto';
import {
  effectiveSourceIdForModel,
  isModelVisible,
  isModelSelectableForNewRoute,
  unifiedModelEntries,
  type AgentKind,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';
import type { resolveNewMakerDefaultTuple } from '../../shared/newMakerDefaultTuple.js';
import type { CompanionModelRoute, ModelRoute } from '@cindy/maker-shared/model-route';
import { listPluginEngineViews } from './pluginEnginesIpc.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineEffort,
  isPureHostRoutedPluginEngine,
  matchingHostRoutedPluginHarnesses,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineHostRoutedProviderId,
  pluginEngineKeyFromProviderId,
  resolveHostRoutedPluginHarnessEfforts,
  resolveHostRoutedPluginHarnessModelIds,
  type PluginEngineEffort,
} from '../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { sameAppDefaultModelOverlay, sameModelRoute, type AppDefaultModelOverlay, type AppDefaultModelSelection } from '../../shared/appDefaultModelSelection.js';
import { findModelGroupRoute } from '../../shared/modelGroups.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { getMakerIfReady } from '../maker-host/index.js';
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../maker-host/model-visibility-mirror.js';
import {
  getNewMakerModelTuning,
  getNewMakerRemoteModelTuning,
  getSelectedAppDefaultOverlay,
  getSelectedAppDefaultRoute,
  subscribeNewMakerDefaults,
} from '../maker-host/newMakerDefaultsCache.js';
import { buildAiModelGroupDiscovery } from '../model-groups/aiDiscovery.js';
import { readModelGroupsConfig, readModelGroupsConfigForSelected } from '../model-groups/store.js';

export const APP_DEFAULT_MODEL_GROUP_ID_PREFIX = 'model-group:';
/** Both saved defaults defer a custom route's effort to its own routing configuration. */
export function savedModelChoiceEffortError(
  choice: { route: Pick<BotModelRoute, 'modelGroup'>; efforts: readonly string[] },
  effort: string | undefined,
): string | undefined {
  if (effort === undefined) return;
  if (choice.route.modelGroup) return '自定义路由沿用路由及来源的推理强度；请选择路由时省略 effort，如需更改默认档位请在智能路由设置中修改';
  if (effort !== '' && !choice.efforts.includes(effort)) return '该模型或思考档不可用，请重新查询已启用模型';
}

export interface AppDefaultModelLocation {
  agentDeviceId: string;
  name: string;
}

export interface AppDefaultModelChoice {
  id: string;
  kind?: 'custom_route';
  name?: string;
  note?: string;
  models?: string[];
  strategy?: string;
  route: CompanionModelRoute;
  efforts: string[];
  supportsFastMode: boolean;
  supportsUltrafastMode: boolean;
  teammateOnly?: true;
  engine?: string;
  displayName?: string;
}

export interface AppDefaultModelInspection {
  current: (CompanionModelRoute & { modelGroupName?: string }) | null;
  location: string | null;
  locations?: AppDefaultModelLocation[];
  available: AppDefaultModelChoice[];
  pluginEngineCatalogUnavailable?: true;
}

interface AppDefaultModelLocationDeps {
  listLocations: () => Promise<AppDefaultModelLocation[]>;
  getSelfDeviceId?: () => string | null;
  findShareProviderId?: (shareId: string) => string | undefined;
}

/** A narrow bridge to the existing renderer-owned default, never a second settings file. */
let dispatchSelection: ((selection: AppDefaultModelSelection) => void) | null = null;
export function configureAppDefaultModelSelection(dispatch: typeof dispatchSelection): void {
  dispatchSelection = dispatch;
}

/** Injected by desktop IPC startup to discover remote computers / shares without heavy imports. */
let locationDeps: AppDefaultModelLocationDeps | null = null;
export function configureAppDefaultModelLocations(deps: AppDefaultModelLocationDeps | null): void {
  locationDeps = deps;
}

/** Dry-run resolver for a model group's current pick (model-groups.md §6.2), injected by registerMakerIpc. */
type TaskModelGroupPreview = (groupId: string) => Promise<BotModelRoute | null>;
let previewTaskModelGroup: TaskModelGroupPreview | null = null;
export function configureTaskModelGroupPreview(preview: TaskModelGroupPreview | null): void {
  previewTaskModelGroup = preview;
}

const VALID_AGENT_DEVICE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function isValidAgentDeviceId(value: string): boolean {
  if (!VALID_AGENT_DEVICE_ID.test(value)) return false;
  if (isProviderShareAgentDeviceId(value) && !/^share:[A-Za-z0-9]/.test(value)) return false;
  return true;
}

function parseShareId(deviceId: string): string | null {
  if (!isProviderShareAgentDeviceId(deviceId)) return null;
  const shareId = deviceId.slice('share:'.length);
  return shareId || null;
}

/** Parse a choice id returned by `inspectAppDefaultModel` (3-tuple = local, 4-tuple = remote). */
export function parseAppDefaultModelChoiceId(id: string): {
  harness: CompanionModelRoute['harness'];
  providerId: string | null;
  model: string;
  agentDeviceId: string | null;
} | null {
  let parsed: unknown;
  try { parsed = JSON.parse(id); } catch { return null; }
  if (!Array.isArray(parsed) || (parsed.length !== 3 && parsed.length !== 4)) return null;
  const [harness, providerId, model, deviceId] = parsed;
  if (harness !== 'claude' && harness !== 'codex' && harness !== 'pi' && harness !== 'acp') return null;
  if (providerId !== null && (typeof providerId !== 'string' || !providerId)) return null;
  if (typeof model !== 'string' || !model.trim()) return null;
  if (parsed.length === 4) {
    if (typeof deviceId !== 'string' || !isValidAgentDeviceId(deviceId)) return null;
    return { harness, providerId, model, agentDeviceId: deviceId };
  }
  return { harness, providerId, model, agentDeviceId: null };
}

/** Validate exactly the requested model; recommendations belong to default
 * selection, never to admission of an explicit task or teammate route. */
function resolveAvailableLocalRoute(
  args: Parameters<typeof resolveNewMakerDefaultTuple>[0] & { preferredRoute?: ModelRoute | null },
): ModelRoute | null {
  const preferred = args.preferredRoute;
  // Remote routes are validated against their own authorized catalog below.
  if (!preferred || preferred.agentDeviceId || args.providersLoading || !args.availableAgentsLoaded) return null;
  const agent = preferred.harness === 'claude' ? 'claude-code' : preferred.harness;
  if (!args.availableAgents.has(agent === 'claude-code' ? 'cc' : agent)) return null;
  const providers = args.providers.filter(p => p.connected && !p.suspended && !p.modelDiscoveryFailure)
    .map(p => ({ ...p, models: { ...p.models, [agent]: (p.models[agent] ?? []).filter(m =>
      isModelSelectableForNewRoute(m, { userProvider: p.source === 'user' }) &&
      (args.isModelEnabled?.(agent, p.id, m) ?? m.defaultEnabled !== false)) } }));
  const providerId = effectiveSourceIdForModel(providers, preferred.providerId, preferred.model, agent);
  return providerId ? { ...preferred, providerId } : null;
}

function resolveSupportedFastMode(
  agent: 'claude-code' | 'codex' | 'pi',
  model: { supportsFastMode?: boolean; supportsUltrafastMode?: boolean },
  requested: boolean | 'ultrafast' | undefined,
): boolean | 'ultrafast' {
  if (!requested || model.supportsFastMode !== true) return false;
  if (requested === 'ultrafast') {
    return agent === 'codex' && model.supportsUltrafastMode === true ? 'ultrafast' : false;
  }
  return true;
}

export function availableAppDefaultModels(input: {
  providers: readonly ProviderView[];
  currentRoute?: ModelRoute | null;
  tuning?: (agent: 'claude-code' | 'codex' | 'pi', providerId: string, model: string) => { effort?: string; fastMode?: boolean | 'ultrafast' };
  availableAgents: ReadonlySet<'cc' | 'codex' | 'pi'>;
  enabled: NonNullable<Parameters<typeof resolveAvailableLocalRoute>[0]['isModelEnabled']>;
}) {
  const current = resolveAvailableLocalRoute({ providers: input.providers, providersLoading: false,
    availableAgents: input.availableAgents, availableAgentsLoaded: true,
    preferredRoute: input.currentRoute ?? undefined, isModelEnabled: input.enabled });
  return input.providers.flatMap(provider => (['claude-code', 'codex', 'pi'] as const).flatMap(agent =>
    (provider.models[agent] ?? []).flatMap(model => {
      const remembered = input.tuning?.(agent, provider.id, model.id);
      const route: ModelRoute = { harness: agent === 'claude-code' ? 'claude' : agent,
        providerId: provider.id, model: model.id,
        effort: model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : '',
        fastMode: false };
      if (current && current.harness === route.harness && current.providerId === route.providerId
        && current.model === route.model) {
        if (model.efforts.some(effort => effort === current.effort)) route.effort = current.effort;
        route.fastMode = resolveSupportedFastMode(agent, model, current.fastMode);
      }
      // The picker preference is authoritative for a remembered target, including false Fast.
      if (remembered?.effort !== undefined) route.effort = model.efforts.some(effort => effort === remembered.effort)
        ? remembered.effort : (model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : '');
      if (remembered?.fastMode !== undefined) route.fastMode = resolveSupportedFastMode(agent, model, remembered.fastMode);
      const valid = resolveAvailableLocalRoute({ providers: input.providers, providersLoading: false,
        availableAgents: input.availableAgents, availableAgentsLoaded: true,
        preferredRoute: route, isModelEnabled: input.enabled });
      return valid ? [{ id: JSON.stringify([route.harness, route.providerId, route.model]),
        route, efforts: model.efforts, supportsFastMode: model.supportsFastMode === true,
        supportsUltrafastMode: agent === 'codex' && model.supportsUltrafastMode === true }] : [];
    }),
  ));
}

function availableRemoteBuiltinModels(input: {
  agentDeviceId: string;
  providers: readonly ProviderView[];
  currentRoute?: CompanionModelRoute | null;
  tuning?: (agent: 'claude-code' | 'codex' | 'pi', providerId: string, model: string) => { effort?: string; fastMode?: boolean | 'ultrafast' };
}): AppDefaultModelChoice[] {
  const current = input.currentRoute && input.currentRoute.harness !== 'acp'
    && input.currentRoute.agentDeviceId === input.agentDeviceId
    ? input.currentRoute : null;
  const usableProviders = input.providers.filter(p => p.connected && !p.suspended && !p.modelDiscoveryFailure);
  return usableProviders.flatMap(provider => (['claude-code', 'codex', 'pi'] as const).flatMap(agent => {
    if (!provider.agents.includes(agent)) return [];
    const harness = agent === 'claude-code' ? 'claude' as const : agent;
    return (provider.models[agent] ?? []).flatMap(model => {
      if (!isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })) return [];
      const remembered = input.tuning?.(agent, provider.id, model.id);
      const route: ModelRoute = {
        harness,
        providerId: provider.id,
        model: model.id,
        effort: model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : '',
        fastMode: false,
        agentDeviceId: input.agentDeviceId,
      };
      if (current && current.harness === route.harness && current.providerId === route.providerId
        && current.model === route.model) {
        if (current.effort === '' || model.efforts.some(effort => effort === current.effort)) route.effort = current.effort;
        route.fastMode = resolveSupportedFastMode(agent, model, current.fastMode);
      }
      // Per-device picker preferences are authoritative when switching to a previously configured remote model.
      if (remembered?.effort !== undefined) {
        route.effort = model.efforts.some(effort => effort === remembered.effort)
          ? remembered.effort
          : (model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : '');
      }
      if (remembered?.fastMode !== undefined) {
        route.fastMode = resolveSupportedFastMode(agent, model, remembered.fastMode);
      }
      return [{
        id: JSON.stringify([route.harness, route.providerId, route.model, input.agentDeviceId]),
        route,
        efforts: model.efforts,
        supportsFastMode: model.supportsFastMode === true,
        supportsUltrafastMode: agent === 'codex' && model.supportsUltrafastMode === true,
      }];
    });
  }));
}

/**
 * Available plugin engines as choices for both the application default and teammate chains:
 * available, not hidden on the queried computer, and not suspended/disabled.
 */
export function pluginEngineModelChoices(
  engines: ReturnType<typeof listPluginEngineViews> = listPluginEngineViews(),
  options: {
    agentDeviceId?: string | null;
    currentRoute?: CompanionModelRoute | null;
    hostCatalog?: {
      providers: readonly ProviderView[];
      enabled: (agent: AgentKind, providerId: string, model: CatalogModel) => boolean;
    };
  } = {},
): AppDefaultModelChoice[] {
  const agentDeviceId = options.agentDeviceId || undefined;
  const current = options.currentRoute?.harness === 'acp'
    && (options.currentRoute.agentDeviceId ?? undefined) === agentDeviceId
    ? options.currentRoute : null;
  const selectableEngines = engines.filter(engine =>
    !!pluginEngineKeyFromProviderId(engine.providerId)
    && engine.availability.state !== 'unavailable'
    && !engine.hidden
    && !engine.suspended);
  const standaloneChoices: AppDefaultModelChoice[] = selectableEngines.flatMap(engine => {
    // Pure host-routed plugin harnesses (`models: []` + `hostModelRouting`) only run on Cindy host
    // providers (`acp-plugin:<key>@<hostProviderId>`) and never accept a standalone `default` route.
    if (isPureHostRoutedPluginEngine(engine)) return [];
    // The engine default stays a choice whenever the engine allows it, as the saved-chain check
    // (`resolveAvailableTaskModels`) does: a chain or default saved with it must stay editable once
    // the engine reports its models.
    const models = engine.defaultModelAllowed === false || engine.models.some(model => model.id === PLUGIN_ENGINE_DEFAULT_MODEL)
      ? engine.models
      : [{ id: PLUGIN_ENGINE_DEFAULT_MODEL, displayName: PLUGIN_ENGINE_DEFAULT_MODEL }, ...engine.models];
    return models.map(model => {
      const efforts = (model.efforts ?? []).filter(isPluginEngineEffort);
      let effort: string = model.defaultEffort && efforts.includes(model.defaultEffort) ? model.defaultEffort : '';
      if (current && current.providerId === engine.providerId && current.model === model.id) {
        if (current.effort && efforts.includes(current.effort as PluginEngineEffort)) effort = current.effort;
        else if (current.effort === '') effort = '';
      }
      const route: BotModelRoute = {
        harness: 'acp',
        providerId: engine.providerId,
        model: model.id,
        effort,
        fastMode: false,
        ...(agentDeviceId ? { agentDeviceId } : {}),
      };
      const id = agentDeviceId
        ? JSON.stringify([route.harness, route.providerId, route.model, agentDeviceId])
        : JSON.stringify([route.harness, route.providerId, route.model]);
      return {
        id,
        route,
        efforts,
        supportsFastMode: false,
        supportsUltrafastMode: false,
        engine: engine.name,
        ...(model.displayName && model.displayName !== model.id ? { displayName: model.displayName } : {}),
      };
    });
  });

  if (agentDeviceId || !options.hostCatalog) return standaloneChoices;
  const hostRoutedEngines = selectableEngines.filter(engine =>
    Boolean(engine.hostModelRouting?.protocols.length)
    && !engine.accountProviderOf
    && !engine.key.includes('~'));
  if (hostRoutedEngines.length === 0) return standaloneChoices;

  const { providers, enabled } = options.hostCatalog;
  const providerById = new Map(providers.map(provider => [provider.id, provider]));
  const entries = unifiedModelEntries({
    providers,
    isVisible: (providerId, model, agent) => enabled(agent, providerId, model),
    includeHiddenProviders: true,
    scope: 'draft',
  });
  const seenIds = new Set(standaloneChoices.map(choice => choice.id));
  const hostRoutedChoices: AppDefaultModelChoice[] = [];
  for (const entry of entries) {
    const provider = providerById.get(entry.providerId);
    const matchedEngines = matchingHostRoutedPluginHarnesses(hostRoutedEngines, entry, null, provider);
    for (const engine of matchedEngines) {
      const routedProviderId = pluginEngineHostRoutedProviderId(engine.key, entry.providerId);
      for (const { agent: candidateAgent, modelId: routedModelId } of resolveHostRoutedPluginHarnessModelIds(engine, entry)) {
        const id = JSON.stringify(['acp', routedProviderId, routedModelId]);
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const { efforts, defaultEffort } = resolveHostRoutedPluginHarnessEfforts(engine, entry, candidateAgent ?? entry.recommended);
        let effort: string = defaultEffort;
        if (current && current.providerId === routedProviderId && current.model === routedModelId) {
          if (current.effort && efforts.includes(current.effort as PluginEngineEffort)) effort = current.effort;
          else if (current.effort === '') effort = '';
        }
        const route: BotModelRoute = {
          harness: 'acp',
          providerId: routedProviderId,
          model: routedModelId,
          effort,
          fastMode: false,
        };
        hostRoutedChoices.push({
          id,
          route,
          efforts,
          supportsFastMode: false,
          supportsUltrafastMode: false,
          engine: engine.name,
          ...(entry.displayName && entry.displayName !== routedModelId ? { displayName: entry.displayName } : {}),
        });
      }
    }
  }
  return [...standaloneChoices, ...hostRoutedChoices];
}

/** Compatibility alias for callers that project local plugin engine choices (e.g. Group Cindy fallback). */
export function teammatePluginEngineModelChoices(engines: ReturnType<typeof listPluginEngineViews> = listPluginEngineViews()) {
  return pluginEngineModelChoices(engines);
}

function normalizeRequestedDeviceId(agentDeviceId?: string | null): string | null {
  if (!agentDeviceId || agentDeviceId === 'local') return null;
  const trimmed = agentDeviceId.trim();
  if (!trimmed || trimmed === 'local') return null;
  const selfId = locationDeps?.getSelfDeviceId?.();
  if (selfId && trimmed === selfId) return null;
  return trimmed;
}

async function readLocationsSafe(): Promise<AppDefaultModelLocation[]> {
  if (!locationDeps) return [];
  return locationDeps.listLocations().catch(() => []);
}

async function readLocalSelection(options: { includeLocations?: boolean } = {}) {
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('账号已变化，请重新查询');
  };
  assertOwner();
  await waitForModelVisibilityMirror();
  const [providers, locations] = await Promise.all([
    getDesktopProviderService().listProviders({ allowSideEffects: false }),
    options.includeLocations ? readLocationsSafe() : Promise.resolve(undefined),
  ]);
  assertOwner();
  const current = getSelectedAppDefaultRoute(owner) ?? null;
  const currentOverlay = getSelectedAppDefaultOverlay(owner);
  const localBuiltinCurrent = current && current.harness !== 'acp' && !current.agentDeviceId ? current : null;
  const inputs = {
    providers,
    currentRoute: localBuiltinCurrent,
    tuning: (agent, providerId, model) => getNewMakerModelTuning(owner, agent, providerId, model),
    availableAgents: new Set((getMakerIfReady()?.listAvailableAgents() ?? []).map(agent => agent === 'claude-code' ? 'cc' : agent)),
    enabled: (agent, providerId, model) => isModelVisible(getModelVisibilityOverride(agent, providerId, model.id), model.defaultEnabled),
  } satisfies Parameters<typeof availableAppDefaultModels>[0];
  const builtinAvailable = availableAppDefaultModels(inputs);
  const pluginAvailable = pluginEngineModelChoices(listPluginEngineViews(), {
    currentRoute: current,
    hostCatalog: { providers, enabled: inputs.enabled },
  });
  const available: AppDefaultModelChoice[] = [...builtinAvailable, ...pluginAvailable];
  return { owner, assertOwner, current, currentOverlay, location: null as string | null, locations, available, builtinAvailable, inputs };
}

async function readRemoteSelection(
  agentDeviceId: string,
  options: {
    includeLocations?: boolean;
    scope?: 'all' | 'builtin' | 'acp';
    includeDeviceName?: boolean;
    live?: boolean;
    preSend?: () => void;
  } = {},
) {
  if (!isValidAgentDeviceId(agentDeviceId)) throw new Error('无效的模型位置');
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('账号已变化，请重新查询');
  };
  assertOwner();
  options.preSend?.();
  const scope = options.scope ?? 'all';
  const shareId = parseShareId(agentDeviceId);
  const shareProviderId = shareId ? locationDeps?.findShareProviderId?.(shareId) : undefined;
  const isPluginOnlyShare = Boolean(shareProviderId && pluginEngineKeyFromProviderId(shareProviderId));
  const isBuiltinOnlyShare = Boolean(shareProviderId && !pluginEngineKeyFromProviderId(shareProviderId));

  const wantBuiltin = scope !== 'acp' && !isPluginOnlyShare;
  const wantPlugin = scope !== 'builtin' && !isBuiltinOnlyShare;
  if (!wantBuiltin && !wantPlugin) {
    throw new Error('该模型位置不支持所选引擎，请重新查询可用模型');
  }

  const preSend = () => {
    assertOwner();
    options.preSend?.();
  };
  const remoteReadOptions = {
    ...(options.live ? { live: true } : {}),
    preSend,
  };

  const [builtinResult, pluginResult, locations] = await Promise.all([
    wantBuiltin
      ? readRemoteVisibleProviders(agentDeviceId, remoteReadOptions).then(
        catalog => ({ ok: true as const, catalog }),
        error => ({ ok: false as const, error }),
      )
      : Promise.resolve(null),
    wantPlugin
      ? readRemotePluginEngines(agentDeviceId, remoteReadOptions).then(
        engines => ({ ok: true as const, engines }),
        error => ({ ok: false as const, error }),
      )
      : Promise.resolve(null),
    options.includeLocations || options.includeDeviceName ? readLocationsSafe() : Promise.resolve(undefined),
  ]);
  assertOwner();
  options.preSend?.();

  const builtinFresh = builtinResult?.ok === true && (!options.live || !builtinResult.catalog.stale);
  const pluginOk = pluginResult?.ok === true;
  if (wantBuiltin && builtinResult?.ok === true && options.live && builtinResult.catalog.stale) {
    throw new Error('所选远程模型位置离线或目录已过期，请确认该电脑在线后重试');
  }
  if ((wantBuiltin && !builtinFresh) && (!wantPlugin || !pluginOk)) {
    throw new Error('所选远程模型位置不可用，请确认该电脑在线且已开放远程调用');
  }
  if (!wantBuiltin && wantPlugin && !pluginOk) {
    throw new Error('所选远程插件引擎不可用，请确认该电脑在线且已开放远程使用');
  }

  const current = getSelectedAppDefaultRoute(owner) ?? null;
  const currentOverlay = getSelectedAppDefaultOverlay(owner);
  const builtinAvailable = builtinFresh && builtinResult?.ok
    ? availableRemoteBuiltinModels({
      agentDeviceId,
      providers: builtinResult.catalog.views,
      currentRoute: current,
      tuning: (agent, providerId, model) => getNewMakerRemoteModelTuning(owner, agentDeviceId, agent, providerId, model),
    })
    : [];
  const pluginAvailable = pluginOk
    ? pluginEngineModelChoices(pluginResult.engines, { agentDeviceId, currentRoute: current })
    : [];
  const pluginEngineCatalogUnavailable = wantPlugin && !pluginOk ? true as const : undefined;
  const deviceName = locations?.find(loc => loc.agentDeviceId === agentDeviceId)?.name;

  return {
    owner,
    assertOwner,
    current,
    currentOverlay,
    location: agentDeviceId,
    locations: options.includeLocations ? locations : undefined,
    deviceName,
    available: [...builtinAvailable, ...pluginAvailable],
    ...(pluginEngineCatalogUnavailable ? { pluginEngineCatalogUnavailable } : {}),
  };
}

type CustomRouteAppModelChoice = AppDefaultModelChoice & {
  kind: 'custom_route';
  name: string;
  models: string[];
  strategy: string;
};

async function customRouteModelChoices(
  providers: readonly ProviderView[],
  assertOwner: () => void,
): Promise<CustomRouteAppModelChoice[]> {
  let config;
  try {
    config = readModelGroupsConfig();
  } catch {
    return [];
  }
  const discovery = buildAiModelGroupDiscovery(config, { providers });
  if (discovery.customRoutes.length === 0) return [];
  const results = await Promise.all(discovery.customRoutes.map(async (summary): Promise<CustomRouteAppModelChoice | null> => {
    let preview: BotModelRoute | null = null;
    if (previewTaskModelGroup) {
      preview = await previewTaskModelGroup(summary.id).catch(() => null);
      assertOwner();
      if (!preview) return null;
    } else {
      const route = config.routes.find((item) => item.id === summary.id && !item.parent);
      const first = route?.candidates.find((c) => !c.off && c.agentKind !== 'acp');
      if (!first) return null;
      preview = {
        harness: first.agentKind === 'cc' ? 'claude' : first.agentKind === 'codex' ? 'codex' : 'pi',
        providerId: first.providerId,
        ...(first.agentDeviceId ? { agentDeviceId: first.agentDeviceId } : {}),
        model: first.model,
        effort: first.effort ?? route?.effort ?? '',
        fastMode: false,
      };
    }
    const route: BotModelRoute = { ...preview, modelGroup: summary.id };
    return {
      id: `${APP_DEFAULT_MODEL_GROUP_ID_PREFIX}${summary.id}`,
      kind: 'custom_route',
      name: summary.name,
      ...(summary.note ? { note: summary.note } : {}),
      models: summary.models,
      strategy: summary.strategy,
      route,
      efforts: [],
      supportsFastMode: false,
      supportsUltrafastMode: false,
      ...(route.harness === 'acp' ? { teammateOnly: true as const } : {}),
    };
  }));
  return results.filter((entry): entry is CustomRouteAppModelChoice => entry !== null);
}

function enrichCurrentWithModelGroupName<T extends CompanionModelRoute | null>(
  current: T,
): (T extends null ? null : T & { modelGroupName?: string }) {
  if (!current || !current.modelGroup) return current as never;
  try {
    const matched = findModelGroupRoute(readModelGroupsConfigForSelected(), { type: 'route', id: current.modelGroup });
    if (matched?.name) return { ...current, modelGroupName: matched.name } as never;
  } catch {}
  return current as never;
}

export async function inspectAppDefaultModel(options: {
  agentDeviceId?: string | null;
  includeLocations?: boolean;
  includeCustomRoutes?: boolean;
  live?: boolean;
  preSend?: () => void;
} = {}): Promise<AppDefaultModelInspection> {
  const targetDeviceId = normalizeRequestedDeviceId(options.agentDeviceId);
  if (targetDeviceId) {
    const state = await readRemoteSelection(targetDeviceId, {
      includeLocations: options.includeLocations,
      live: options.live,
      preSend: options.preSend,
    });
    return {
      current: enrichCurrentWithModelGroupName(state.current),
      location: state.location,
      ...(state.locations !== undefined ? { locations: state.locations } : {}),
      available: state.available,
      ...(state.pluginEngineCatalogUnavailable ? { pluginEngineCatalogUnavailable: true as const } : {}),
    };
  }
  const state = await readLocalSelection({ includeLocations: options.includeLocations });
  const customChoices = options.includeCustomRoutes
    ? (await customRouteModelChoices(state.inputs.providers, state.assertOwner))
      .filter((entry) => !entry.teammateOnly && entry.route.harness !== 'acp')
    : [];
  state.assertOwner();
  return {
    current: enrichCurrentWithModelGroupName(state.current),
    location: state.location,
    ...(state.locations !== undefined ? { locations: state.locations } : {}),
    available: [...customChoices, ...state.available],
  };
}

/** Model choices for a teammate's own chain: custom routes first on local, unified with built-in and plugin engines across locations. */
export async function inspectTeammateModelChoices(options: {
  agentDeviceId?: string | null;
  includeLocations?: boolean;
  live?: boolean;
  preSend?: () => void;
} = {}): Promise<AppDefaultModelInspection> {
  const targetDeviceId = normalizeRequestedDeviceId(options.agentDeviceId);
  if (targetDeviceId) {
    return inspectAppDefaultModel(options);
  }
  const state = await readLocalSelection({ includeLocations: options.includeLocations });
  const customChoices = await customRouteModelChoices(state.inputs.providers, state.assertOwner);
  state.assertOwner();
  return {
    current: enrichCurrentWithModelGroupName(state.current),
    location: state.location,
    ...(state.locations !== undefined ? { locations: state.locations } : {}),
    available: [...customChoices, ...state.available],
  };
}

/**
 * 把伙伴模型选择（get_app_default_model 的 route id + 可选推理强度 / Fast）解析成要保存的伙伴路由。
 * 伙伴单独设置（update_teammate_profile）与伙伴默认模型（设置分类 teammate-default-model）共用，
 * 与界面同一份可选目录与校验：不在可选目录、重复、Fast 不支持或推理强度不合法都整份拒绝。
 */
export async function resolveTeammateModelSelections(
  selections: readonly TaskModelSelection[],
  guards: { assertOwner: () => void; preSend?: () => void; inspect?: typeof inspectTeammateModelChoices },
): Promise<{ ok: true; routes: BotModelRoute[] } | { ok: false; reason: 'unavailable' | 'effort'; message: string }> {
  if (!selections.length || selections.length > 5) return { ok: false, reason: 'unavailable', message: 'Invalid model chain' };
  const locationIds = new Set<string | null>();
  for (const selection of selections) {
    if (selection.id.startsWith(APP_DEFAULT_MODEL_GROUP_ID_PREFIX)) {
      locationIds.add(null);
      continue;
    }
    const parsed = parseAppDefaultModelChoiceId(selection.id);
    if (!parsed) return { ok: false, reason: 'unavailable', message: 'Model route or settings are unavailable' };
    locationIds.add(parsed.agentDeviceId);
  }
  const catalogByLocation = new Map<string | null, AppDefaultModelInspection['available']>();
  const preSend = () => {
    guards.assertOwner();
    guards.preSend?.();
  };
  for (const agentDeviceId of locationIds) {
    const { available } = await (guards.inspect ?? inspectTeammateModelChoices)({ agentDeviceId, live: Boolean(agentDeviceId), preSend });
    guards.assertOwner();
    catalogByLocation.set(agentDeviceId, available);
  }
  const seen = new Set<string>();
  const routes: BotModelRoute[] = [];
  for (const selection of selections) {
    const targetLocation = selection.id.startsWith(APP_DEFAULT_MODEL_GROUP_ID_PREFIX)
      ? null
      : parseAppDefaultModelChoiceId(selection.id)!.agentDeviceId;
    const choice = catalogByLocation.get(targetLocation)?.find(item => item.id === selection.id);
    if (!choice || seen.has(selection.id)
      || (selection.fastMode && (!choice.supportsFastMode || (selection.fastMode === 'ultrafast' && !choice.supportsUltrafastMode)))) {
      return { ok: false, reason: 'unavailable', message: 'Model route or settings are unavailable' };
    }
    const effortError = savedModelChoiceEffortError(choice, selection.effort);
    if (effortError) return { ok: false, reason: 'effort', message: effortError };
    seen.add(selection.id);
    routes.push({ ...choice.route,
      ...(selection.effort !== undefined ? { effort: selection.effort } : {}),
      ...(selection.fastMode !== undefined ? { fastMode: choice.route.harness === 'acp' ? false : selection.fastMode } : {}),
    });
  }
  return { ok: true, routes };
}

export interface TaskModelSelection {
  id: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}

/** Resolve one per-task built-in selection from the live local catalog; never mutate picker/default preferences. */
export async function resolveTaskModelSelection(selection: TaskModelSelection): Promise<ModelRoute> {
  const { builtinAvailable } = await readLocalSelection();
  const option = builtinAvailable.find(entry => entry.id === selection.id);
  if (!option) throw new Error('任务模型已不可用，请重新查询可用模型');
  if (selection.effort !== undefined && !option.efforts.some(effort => effort === selection.effort)) {
    throw new Error('任务模型不支持所选思考深度，请重新选择');
  }
  if (selection.fastMode && (!option.supportsFastMode || (selection.fastMode === 'ultrafast' && !option.supportsUltrafastMode))) {
    throw new Error('任务模型不支持 Fast，请重新选择');
  }
  return { ...option.route,
    ...(selection.effort !== undefined ? { effort: selection.effort } : {}),
    ...(selection.fastMode !== undefined ? { fastMode: selection.fastMode } : {}),
  };
}

/** Resolve legacy implicit sources using the ordinary default policy, without persisting changes. */
export async function resolveAvailableTaskModels(routes: readonly BotModelRoute[]): Promise<Array<BotModelRoute | null>> {
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) throw new Error('Account changed during model lookup');
  };
  let localPromise: Promise<Awaited<ReturnType<typeof readLocalSelection>>> | null = null;
  const readLocal = () => (localPromise ??= readLocalSelection());
  const localEngines = routes.some(route => route.harness === 'acp' && !route.agentDeviceId) ? listPluginEngineViews() : [];
  const remoteEngineCatalogs = new Map<string, Promise<typeof localEngines>>();
  const readEngines = (deviceId: string) => {
    let pending = remoteEngineCatalogs.get(deviceId);
    if (!pending) {
      assertOwner();
      pending = readRemotePluginEngines(deviceId).catch(() => []);
      remoteEngineCatalogs.set(deviceId, pending);
    }
    return pending;
  };
  const groupPreviews = new Map<string, Promise<BotModelRoute | null>>();
  const previewGroup = (groupId: string) => {
    let pending = groupPreviews.get(groupId);
    if (!pending) {
      assertOwner();
      pending = previewTaskModelGroup
        ? previewTaskModelGroup(groupId).catch(() => { assertOwner(); return null; })
        : Promise.resolve(null);
      groupPreviews.set(groupId, pending);
    }
    return pending;
  };
  assertOwner();
  return Promise.all(routes.map(async route => {
    // A route carrying a usable model group passes admission on the group's current pick
    // even when its saved fallback model is stale or hidden in its individual provider (model-groups.md §6.2).
    if (route.modelGroup) {
      const picked = await previewGroup(route.modelGroup);
      assertOwner();
      if (picked) return { ...picked, modelGroup: route.modelGroup };
    }
    if (route.harness === 'acp') {
      if (route.fastMode) return null;
      if (!route.agentDeviceId && pluginEngineHostProviderIdFromProviderId(route.providerId)) {
        const local = await readLocal();
        assertOwner();
        const choice = local.available.find(item => item.route.harness === 'acp'
          && !item.route.agentDeviceId
          && item.route.providerId === route.providerId
          && item.route.model === route.model);
        if (!choice) return null;
        if (route.effort && (!isPluginEngineEffort(route.effort) || !choice.efforts.includes(route.effort))) return null;
        return route;
      }
      const engines = route.agentDeviceId ? await readEngines(route.agentDeviceId) : localEngines;
      assertOwner();
      const engine = engines.find(item => item.providerId === route.providerId
        && item.availability.state !== 'unavailable' && !item.suspended);
      if (!engine || isPureHostRoutedPluginEngine(engine)) return null;
      const offered = engine.models.find(model => model.id === route.model);
      if (!offered && (route.model !== PLUGIN_ENGINE_DEFAULT_MODEL || engine.defaultModelAllowed === false)) return null;
      if (route.effort && (!isPluginEngineEffort(route.effort) || !offered?.efforts?.includes(route.effort))) return null;
      return route;
    }
    if (route.agentDeviceId) {
      const { readRemoteProviderRoute } = await import('../remote-agent/controller/deviceCatalog.desktop.js');
      // An unavailable saved source must leave the form open for reselection.
      // Owner changes still invalidate the whole read, including failed requests.
      const assertOwner = () => {
        if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) throw new Error('账号已变化，请重新选择');
      };
      assertOwner();
      const resolved = await readRemoteProviderRoute({
        agentDeviceId: route.agentDeviceId, agentKind: route.harness === 'claude' ? 'claude-code' : route.harness,
        providerId: route.providerId, model: route.model,
      }).catch(() => { assertOwner(); return null; });
      assertOwner();
      if (!resolved) return null;
      const { provider, model } = resolved;
      if ((route.effort && !model.efforts.some(effort => effort === route.effort)) || (route.fastMode && !model.supportsFastMode)) return null;
      return { ...route, providerId: provider.id };
    }
    const local = await readLocal();
    assertOwner();
    const { builtinAvailable, inputs } = local;
    const resolved = resolveAvailableLocalRoute({ providers: inputs.providers, providersLoading: false,
      availableAgents: inputs.availableAgents, availableAgentsLoaded: true,
      preferredRoute: route, isModelEnabled: inputs.enabled });
    if (!resolved) return null;
    const entry = builtinAvailable.find(item => item.route.harness === resolved.harness
      && item.route.model === resolved.model && item.route.providerId === resolved.providerId);
    return entry && (!resolved.effort || entry.efforts.some(effort => effort === resolved.effort))
      && (!resolved.fastMode || entry.supportsFastMode) ? resolved : null;
  }));
}

/** Check a saved full route without changing the application or teammate's primary model. */
export async function validateTaskModel(route: BotModelRoute): Promise<boolean> {
  return !!(await resolveAvailableTaskModels([route]))[0];
}

/** Wait for a fresh owner-fenced mirror after the real setter persisted the selected route. */
export async function changeAppDefaultModel(
  id: string,
  effort?: string,
  assertCaller: () => void | Promise<void> = () => {},
  fastMode?: boolean | 'ultrafast',
  preSend?: () => void,
) {
  await assertCaller();
  preSend?.();
  const isCustomRouteId = id.startsWith(APP_DEFAULT_MODEL_GROUP_ID_PREFIX);
  const parsed = isCustomRouteId ? null : parseAppDefaultModelChoiceId(id);
  const selfId = locationDeps?.getSelfDeviceId?.();
  if (!isCustomRouteId && (!parsed || (parsed.agentDeviceId && selfId && parsed.agentDeviceId === selfId))) {
    throw new Error('该模型或思考档不可用，请重新查询已启用模型');
  }
  const state = parsed?.agentDeviceId
    ? await readRemoteSelection(parsed.agentDeviceId, {
      scope: parsed.harness === 'acp' ? 'acp' : 'builtin',
      includeDeviceName: parsed.harness !== 'acp',
      live: true,
      preSend,
    })
    : await readLocalSelection();
  await assertCaller();
  let choice: AppDefaultModelChoice | undefined = state.available.find(item => item.id === id);
  if (!choice && isCustomRouteId && 'inputs' in state) {
    const custom = (await customRouteModelChoices(state.inputs.providers, state.assertOwner))
      .find((item) => item.id === id && !item.teammateOnly && item.route.harness !== 'acp');
    await assertCaller();
    if (custom && custom.route.harness !== 'acp') {
      choice = custom;
    }
  }
  if (!choice) throw new Error('该模型或思考档不可用，请重新查询已启用模型');
  const effortError = savedModelChoiceEffortError(choice, effort);
  if (effortError) throw new Error(effortError);
  if (fastMode && (!choice.supportsFastMode || (fastMode === 'ultrafast' && !choice.supportsUltrafastMode)))
    throw new Error('该模型不支持所选 Fast 档位，请重新查询');
  const route: CompanionModelRoute = {
    ...choice.route,
    ...(effort !== undefined ? { effort } : {}),
    ...(fastMode !== undefined ? { fastMode: choice.route.harness === 'acp' ? false : fastMode } : {}),
  };
  const targetOverlay: AppDefaultModelOverlay = {
    modelGroupId: route.modelGroup ?? null,
    pluginModel: null,
  };
  if (!dispatchSelection) throw new Error('客户端默认模型设置入口尚未就绪');
  state.assertOwner();
  await assertCaller();
  const dispatch = dispatchSelection;
  const deviceName = 'deviceName' in state ? state.deviceName : undefined;
  await new Promise<void>((resolve, reject) => {
    const requestId = randomUUID();
    const expiresAt = Date.now() + 5000;
    const timer = setTimeout(() => { off(); reject(new Error('未确认默认模型已保存，请查询当前设置后重试')); }, 5000);
    const off = subscribeNewMakerDefaults((confirmedRequestId) => {
      try {
        state.assertOwner();
        if (confirmedRequestId !== requestId) return;
        if (!sameModelRoute(getSelectedAppDefaultRoute(state.owner), route)) return;
        if (!sameAppDefaultModelOverlay(getSelectedAppDefaultOverlay(state.owner), targetOverlay)) return;
        clearTimeout(timer); off(); resolve();
      } catch (error) { clearTimeout(timer); off(); reject(error); }
    });
    try {
      dispatch({
        requestId,
        route,
        expectedRoute: state.current,
        expectedOverlay: state.currentOverlay,
        ...(deviceName ? { deviceName } : {}),
        ownerStamp: getActiveDataOwnerPushStamp(),
        expiresAt,
      });
    } catch (error) { clearTimeout(timer); off(); reject(error); }
  });
  state.assertOwner();
  await assertCaller();
  const current = getSelectedAppDefaultRoute(state.owner);
  if (!sameModelRoute(current, route)
    || !sameAppDefaultModelOverlay(getSelectedAppDefaultOverlay(state.owner), targetOverlay)) {
    throw new Error('默认模型已被其他操作改变，请重新查询');
  }
  return { current: choice.name ? { ...route, modelGroupName: choice.name } : route };
}
