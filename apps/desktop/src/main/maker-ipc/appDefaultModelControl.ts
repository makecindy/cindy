import { readRemotePluginEngines } from '../remote-agent/controller/deviceCatalog.desktop.js';
import { randomUUID } from 'node:crypto';
import { effectiveSourceIdForModel, isModelVisible, isModelSelectableForNewRoute, type ProviderView } from '@cindy/model-providers';
import type { resolveNewMakerDefaultTuple } from '../../shared/newMakerDefaultTuple.js';
import type { ModelRoute } from '@cindy/maker-shared/model-route';
import { listPluginEngineViews } from './pluginEnginesIpc.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL, isPluginEngineEffort } from '../../shared/pluginEngines.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { sameModelRoute, type AppDefaultModelSelection } from '../../shared/appDefaultModelSelection.js';
import { findModelGroupRoute } from '../../shared/modelGroups.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { getMakerIfReady } from '../maker-host/index.js';
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../maker-host/model-visibility-mirror.js';
import { getNewMakerModelTuning, getSelectedNewMakerRoute, subscribeNewMakerDefaults } from '../maker-host/newMakerDefaultsCache.js';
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

/** A narrow bridge to the existing renderer-owned default, never a second settings file. */
let dispatchSelection: ((selection: AppDefaultModelSelection) => void) | null = null;
export function configureAppDefaultModelSelection(dispatch: typeof dispatchSelection): void {
  dispatchSelection = dispatch;
}

/** Dry-run resolver for a model group's current pick (model-groups.md §6.2), injected by registerMakerIpc. */
type TaskModelGroupPreview = (groupId: string) => Promise<BotModelRoute | null>;
let previewTaskModelGroup: TaskModelGroupPreview | null = null;
export function configureTaskModelGroupPreview(preview: TaskModelGroupPreview | null): void {
  previewTaskModelGroup = preview;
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
        route.fastMode = model.supportsFastMode === true && current.fastMode;
      }
      // The picker preference is authoritative for a remembered target, including false Fast.
      if (remembered?.effort !== undefined) route.effort = model.efforts.some(effort => effort === remembered.effort)
        ? remembered.effort : (model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : '');
      if (remembered?.fastMode !== undefined) route.fastMode = model.supportsFastMode === true && remembered.fastMode;
      const valid = resolveAvailableLocalRoute({ providers: input.providers, providersLoading: false,
        availableAgents: input.availableAgents, availableAgentsLoaded: true,
        preferredRoute: route, isModelEnabled: input.enabled });
      return valid ? [{ id: JSON.stringify([route.harness, route.providerId, route.model]),
        route, efforts: model.efforts, supportsFastMode: model.supportsFastMode === true,
        supportsUltrafastMode: agent === 'codex' && model.supportsUltrafastMode === true }] : [];
    }),
  ));
}

async function readSelection() {
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('账号已变化，请重新查询');
  };
  assertOwner();
  await waitForModelVisibilityMirror();
  const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false });
  assertOwner();
  const current = getSelectedNewMakerRoute(owner) ?? null;
  const inputs = { providers, currentRoute: current,
    tuning: (agent, providerId, model) => getNewMakerModelTuning(owner, agent, providerId, model),
    availableAgents: new Set((getMakerIfReady()?.listAvailableAgents() ?? []).map(agent => agent === 'claude-code' ? 'cc' : agent)),
    enabled: (agent, providerId, model) => isModelVisible(getModelVisibilityOverride(agent, providerId, model.id), model.defaultEnabled),
  } satisfies Parameters<typeof availableAppDefaultModels>[0];
  const available = availableAppDefaultModels(inputs);
  return { owner, assertOwner, current, available, inputs };
}

type CustomRouteAppModelChoice = {
  id: string;
  kind: 'custom_route';
  name: string;
  note?: string;
  models: string[];
  strategy: string;
  route: BotModelRoute;
  efforts: string[];
  supportsFastMode: boolean;
  supportsUltrafastMode: boolean;
  teammateOnly?: true;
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

function enrichCurrentWithModelGroupName<T extends ModelRoute | null>(current: T): (T extends null ? null : T & { modelGroupName?: string }) {
  if (!current || !current.modelGroup) return current as never;
  try {
    const matched = findModelGroupRoute(readModelGroupsConfigForSelected(), { type: 'route', id: current.modelGroup });
    if (matched?.name) return { ...current, modelGroupName: matched.name } as never;
  } catch {}
  return current as never;
}

export async function inspectAppDefaultModel(options?: { includeCustomRoutes?: boolean }) {
  const { current, available, inputs, assertOwner } = await readSelection();
  if (!options?.includeCustomRoutes) return { current, available };
  const customChoices = (await customRouteModelChoices(inputs.providers, assertOwner))
    .filter((entry): entry is CustomRouteAppModelChoice & { route: ModelRoute } => !entry.teammateOnly && entry.route.harness !== 'acp');
  assertOwner();
  return {
    current: enrichCurrentWithModelGroupName(current),
    available: [...customChoices, ...available],
  };
}

/**
 * This computer's plugin engines as choices for a teammate's own model chain, the same engines
 * the teammate settings editor lists: available, not hidden from this computer's pickers, with
 * the models the user left on (or the engine default). Never valid as the application default,
 * which only routes built-in engines (`normalizeModelRoute`).
 */
export function teammatePluginEngineModelChoices(engines: ReturnType<typeof listPluginEngineViews> = listPluginEngineViews()) {
  return engines.filter(engine => engine.availability.state !== 'unavailable' && !engine.hidden && !engine.suspended)
    .flatMap(engine => {
      // The engine default stays a choice whenever the engine allows it, as the saved-chain check
      // (`resolveAvailableTaskModels`) does: a chain saved with it must stay editable once the engine
      // reports its models.
      const models = engine.defaultModelAllowed === false || engine.models.some(model => model.id === PLUGIN_ENGINE_DEFAULT_MODEL)
        ? engine.models
        : [{ id: PLUGIN_ENGINE_DEFAULT_MODEL, displayName: PLUGIN_ENGINE_DEFAULT_MODEL }, ...engine.models];
      return models.map(model => {
        const efforts = (model.efforts ?? []).filter(isPluginEngineEffort);
        const route: BotModelRoute = { harness: 'acp', providerId: engine.providerId, model: model.id, effort: '', fastMode: false };
        return { id: JSON.stringify([route.harness, route.providerId, route.model]), route, efforts,
          supportsFastMode: false, supportsUltrafastMode: false, teammateOnly: true as const,
          engine: engine.name, ...(model.displayName && model.displayName !== model.id ? { displayName: model.displayName } : {}) };
      });
    });
}

/** Model choices for a teammate's own chain: custom routes first, then concrete built-in choices and this computer's plugin engines. */
export async function inspectTeammateModelChoices() {
  const { current, available, inputs, assertOwner } = await readSelection();
  const customChoices = await customRouteModelChoices(inputs.providers, assertOwner);
  assertOwner();
  return {
    current: enrichCurrentWithModelGroupName(current),
    available: [...customChoices, ...available, ...teammatePluginEngineModelChoices()],
  };
}

export interface TaskModelSelection {
  id: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}

/** Resolve one per-task selection from the live catalog; never mutate picker/default preferences. */
export async function resolveTaskModelSelection(selection: TaskModelSelection): Promise<ModelRoute> {
  const { available } = await inspectAppDefaultModel();
  const option = available.find(entry => entry.id === selection.id);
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
  let localPromise: Promise<Awaited<ReturnType<typeof readSelection>>> | null = null;
  const readLocal = () => (localPromise ??= readSelection());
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
      const engines = route.agentDeviceId ? await readEngines(route.agentDeviceId) : localEngines;
      assertOwner();
      const engine = engines.find(item => item.providerId === route.providerId && item.availability.state !== 'unavailable');
      if (!engine) return null;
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
    const { available, inputs } = local;
    const resolved = resolveAvailableLocalRoute({ providers: inputs.providers, providersLoading: false,
      availableAgents: inputs.availableAgents, availableAgentsLoaded: true,
      preferredRoute: route, isModelEnabled: inputs.enabled });
    if (!resolved) return null;
    const entry = available.find(item => item.route.harness === resolved.harness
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
export async function changeAppDefaultModel(id: string, effort?: string, assertCaller: () => void | Promise<void> = () => {}, fastMode?: boolean | 'ultrafast') {
  await assertCaller();
  const state = await readSelection();
  await assertCaller();
  let choice: {
    id: string;
    route: ModelRoute;
    efforts: string[];
    supportsFastMode: boolean;
    supportsUltrafastMode: boolean;
    name?: string;
  } | undefined = state.available.find(item => item.id === id);
  if (!choice && id.startsWith(APP_DEFAULT_MODEL_GROUP_ID_PREFIX)) {
    const custom = (await customRouteModelChoices(state.inputs.providers, state.assertOwner))
      .find((item) => item.id === id && !item.teammateOnly && item.route.harness !== 'acp');
    await assertCaller();
    if (custom && custom.route.harness !== 'acp') {
      choice = {
        id: custom.id,
        route: custom.route,
        efforts: custom.efforts,
        supportsFastMode: custom.supportsFastMode,
        supportsUltrafastMode: custom.supportsUltrafastMode,
        name: custom.name,
      };
    }
  }
  if (!choice) throw new Error('该模型或思考档不可用，请重新查询已启用模型');
  const effortError = savedModelChoiceEffortError(choice, effort);
  if (effortError) throw new Error(effortError);
  if (fastMode && (!choice.supportsFastMode || (fastMode === 'ultrafast' && !choice.supportsUltrafastMode)))
    throw new Error('该模型不支持所选 Fast 档位，请重新查询');
  const route: ModelRoute = { ...choice.route, ...(effort !== undefined ? { effort } : {}), ...(fastMode !== undefined ? { fastMode } : {}) };
  if (!dispatchSelection) throw new Error('客户端默认模型设置入口尚未就绪');
  state.assertOwner();
  await assertCaller();
  const dispatch = dispatchSelection;
  await new Promise<void>((resolve, reject) => {
    const requestId = randomUUID();
    const expiresAt = Date.now() + 5000;
    const timer = setTimeout(() => { off(); reject(new Error('未确认默认模型已保存，请查询当前设置后重试')); }, 5000);
    const off = subscribeNewMakerDefaults((confirmedRequestId) => {
      try {
        state.assertOwner();
        if (confirmedRequestId !== requestId) return;
        if (!sameModelRoute(getSelectedNewMakerRoute(state.owner), route)) return;
        clearTimeout(timer); off(); resolve();
      } catch (error) { clearTimeout(timer); off(); reject(error); }
    });
    try {
      dispatch({ requestId, route, expectedRoute: state.current, ownerStamp: getActiveDataOwnerPushStamp(), expiresAt });
    } catch (error) { clearTimeout(timer); off(); reject(error); }
  });
  state.assertOwner();
  await assertCaller();
  const current = getSelectedNewMakerRoute(state.owner);
  if (!sameModelRoute(current, route)) throw new Error('默认模型已被其他操作改变，请重新查询');
  return { current: choice.name ? { ...route, modelGroupName: choice.name } : route };
}
