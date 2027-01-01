import {
  byokMessagesEffortOptions,
  PLUGIN_ENGINE_AGENT_KIND,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isByokRelayOnlyPluginEngine,
  isHostModelXaiSubscription,
  isPluginEngineEffort,
  isPluginEngineOfferedRemotely,
  isPluginEngineSelectable,
  isPureHostRoutedPluginEngine,
  isSupportedHostModelProxyProvider,
  matchingHostRoutedPluginHarnesses,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  resolveHostRoutedPluginHarnessModelId,
  supportsPluginEngineHostProvider,
  supportsPluginEngineHostModel,
  type PluginEngineEffort,
  type PluginEngineModel,
  type PluginEnginePermissionMode,
  type PluginEngineView,
} from '../../shared/pluginEngines';
import { modelCatalogKey } from '../../shared/controlledModelCatalog';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import { isOrganizationPluginNamespace, parsePluginStoragePart } from '../../shared/pluginIdentity';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { convergeFastMode, type FastMode, type ModelSpeed } from '@cindy/maker-shared/agent-capabilities';
import type { ProviderView } from '@cindy/model-providers';
import type { PermissionMode } from '@/lib/userPreferences.types';

export {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineSelectable,
  isPureHostRoutedPluginEngine,
  isSupportedHostModelProxyProvider,
  matchingHostRoutedPluginHarnesses,
  resolveHostRoutedPluginHarnessModelId,
};

export interface PluginEngineChoice extends PluginEngineView {
  deviceId?: string;
  deviceName?: string;
}

export function pluginEngineChoiceKey(choice: { providerId: string; deviceId?: string | null }): string {
  return choice.deviceId ? `${choice.deviceId}\n${choice.providerId}` : choice.providerId;
}

export function isSamePluginEngineChoice(
  a: { providerId: string; deviceId?: string | null } | null | undefined,
  b: { providerId: string; deviceId?: string | null } | null | undefined,
): boolean {
  return !!a && !!b && a.providerId === b.providerId && (a.deviceId ?? null) === (b.deviceId ?? null);
}

export function findPluginEngineForDisplay(
  engines: readonly PluginEngineChoice[] | undefined,
  selection: { providerId: string; deviceId?: string | null },
): PluginEngineChoice | undefined {
  if (!pluginEngineHostProviderIdFromProviderId(selection.providerId)) {
    return engines?.find(item => isSamePluginEngineChoice(item, selection));
  }
  const key = pluginEngineKeyFromProviderId(selection.providerId);
  return engines?.find(item => item.key === key && (item.deviceId ?? null) === (selection.deviceId ?? null));
}

export type PluginEngineSelection = import('../../shared/pluginEngines').NewTaskPluginEngineSelection;

export interface ActivePluginEngine {
  engine: PluginEngineChoice;
  modelId: string;
  permissionMode: PluginEnginePermissionMode['id'];
  effort: PluginEngineEffort | null;
  fastMode: FastMode;
}

export interface PluginEngineModelRow {
  id: string;
  name?: string;
  description?: string;
  isDefault: boolean;
  efforts: readonly PluginEngineEffort[];
  defaultEffort?: PluginEngineEffort;
  speeds?: readonly ModelSpeed[];
}

export function visiblePluginEngineChoices<T extends PluginEngineChoice>(
  engines: readonly T[],
  active?: { providerId: string; deviceId?: string | null } | null,
): T[] {
  return engines.filter((engine) =>
    (isPluginEngineSelectable(engine) && engine.hidden !== true) || isSamePluginEngineChoice(active, engine));
}

function parseHarnessIdentity(providerId: string): { storagePart: string; harnessId: string } | null {
  const key = pluginEngineKeyFromProviderId(providerId);
  if (!key) return null;
  const separator = key.lastIndexOf(':');
  if (separator <= 0 || separator >= key.length - 1) return null;
  return { storagePart: key.slice(0, separator), harnessId: key.slice(separator + 1) };
}

export function sameInstalledPluginHarness(
  a: Pick<PluginEngineView, 'providerId'>,
  b: Pick<PluginEngineView, 'providerId'>,
): boolean {
  const left = parseHarnessIdentity(a.providerId);
  const right = parseHarnessIdentity(b.providerId);
  if (!left || !right || left.harnessId !== right.harnessId) return false;
  if (left.storagePart === right.storagePart) return true;
  const leftIdentity = parsePluginStoragePart(left.storagePart);
  const rightIdentity = parsePluginStoragePart(right.storagePart);
  if (!leftIdentity || !rightIdentity || leftIdentity.ghostId !== rightIdentity.ghostId) return false;
  if (isOrganizationPluginNamespace(leftIdentity.namespace) || isOrganizationPluginNamespace(rightIdentity.namespace)) {
    return leftIdentity.namespace === rightIdentity.namespace;
  }
  return true;
}

type PluginRouteProvider = Pick<ProviderView, 'id' | 'auth'>
  & Partial<Pick<ProviderView, 'source' | 'byokPluginModels' | 'byokPluginBindingInvalid'>>;

export function boundByokPluginEffort(
  engine: Pick<PluginEngineView, 'boundByokModels'> | null | undefined,
  provider: PluginRouteProvider | undefined,
  modelId: string,
  requested?: unknown,
) {
  if (provider?.source !== 'organization' || !provider.id.startsWith('byok-')
    || provider.byokPluginBindingInvalid || !engine?.boundByokModels?.[provider.id]?.includes(modelId)) return null;
  const model = provider.byokPluginModels?.find(model =>
    model.id === modelId && model.byokPluginEngine?.wireProtocol === 'anthropic-messages');
  if (!model) return null;
  const { efforts, defaultEffort } = byokMessagesEffortOptions(model);
  return { efforts, defaultEffort, effort: efforts.find(value => value === requested) ?? defaultEffort };
}

export function resolveActivePluginEngine(
  engines: readonly PluginEngineChoice[],
  selection: PluginEngineSelection | null | undefined,
  draftPermissionMode?: PermissionMode | null,
  providers?: readonly PluginRouteProvider[],
): ActivePluginEngine | null {
  const key = selection ? pluginEngineKeyFromProviderId(selection.providerId) : null;
  if (!selection || !key) return null;
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(selection.providerId);
  if (hostProviderId) {
    const engine = engines.find((item) =>
      item.key === key && (item.deviceId ?? null) === (selection.deviceId ?? null));
    if (!engine || !isPluginEngineSelectable(engine) || !supportsPluginEngineHostProvider(
      engine, hostProviderId, id => isHostModelXaiSubscription(id, providers?.find(provider => provider.id === id)),
    )) {
      return null;
    }
    const modelId = selection.modelId?.trim();
    if (!modelId || modelId === PLUGIN_ENGINE_DEFAULT_MODEL || !supportsPluginEngineHostModel(engine, hostProviderId, modelId,
      id => isHostModelXaiSubscription(id, providers?.find(provider => provider.id === id)))) return null;
    return {
      engine: { ...engine, providerId: selection.providerId },
      modelId,
      permissionMode: pluginEnginePermissionMode(draftPermissionMode ?? selection.permissionMode, engine),
      effort: engine.boundByokModels !== undefined
        ? boundByokPluginEffort(engine, providers?.find(provider => provider.id === hostProviderId), modelId, selection.effort)?.effort ?? null
        : isPluginEngineEffort(selection.effort) ? selection.effort : null,
      fastMode: false,
    };
  }
  const engine = engines.find((item) => isSamePluginEngineChoice(item, selection));
  if (!engine || !isPluginEngineSelectable(engine) || engine.boundByokModels !== undefined) return null;
  const known = engine.models.some((model) => model.id === selection.modelId);
  if (!known && engine.defaultModelAllowed === false) return null;
  const modelId = known || engine.models.length === 0 ? selection.modelId : PLUGIN_ENGINE_DEFAULT_MODEL;
  return {
    engine,
    modelId,
    permissionMode: pluginEnginePermissionMode(draftPermissionMode ?? selection.permissionMode, engine),
    effort: resolvePluginEngineEffort(engine, modelId, selection.effort),
    fastMode: resolvePluginEngineFastMode(engine, modelId, selection.fastMode),
  };
}

export function restrictedPluginEngine(
  engines: readonly PluginEngineChoice[],
  selection: PluginEngineSelection | null | undefined,
): PluginEngineChoice | null {
  if (!selection || pluginEngineHostProviderIdFromProviderId(selection.providerId)) return null;
  const engine = engines.find((item) => isSamePluginEngineChoice(item, selection));
  return engine && isPluginEngineSelectable(engine) && engine.boundByokModels === undefined
    && engine.defaultModelAllowed === false && !engine.models.some((model) => model.id === selection.modelId)
    ? engine : null;
}

type PluginEngineEffortPurpose = 'new-task' | 'session';

function modelDefaultEffort(model: PluginEngineModel | undefined, purpose: PluginEngineEffortPurpose): PluginEngineEffort | undefined {
  const value = purpose === 'session' && model?.declaredDefaultEffort !== undefined
    ? model.declaredDefaultEffort : model?.defaultEffort;
  return isPluginEngineEffort(value) && model?.efforts?.includes(value) ? value : undefined;
}

export function resolvePluginEngineEffort(
  engine: Pick<PluginEngineView, 'models'> | null | undefined,
  modelId: string | null | undefined,
  requested: unknown,
  purpose: PluginEngineEffortPurpose = 'new-task',
): PluginEngineEffort | null {
  const model = engine?.models.find((item) => item.id === modelId);
  if (isPluginEngineEffort(requested) && model?.efforts?.includes(requested)) return requested;
  return modelDefaultEffort(model, purpose) ?? null;
}

export function resolvePluginEngineFastMode(
  engine: Pick<PluginEngineView, 'models'> | null | undefined,
  modelId: string | null | undefined,
  requested: unknown,
): FastMode {
  return convergeFastMode(engine?.models.find((item) => item.id === modelId)?.speeds, requested);
}

export function pluginEngineConfigFields(
  next: Pick<PluginEngineSelection, 'effort' | 'fastMode'>,
  previous?: Pick<PluginEngineSelection, 'effort' | 'fastMode'> | null,
): Pick<PluginEngineSelection, 'effort' | 'fastMode'> {
  const effort = next.effort ?? previous?.effort;
  const fastMode = next.fastMode ?? previous?.fastMode;
  return { ...(effort ? { effort } : {}), ...(fastMode ? { fastMode } : {}) };
}

export function withPluginEngineConfig(
  selection: PluginEngineSelection,
  next: Pick<PluginEngineSelection, 'effort' | 'fastMode'>,
): PluginEngineSelection {
  return {
    providerId: selection.providerId,
    ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
    modelId: selection.modelId,
    ...(selection.permissionMode ? { permissionMode: selection.permissionMode } : {}),
    ...pluginEngineConfigFields(next, selection),
  };
}

export function pluginEngineSpeedField(
  row: Pick<PluginEngineModelRow, 'speeds'> | null | undefined,
  requested: unknown,
): { fastMode?: FastMode } {
  return row?.speeds?.length ? { fastMode: convergeFastMode(row.speeds, requested) } : {};
}

export function resolvePluginEngineSessionSwitchEffort(
  selection: PluginEngineSelection,
  targetEngine: Pick<PluginEngineView, 'models'> | null | undefined,
  running?: { providerId: string; deviceId?: string | null; effort?: unknown } | null,
  pending?: { providerId: string; deviceId?: string | null; effort?: unknown } | null,
): PluginEngineEffort | undefined {
  if (selection.effort) return selection.effort;
  const sameEngine = isSamePluginEngineChoice(selection, running);
  const carriedEffort = sameEngine ? running?.effort
    : isSamePluginEngineChoice(selection, pending) ? pending?.effort : undefined;
  return resolvePluginEngineEffort(
    targetEngine, selection.modelId, carriedEffort, sameEngine ? 'session' : 'new-task',
  ) ?? undefined;
}

export function resolvePluginEngineSessionSwitchFastMode(
  selection: PluginEngineSelection,
  targetEngine: Pick<PluginEngineView, 'models'> | null | undefined,
  running?: PluginEngineSelection | null,
  pending?: PluginEngineSelection | null,
): FastMode {
  if (selection.fastMode !== undefined) return selection.fastMode;
  const carried = isSamePluginEngineChoice(selection, running) ? running?.fastMode
    : isSamePluginEngineChoice(selection, pending) ? pending?.fastMode : undefined;
  return resolvePluginEngineFastMode(targetEngine, selection.modelId, carried);
}

export function pluginEngineModelRows(
  engine: Pick<PluginEngineView,
    'models' | 'defaultModelAllowed' | 'hostModelRouting' | 'byokModelRelay'
    | 'hostModelRoutingDeclared' | 'accounts' | 'standaloneProvider' | 'disabledModels' | 'boundByokModels'
  >,
  activeModelId?: string | null,
  purpose: PluginEngineEffortPurpose = 'new-task',
): PluginEngineModelRow[] {
  if (isByokRelayOnlyPluginEngine(engine)) return [];
  const models: PluginEngineModelRow[] = engine.models.map(model => {
    const defaultEffort = modelDefaultEffort(model, purpose);
    return {
      id: model.id,
      name: model.displayName,
      ...(model.description ? { description: model.description } : {}),
      isDefault: false,
      efforts: model.efforts ?? [],
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(model.speeds?.length ? { speeds: model.speeds } : {}),
    };
  });
  const defaultRow: PluginEngineModelRow = { id: PLUGIN_ENGINE_DEFAULT_MODEL, isDefault: true, efforts: [] };
  if (models.length === 0) return engine.defaultModelAllowed === false ? [] : [defaultRow];
  return activeModelId === PLUGIN_ENGINE_DEFAULT_MODEL && engine.defaultModelAllowed !== false
    ? [defaultRow, ...models]
    : models;
}

export function pluginEngineModelName(
  engine: Pick<PluginEngineView, 'models'> | null | undefined,
  modelId: string | null | undefined,
): string | undefined {
  if (!engine || !modelId || modelId === PLUGIN_ENGINE_DEFAULT_MODEL) return undefined;
  return engine.models.find((model) => model.id === modelId)?.displayName;
}

export const PLUGIN_ENGINE_FALLBACK_PERMISSION_MODES: readonly PluginEnginePermissionMode[] = [
  { id: 'ask', displayName: 'Default permissions' },
  { id: 'auto', displayName: 'Auto-review' },
  { id: 'bypassPermissions', displayName: 'Full access' },
];

export function pluginEnginePermissionMode(
  mode: PermissionMode | string | null | undefined,
  engine?: Pick<PluginEngineView, 'permissionModes' | 'defaultPermissionMode'> | null,
): PluginEnginePermissionMode['id'] {
  if (engine) {
    return resolvePermissionModeForOptions(
      mode,
      engine.permissionModes.map((option) => option.id),
      engine.defaultPermissionMode,
    ) as PluginEnginePermissionMode['id'];
  }
  return mode === 'bypassPermissions' ? 'bypassPermissions' : 'ask';
}

export function pluginEngineSessionCreateFields(selection: ActivePluginEngine): {
  agentKind: typeof PLUGIN_ENGINE_AGENT_KIND;
  providerId: string;
  model: string;
  effort: PluginEngineEffort | '';
  fastMode: FastMode;
  agentDeviceId?: string;
} {
  return {
    agentKind: PLUGIN_ENGINE_AGENT_KIND,
    providerId: selection.engine.providerId,
    model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
    effort: selection.effort ?? '',
    fastMode: selection.fastMode,
    ...(selection.engine.deviceId ? { agentDeviceId: selection.engine.deviceId } : {}),
  };
}

export interface PluginEngineSource {
  deviceId: string;
  name?: string | null;
  catalogueKey?: string;
}

export function controlledPluginEngineSources(
  hostDeviceId: string | undefined,
  locations: readonly { deviceId: string; name?: string | null; favoriteSource?: { providerId: string } }[] | undefined,
  shareName: (deviceId: string) => string | null | undefined,
): PluginEngineSource[] {
  if (!hostDeviceId || !locations) return [];
  return locations.flatMap((location) => {
    if (location.deviceId === hostDeviceId) return [];
    const share = isProviderShareAgentDeviceId(location.deviceId);
    if (share && !pluginEngineKeyFromProviderId(location.favoriteSource?.providerId)) return [];
    return [{
      deviceId: location.deviceId,
      name: (share ? shareName(location.deviceId) : null) || location.name || null,
      catalogueKey: modelCatalogKey(location.deviceId, hostDeviceId)!,
    }];
  });
}

export interface RemotePluginEngineDisableState {
  isDisabled(deviceId: string, providerId: string): boolean;
  isHidden(deviceId: string, providerId: string): boolean;
}

export function remotePluginEngineChoices(
  devices: readonly PluginEngineSource[],
  catalogues: ReadonlyMap<string, readonly PluginEngineView[] | null>,
  displayName: (deviceId: string, name?: string | null) => string,
  _installedEngines?: readonly Pick<PluginEngineView, 'providerId'>[],
  remoteDisable?: RemotePluginEngineDisableState,
): PluginEngineChoice[] {
  return devices.flatMap((device) =>
    (catalogues.get(device.catalogueKey ?? device.deviceId) ?? [])
      .filter((engine) =>
        !!pluginEngineKeyFromProviderId(engine.providerId)
        && engine.notForThisComputer !== true
        && isPluginEngineOfferedRemotely(engine)
        && (engine.models.length > 0 || engine.defaultModelAllowed !== false))
      .map((engine) => {
        const choice: PluginEngineChoice = {
          ...engine, deviceId: device.deviceId, deviceName: displayName(device.deviceId, device.name),
        };
        delete choice.hidden;
        if (remoteDisable && !device.catalogueKey && !isProviderShareAgentDeviceId(device.deviceId)) {
          if (remoteDisable.isDisabled(device.deviceId, engine.providerId)) choice.suspended = true;
          if (remoteDisable.isHidden(device.deviceId, engine.providerId)) choice.hidden = true;
        }
        return choice;
      }));
}
