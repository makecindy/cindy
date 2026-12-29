import { hostRoutedEngineDescriptors, type PluginEngineHostCatalog } from './pluginEngineHostCatalog.js';
import { warmCatalogSource } from '../model-groups/catalogWarmup.js';
import { supportsAccountModels } from '../plugin-engine-accounts/accountModels.js';
import { getDeviceLinkInvokeContext, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import { hostSessionIdFor } from '../remote-agent/host/sessionIdentity.js';
import { GHOST_HARNESS_MODELS_MAX } from '@cindy/plugin-protocol';
import type { IpcMainInvokeEvent } from 'electron';
import { ACP_PERMISSION_MODES, supportsAcpAutoReview } from '@cindy/maker-core';
import { convergeFastMode, normalizeModelSpeeds, type FastMode } from '@cindy/maker-shared/agent-capabilities';
import { redactDiagnosticText } from '@cindy/maker-shared/diagnostic-events';
import {
  isAntigravityEngine,
  pluginEngineDefaultProviderName,
  pluginEngineProviderIconDataUrl,
} from '@cindy/maker-shared/branding';
import {
  getPluginHarnessRegistry,
  requestPluginHarnessRefresh,
  readPluginHarnessUsage,
  type PluginHarness,
} from '../cindy-brain/pluginHarnesses.js';
import {
  getCachedPluginHarnessModels,
  getReportedPluginEngineModelDetails,
  onPluginHarnessModelsChanged,
  onReportedPluginEngineModelDetailsChanged,
} from '../maker-host/pluginEngineModelCache.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  PLUGIN_ENGINE_NAME_MAX,
  PLUGIN_ENGINES_INVOKE,
  PLUGIN_ENGINES_PUSH,
  isPureHostRoutedPluginEngine,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  pluginEngineProviderId,
  isPluginEngineEffort,
  type PluginEngineEffort,
  type PluginEnginePermissionMode,
  type PluginEnginePrefsInput,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isPluginTaskAgentDeviceId } from '../../shared/pluginTasks.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { getDataOwnerLifetime, isAppSessionBoundaryPending } from '../appSessionState.js';

type ModelReadOptions = { allowStale?: boolean; passive?: boolean };

function discoveredModelsFor(
  harness: PluginHarness,
  key: string,
  options?: ModelReadOptions,
): PluginEngineView['models'] {
  return harness.accounts?.methods.length && accountProvidersAccess
    ? accountProvidersAccess.models(pluginEngineProviderId(key), undefined, options)
    : getCachedPluginHarnessModels(harness.key);
}

function engineModels(
  harness: PluginHarness,
  key = harness.key,
  options?: ModelReadOptions,
): PluginEngineView['models'] {
  if (harness.models?.length) {
    const accounts = Boolean(harness.accounts?.methods.length && accountProvidersAccess);
    const incomplete = harness.models.some((model) => !model.efforts?.length || !model.speeds?.length);
    const discovered = accounts || incomplete
      ? discoveredModelsFor(harness, key, options)
      : [];
    const published = publishedModelsWithDiscoveredOptions(harness.models, discovered);
    const ids = new Set(published.map((model) => model.id));
    const extra = accounts
      ? discovered.flatMap((model) => {
        if (ids.has(model.id)) return [];
        ids.add(model.id);
        const defaultEffort = validDefaultEffort(model.efforts, model.defaultEffort);
        return [{
          id: model.id,
          name: model.displayName,
          ...(model.description ? { description: model.description } : {}),
          ...(model.group ? { group: model.group } : {}),
          ...(model.efforts?.length ? { efforts: [...model.efforts] } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
          ...(model.speeds?.length ? { speeds: [...model.speeds] } : {}),
        }];
      })
      : [];
    return [...published, ...extra].map((model) => ({
      id: model.id,
      displayName: model.name,
      ...(model.description ? { description: model.description } : {}),
      ...(model.group ? { group: model.group } : {}),
      ...(model.efforts?.length ? { efforts: [...model.efforts] } : {}),
      ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
      ...(model.speeds?.length ? { speeds: [...model.speeds] } : {}),
    }));
  }
  const cached = discoveredModelsFor(harness, key, options);
  return cached.map((model) => ({
    id: model.id,
    displayName: model.displayName,
    ...(model.description ? { description: model.description } : {}),
    ...(model.group ? { group: model.group } : {}),
    ...(model.efforts?.length ? { efforts: [...model.efforts] } : {}),
    ...(validDefaultEffort(model.efforts, model.defaultEffort) ? { defaultEffort: model.defaultEffort } : {}),
    ...(model.speeds?.length ? { speeds: [...model.speeds] } : {}),
  }));
}

export function pluginEngineStartFastMode(providerId: string, modelId: string | undefined, fastMode: FastMode): FastMode {
  if (pluginEngineHostProviderIdFromProviderId(providerId)) return false;
  const key = pluginEngineKeyFromProviderId(providerId);
  const harness = key ? getPluginHarnessRegistry().list().find((item) => item.key === key.replace(/~[a-z0-9]{8}$/, '')) : undefined;
  const model = harness && engineModels(harness, key!, { allowStale: true }).find((item) => item.id === modelId);
  return model ? convergeFastMode(model.speeds, fastMode) : fastMode;
}

export function pluginEngineModelsOf(harness: PluginHarness, key = harness.key): PluginEngineView['models'] {
  return engineModels(harness, key);
}

function withoutSettingsDetails(view: PluginEngineView): PluginEngineView {
  if (view.declaredName === undefined && view.disabledModels === undefined && view.modelEfforts === undefined
    && view.reportedModelDetails === undefined) return view;
  const offered = { ...view };
  delete offered.declaredName;
  delete offered.disabledModels;
  delete offered.modelEfforts;
  delete offered.reportedModelDetails;
  return offered;
}

function validDefaultEffort(
  efforts: readonly PluginEngineEffort[] | undefined,
  candidate: PluginEngineEffort | undefined,
): PluginEngineEffort | undefined {
  return efforts?.length && candidate && isPluginEngineEffort(candidate) && efforts.includes(candidate)
    ? candidate
    : undefined;
}

function publishedModelsWithDiscoveredOptions(
  published: NonNullable<PluginHarness['models']>,
  discovered: readonly PluginEngineView['models'][number][],
): NonNullable<PluginHarness['models']> {
  const discoveredById = new Map(discovered.map((model) => [model.id, model]));
  return published.map((model) => {
    const seen = discoveredById.get(model.id);
    const source = model.efforts?.length ? model : seen;
    const speeds = model.speeds?.length ? model.speeds : seen?.speeds;
    const { efforts: _efforts, defaultEffort: _defaultEffort, speeds: _speeds, ...base } = model;
    const defaultEffort = validDefaultEffort(source?.efforts, source?.defaultEffort);
    return {
      ...base,
      ...(source?.efforts?.length ? { efforts: [...source.efforts] } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(normalizeModelSpeeds(speeds) ? { speeds: normalizeModelSpeeds(speeds) } : {}),
    };
  });
}

const AGENT_MODE_NAMES: Record<NonNullable<PluginHarness['modes']>[number], string> = {
  default: 'Default permissions',
  acceptEdits: 'Auto accept edits',
  auto: 'Auto-review',
  plan: 'Plan mode',
};

function toModeView(mode: (typeof ACP_PERMISSION_MODES)[number]): PluginEnginePermissionMode {
  return {
    id: mode.id as PluginEnginePermissionMode['id'],
    displayName: mode.displayName,
    ...(mode.description ? { description: mode.description } : {}),
  };
}

function enginePermissionModes(harness: PluginHarness): Pick<PluginEngineView, 'permissionModes' | 'defaultPermissionMode'> {
  const generic = ACP_PERMISSION_MODES.map(toModeView);
  if (!harness.modes?.length) return { permissionModes: generic, defaultPermissionMode: 'ask' };
  const modes: PluginEnginePermissionMode[] = harness.modes.map((id) => ({ id, displayName: AGENT_MODE_NAMES[id] }));
  const auto = generic.find((mode) => mode.id === 'auto');
  if (auto && !harness.modes.includes('auto') && supportsAcpAutoReview(harness.modes)) {
    const planIndex = modes.findIndex((mode) => mode.id === 'plan');
    if (planIndex >= 0) modes.splice(planIndex, 0, auto);
    else modes.push(auto);
  }
  return {
    permissionModes: [
      ...modes,
      ...generic.filter((mode) => mode.id === 'bypassPermissions'),
    ],
    defaultPermissionMode: harness.defaultMode ?? harness.modes[0]!,
  };
}

export interface PluginEngineRemoteUseAccess {
  read(harness: PluginHarness): NonNullable<PluginEngineView['remoteUse']>;
  set(key: string, enabled: boolean): Promise<NonNullable<PluginEngineView['remoteUse']>>;
  onChange(listener: () => void): () => void;
}
let remoteUseAccess: PluginEngineRemoteUseAccess | null = null;

export interface PluginEngineSettings {
  name?: string;
  hidden?: true;
  suspended?: true;
  disabledModels?: readonly string[];
  modelEfforts?: PluginEngineView['modelEfforts'];
}

export interface PluginEngineSettingsAccess {
  read(key: string): PluginEngineSettings;
  update(key: string, patch: Omit<PluginEnginePrefsInput, 'key'>): Promise<unknown>;
  onChange(listener: () => void): () => void;
}
let settingsAccess: PluginEngineSettingsAccess | null = null;

export interface PluginEngineAccountProvidersAccess {
  refreshReports(providerId: string): Promise<void>;
  sources(providerId: string): readonly {
    paused?: boolean;
    admissible?: boolean;
    supportedModelIds?: ReadonlySet<string>;
    inheritsEngineModels?: true;
    needsModelRefresh?: true;
  }[] | null;
  list(engineKey: string): Array<{ suffix: string; identity?: string }>;
  models(
    providerId: string,
    pending?: Promise<unknown>[],
    options?: ModelReadOptions,
  ): PluginEngineView['models'];
  onChange(listener: () => void): () => void;
}
let accountProvidersAccess: PluginEngineAccountProvidersAccess | null = null;

export function pluginEngineSettingsOf(harness: Pick<PluginHarness, 'key'>): PluginEngineSettings {
  return settingsAccess?.read(harness.key) ?? {};
}

function defaultProviderNameOf(harness: PluginHarness): string {
  return pluginEngineDefaultProviderName({
    ghostId: harness.ghostId,
    providerId: pluginEngineProviderId(harness.key),
    name: harness.name,
  });
}

function providerModels(
  harness: PluginHarness,
  key: string,
  options?: ModelReadOptions,
): PluginEngineView['models'] {
  const models = engineModels(harness, key, options);
  if (!supportsAccountModels(harness)) return models;
  const accounts = accountProvidersAccess?.sources(pluginEngineProviderId(key))?.filter(account => account.admissible);
  if (!accounts?.length || accounts.some(account => !account.supportedModelIds && !account.inheritsEngineModels)) return models;
  const listed = new Set(models.map(model => model.id));
  for (const account of accounts) {
    for (const id of account.supportedModelIds ?? []) {
      if (models.length >= GHOST_HARNESS_MODELS_MAX) return models;
      if (id === PLUGIN_ENGINE_DEFAULT_MODEL || listed.has(id)) continue;
      listed.add(id);
      models.push({ id, displayName: id });
    }
  }
  return models;
}

function toView(
  harness: PluginHarness,
  key = harness.key,
  declared = defaultProviderNameOf(harness),
  options?: ModelReadOptions,
): PluginEngineView {
  const settings = pluginEngineSettingsOf({ key });
  const providerId = pluginEngineProviderId(key);
  const branding = {
    ghostId: harness.ghostId,
    providerId,
    name: harness.name,
    iconDataUrl: harness.iconDataUrl,
  };
  const iconDataUrl = pluginEngineProviderIconDataUrl(branding);
  const listed = providerModels(harness, key, options).map(model => {
    const effort = settings.modelEfforts?.[model.id];
    return effort && model.efforts?.includes(effort)
      ? { ...model, defaultEffort: effort, declaredDefaultEffort: model.defaultEffort ?? null }
      : model;
  });
  const pureHostRouted = isPureHostRoutedPluginEngine({
    boundByokModels: harness.boundByokModels,
    hostModelRouting: harness.hostModelRouting,
    hostModelRoutingDeclared: harness.hostModelRoutingDeclared,
    standaloneProvider: harness.standaloneProvider,
    models: listed,
    accounts: harness.accounts,
  });
  const suspended = pureHostRouted ? undefined : settings.suspended;
  const hidden = pureHostRouted ? undefined : settings.hidden;
  const off = settings.disabledModels?.length ? new Set(settings.disabledModels) : null;
  const disabledModels = off ? listed.filter((model) => off.has(model.id)) : [];
  const customName = settings.name && settings.name !== declared ? settings.name : undefined;
  return {
    key,
    providerId,
    ghostId: harness.ghostId,
    harnessId: harness.harnessId,
    name: customName ?? declared,
    ...(isAntigravityEngine(branding) ? { harnessBrand: 'antigravity' as const } : {}),
    ...(harness.description ? { description: harness.description } : {}),
    ...(iconDataUrl ? { iconDataUrl } : {}),
    availability: suspended ? { state: 'unavailable', reason: 'suspended' } : harness.availability,
    ...(harness.reportsUsage ? { reportsUsage: true } : {}),
    ...(key === harness.key && harness.hostToolsOnly === true ? { hostToolsOnly: true as const } : {}),
    models: off ? listed.filter((model) => !off.has(model.id)) : listed,
    ...enginePermissionModes(harness),
    remoteUse: remoteUseAccess?.read(harness) ?? {
      supported: harness.remoteWorkspace === true,
      enabled: false,
      shareSupported: harness.remoteWorkspace === true && harness.guestWorkspace === true,
    },
    ...(off ? { defaultModelAllowed: false } : {}),
    ...(hidden ? { hidden: true as const } : {}),
    ...(suspended ? { suspended: true as const } : {}),
    ...(customName ? { declaredName: declared } : {}),
    ...(disabledModels.length > 0 ? { disabledModels } : {}),
    ...(settings.modelEfforts ? { modelEfforts: settings.modelEfforts } : {}),
    ...(harness.accounts ? { accounts: { methods: harness.accounts.methods.map((method) => ({ ...method })) } } : {}),
    ...(harness.boundByokModels !== undefined ? { boundByokModels: harness.boundByokModels } : {}),
    ...(harness.byokModelRelay ? { byokModelRelay: true as const } : {}),
    ...(harness.hostModelRouting ? {
      hostModelRouting: {
        protocols: [...harness.hostModelRouting.protocols],
        ...(harness.hostModelRouting.providers ? { providers: [...harness.hostModelRouting.providers] } : {}),
      },
    } : {}),
    ...(harness.hostModelRoutingDeclared ? { hostModelRoutingDeclared: true as const } : {}),
    ...(harness.standaloneProvider || (disabledModels.length > 0 && disabledModels.length === listed.length && harness.hostModelRoutingDeclared)
      ? { standaloneProvider: true as const } : {}),
  };
}

function separateProviderViews(harness: PluginHarness, options?: ModelReadOptions): PluginEngineView[] {
  if (harness.boundByokModels !== undefined || !harness.accounts?.methods.length || !accountProvidersAccess) return [];
  const baseName = defaultProviderNameOf(harness);
  return accountProvidersAccess.list(harness.key).map(({ suffix, identity }, index) => {
    const {
      hostModelRouting: _omitHostModelRouting,
      hostModelRoutingDeclared: _omitHostModelRoutingDeclared,
      byokModelRelay: _omitByokRelay,
      ...view
    } = toView(
      harness,
      `${harness.key}~${suffix}`,
      identity ? `${baseName} · ${identity}` : `${baseName} ${index + 2}`,
      options,
    );
    return {
      ...view,
      accountProviderOf: harness.key,
      remoteUse: { supported: false, enabled: false, shareSupported: false },
    };
  });
}

export function listPluginEngineViews(options?: { allowStaleModels?: boolean; passive?: boolean }): PluginEngineView[] {
  const read = { passive: options?.passive !== false, allowStale: options?.allowStaleModels === true };
  return getPluginHarnessRegistry().list().flatMap((harness) => [
    toView(harness, harness.key, defaultProviderNameOf(harness), read),
    ...separateProviderViews(harness, read),
  ]);
}

export async function readPluginEngineModelCatalog(providerId: string): Promise<PluginEngineView | undefined> {
  const views = await listPluginEngineViewsForAdmission({ selection: 'all', providerId });
  return views.find(view => view.providerId === providerId);
}

export function refreshPluginEngineModelsForAdmission(
  providerId: string | null | undefined,
  model?: string | null,
): Promise<void> | undefined {
  return refreshAccountModels(providerId, { model });
}

function refreshAccountModels(
  providerId: string | null | undefined,
  selection: { model?: string | null; requireEfforts?: boolean } | 'full',
  passive = false,
): Promise<void> | undefined {
  const key = pluginEngineKeyFromProviderId(providerId);
  const accounts = accountProvidersAccess;
  if (!key || !accounts || pluginEngineHostProviderIdFromProviderId(providerId)) return;
  const engineKey = key.replace(/~[a-z0-9]{8}$/, '');
  const harness = getPluginHarnessRegistry().list().find(item => item.key === engineKey);
  if (
    !harness?.accounts?.methods.length
    || harness.availability.state === 'unavailable'
  ) return;
  if (selection !== 'full' && harness.models?.length) {
    const id = selection.model?.trim();
    const requireEfforts = selection.requireEfforts !== false;
    const declared = id && id !== PLUGIN_ENGINE_DEFAULT_MODEL
      ? (() => {
        const model = harness.models.find(item => item.id === id);
        return Boolean(model && (!requireEfforts || model.efforts?.length));
      })()
      : (!requireEfforts || harness.models.every(model => model.efforts?.length));
    if (declared) return;
  } else if (selection !== 'full' && selection.requireEfforts === false && selection.model?.trim() === PLUGIN_ENGINE_DEFAULT_MODEL) {
    return;
  }
  const owner = getDataOwnerLifetime();
  const pending: Promise<unknown>[] = [];
  accounts.models(pluginEngineProviderId(key), pending, { passive });
  if (!pending.length) return;
  return Promise.all(pending).then(() => {
    if (owner !== getDataOwnerLifetime() || isAppSessionBoundaryPending() || accounts !== accountProvidersAccess) {
      throwIpcError('PERMISSION_DENIED', 'The account changed while checking plugin engine models');
    }
  });
}

function refreshPluginEngineAccountReportsForAdmission(
  providerId: string | null | undefined,
  model?: string | null,
): Promise<void> | undefined {
  const key = pluginEngineKeyFromProviderId(providerId);
  const accounts = accountProvidersAccess;
  if (!key || !accounts || pluginEngineHostProviderIdFromProviderId(providerId)) return;
  const engineKey = key.replace(/~[a-z0-9]{8}$/, '');
  const harness = getPluginHarnessRegistry().list().find(item => item.key === engineKey);
  if (!harness || !supportsAccountModels(harness) || pluginEngineSettingsOf({ key }).suspended) return;
  const id = model?.trim();
  if (id && id !== PLUGIN_ENGINE_DEFAULT_MODEL && harness.models?.some(item => item.id === id)) return;
  const normalizedProviderId = pluginEngineProviderId(key);
  if (!accounts.sources(normalizedProviderId)?.some(source => !source.paused && source.needsModelRefresh)) return;
  const owner = getDataOwnerLifetime();
  return accounts.refreshReports(normalizedProviderId).then(() => {
    if (owner !== getDataOwnerLifetime() || isAppSessionBoundaryPending() || accounts !== accountProvidersAccess) {
      throwIpcError('PERMISSION_DENIED', 'The account changed while checking plugin engine models');
    }
  });
}

function refreshListedPluginEngines(
  engines: readonly PluginEngineView[],
  catalog?: 'full' | 'passive',
) {
  const passive = catalog === 'passive';
  const pending = engines.filter(engine => engine.accounts && !engine.boundByokModels)
    .map(engine => refreshAccountModels(engine.providerId, catalog ? 'full' : {}, passive))
    .filter(Boolean);
  return pending.length ? Promise.all(pending) : undefined;
}

function refreshListedPluginEngineAccountReports(engines: readonly PluginEngineView[]) {
  const pending = engines.filter(engine => engine.accounts && !engine.boundByokModels && !engine.suspended)
    .map(engine => refreshPluginEngineAccountReportsForAdmission(engine.providerId))
    .filter(Boolean);
  return pending.length ? Promise.all(pending) : undefined;
}

export type PluginModelTarget = { providerId: string | null; model: string; requireEfforts?: boolean };

export async function listPluginEngineViewsForAdmission(
  target?: string | null | { selection: 'all'; providerId?: string }
    | { selection: readonly PluginModelTarget[]; includeCatalog?: (view: PluginEngineView) => boolean },
  model?: string | null,
): Promise<PluginEngineView[]> {
  if (target === undefined) {
    const engines = listPluginEngineViews({ passive: false });
    const pending = [refreshListedPluginEngines(engines), refreshListedPluginEngineAccountReports(engines)].filter(Boolean);
    if (!pending.length) return engines;
    await Promise.all(pending);
    return listPluginEngineViews({ passive: false });
  }
  if (target && typeof target === 'object') {
    if (target.selection === 'all') {
      if (target.providerId) {
        const pending = [
          refreshAccountModels(target.providerId, 'full'),
          refreshPluginEngineAccountReportsForAdmission(target.providerId),
        ].filter(Boolean);
        if (pending.length) await Promise.all(pending);
        return listPluginEngineViews({ passive: false });
      }
      const engines = listPluginEngineViews({ passive: false });
      const pending = [
        refreshListedPluginEngines(engines, 'full'),
        refreshListedPluginEngineAccountReports(engines),
      ].filter(Boolean);
      if (!pending.length) return engines;
      await Promise.all(pending);
      return listPluginEngineViews({ passive: false });
    }
    const engines = target.includeCatalog ? listPluginEngineViews({ passive: false }) : undefined;
    const catalogs = engines && target.includeCatalog ? engines.filter(target.includeCatalog) : [];
    const routes = target.selection.filter(route => !catalogs.some(view => view.providerId === route.providerId));
    const reportProviders = new Set<string>();
    const addReportRefresh = (providerId: string | null | undefined, selectedModel?: string | null) => {
      if (!providerId || reportProviders.has(providerId)) return undefined;
      const refresh = refreshPluginEngineAccountReportsForAdmission(providerId, selectedModel);
      if (refresh) reportProviders.add(providerId);
      return refresh;
    };
    const pending = [
      ...catalogs.flatMap(view => [
        refreshAccountModels(view.providerId, 'full'),
        addReportRefresh(view.providerId),
      ]),
      ...routes.flatMap(route => [
        refreshAccountModels(route.providerId, route),
        addReportRefresh(route.providerId, route.model),
      ]),
    ].filter(Boolean);
    if (!pending.length && engines) return engines;
    if (pending.length) await Promise.all(pending);
    return listPluginEngineViews({ passive: false });
  }
  const pending = [
    refreshPluginEngineModelsForAdmission(target, model),
    refreshPluginEngineAccountReportsForAdmission(target, model),
  ].filter(Boolean);
  if (pending.length) await Promise.all(pending);
  return listPluginEngineViews({ passive: false });
}

function withReportedModelDetails(view: PluginEngineView): PluginEngineView {
  if (view.availability.state === 'unavailable') return view;
  const reportedModelDetails = getReportedPluginEngineModelDetails(view.providerId);
  return reportedModelDetails.length ? { ...view, reportedModelDetails } : view;
}

export function listPluginEngineViewsWithDetails(): PluginEngineView[] {
  return listPluginEngineViews({ passive: false }).map(withReportedModelDetails);
}

const PREFS_FIELDS = new Set(['key', 'name', 'hidden', 'suspended', 'models', 'modelEffort', 'ownerStamp']);

function parsePluginEnginePrefsInput(input: unknown): PluginEnginePrefsInput | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((field) => !PREFS_FIELDS.has(field))) return null;
  if (typeof value.key !== 'string' || !value.key || value.key.length > 200) return null;
  const request: PluginEnginePrefsInput = { key: value.key };
  if (value.name !== undefined) {
    if (value.name !== null && (typeof value.name !== 'string' || !value.name.trim()
      || value.name.trim().length > PLUGIN_ENGINE_NAME_MAX)) return null;
    request.name = value.name === null ? null : value.name.trim();
  }
  if (value.hidden !== undefined) {
    if (typeof value.hidden !== 'boolean') return null;
    request.hidden = value.hidden;
  }
  if (value.suspended !== undefined) {
    if (typeof value.suspended !== 'boolean') return null;
    request.suspended = value.suspended;
  }
  if (value.models !== undefined) {
    const models = value.models as { ids?: unknown; disabled?: unknown } | null;
    if (!models || typeof models !== 'object' || Array.isArray(models) || typeof models.disabled !== 'boolean'
      || !Array.isArray(models.ids) || models.ids.length === 0 || models.ids.length > 200
      || models.ids.some((id) => typeof id !== 'string' || !id || id.length > 256)) return null;
    request.models = { ids: [...new Set(models.ids as string[])], disabled: models.disabled };
  }
  if (value.modelEffort !== undefined) {
    const edit = value.modelEffort as { id?: unknown; effort?: unknown } | null;
    if (!edit || typeof edit !== 'object' || Array.isArray(edit) ||
        typeof edit.id !== 'string' || !edit.id.trim() || edit.id.length > 256 ||
        (edit.effort !== null && !isPluginEngineEffort(edit.effort))) return null;
    request.modelEffort = { id: edit.id, effort: edit.effort };
    if (!isDataOwnerPushStamp(value.ownerStamp)) return null;
  }
  if (Object.keys(request).length === 1) return null;
  if (value.ownerStamp !== undefined) {
    if (!isDataOwnerPushStamp(value.ownerStamp)) return null;
    request.ownerStamp = value.ownerStamp;
  }
  return request;
}

export const REMOTE_PLUGIN_ENGINE_ICON_MAX_CHARS = 64 * 1024;
const REMOTE_PLUGIN_ENGINE_TOTAL_ICON_MAX_CHARS = 512 * 1024;

export function remotePluginEngineViews(views: readonly PluginEngineView[], includeIcons = true): PluginEngineView[] {
  let remainingIconChars = REMOTE_PLUGIN_ENGINE_TOTAL_ICON_MAX_CHARS;
  return views.filter(view => view.boundByokModels === undefined).map((listed) => {
    const view = withoutSettingsDetails(listed);
    if (!view.iconDataUrl) return view;
    const size = view.iconDataUrl.length;
    if (includeIcons && size <= REMOTE_PLUGIN_ENGINE_ICON_MAX_CHARS && size <= remainingIconChars) {
      remainingIconChars -= size;
      return view;
    }
    const { iconDataUrl: _dropped, ...rest } = view;
    return rest;
  });
}

export function pluginEngineDescriptors(
  views: readonly PluginEngineView[] = listPluginEngineViews(),
  hostCatalog?: PluginEngineHostCatalog,
): Array<{
  providerId: string;
  name: string;
  available: boolean;
  message?: string;
  models: Array<{ id: string; label: string; efforts?: string[]; defaultEffort?: string; speeds?: string[] }>;
}> {
  const standalone = views.filter((view) => !isPureHostRoutedPluginEngine(view)).map((view) => ({
    providerId: view.providerId,
    name: view.name,
    available: view.availability.state !== 'unavailable'
      && (view.defaultModelAllowed !== false || view.models.length > 0),
    ...(view.availability.state === 'unavailable' && view.availability.message
      ? { message: view.availability.message } : {}),
    models: [
      ...(view.defaultModelAllowed === false
        ? [] : [{ id: PLUGIN_ENGINE_DEFAULT_MODEL, label: 'Default (the engine chooses)' }]),
      ...view.models.map((model) => ({
        id: model.id,
        label: model.displayName,
        ...(model.efforts?.length ? { efforts: [...model.efforts] } : {}),
        ...(model.speeds?.length ? { speeds: [...model.speeds] } : {}),
      })),
    ],
  }));
  return hostCatalog
    ? [...standalone, ...hostRoutedEngineDescriptors(views.filter(isPureHostRoutedPluginEngine), hostCatalog)]
    : standalone;
}

function boundByokRemoteSnapshot(views: readonly PluginEngineView[]): string {
  return JSON.stringify(views.filter(view => view.boundByokModels !== undefined).map(view => ({
    key: view.key,
    name: view.name,
    availability: view.availability.state,
    suspended: view.suspended === true,
    hidden: view.hidden === true,
    accountProviderOf: view.accountProviderOf ?? null,
    boundByokModels: view.boundByokModels,
    byokModelRelay: view.byokModelRelay === true,
    hostModelRouting: view.hostModelRouting ?? null,
    disabledModels: view.disabledModels?.map(model => model.id) ?? [],
    permissionModes: view.permissionModes.map(({ id, displayName }) => ({ id, displayName })),
    defaultPermissionMode: view.defaultPermissionMode,
    pluginOwnLogin: !view.accounts?.methods.length,
  })));
}

export interface RegisterPluginEnginesIpcOpts {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, key?: unknown, extra?: unknown) => unknown): void;
  assertTrusted(event: IpcMainInvokeEvent): void;
  broadcast(channel: string, payload: unknown): void;
  isDeviceLinkInvoke?(): boolean;
  remoteUse?: PluginEngineRemoteUseAccess;
  settings?: PluginEngineSettingsAccess;
  accountProviders: PluginEngineAccountProvidersAccess;
  readTaskUsage?(
    key: string,
    sessionId: string,
    options: { fallbackToOriginal: boolean; forceRefresh?: boolean },
  ): Promise<unknown>;
  notifyRemoteChanged?(): void;
  notifyRemoteBoundByokChanged?(): void;
  currentOwnerStamp(): DataOwnerPushStamp;
  isCurrentOwner(stamp: DataOwnerPushStamp): boolean;
}

const viewListeners = new Set<() => void>();
let activeIpcPublishers = 0;

export function onPluginEnginesChanged(listener: () => void): () => void {
  viewListeners.add(listener);
  const offRegistry = getPluginHarnessRegistry().onChange(() => {
    if (activeIpcPublishers === 0) listener();
  });
  return () => {
    viewListeners.delete(listener);
    offRegistry();
  };
}

export function registerPluginEnginesIpc(opts: RegisterPluginEnginesIpcOpts): () => void {
  activeIpcPublishers += 1;
  const remote = () => opts.isDeviceLinkInvoke?.() === true;
  remoteUseAccess = opts.remoteUse ?? null;
  settingsAccess = opts.settings ?? null;
  accountProvidersAccess = opts.accountProviders;
  const initialViews = listPluginEngineViews();
  let lastWindowPayload = '';
  let lastPayload = '';
  let lastRemotePayload = JSON.stringify(remotePluginEngineViews(initialViews, true));
  let lastBoundByokRemotePayload = boundByokRemoteSnapshot(initialViews);
  function refreshCatalog(harness: PluginHarness, key: string, requested?: string[]) {
    const accounts = opts.accountProviders;
    if (!supportsAccountModels(harness)) return;
    if (requested?.every(id => harness.models?.some(model => model.id === id))) return;
    const providerId = pluginEngineProviderId(key);
    if (!accounts.sources(providerId)?.some(source => !source.paused && source.needsModelRefresh)) return;
    return accounts.refreshReports(providerId);
  }
  function assertCatalogOwner(stamp: DataOwnerPushStamp) {
    if (!opts.isCurrentOwner(stamp) || accountProvidersAccess !== opts.accountProviders) {
      throwIpcError('PERMISSION_DENIED', 'The account changed while refreshing plugin models');
    }
  }
  opts.handle(PLUGIN_ENGINES_INVOKE.LIST, (event, input) => {
    if (remote()) {
      const omitIcons = input && typeof input === 'object' && !Array.isArray(input)
        && (input as { includeIcons?: unknown }).includeIcons === false;
      const forceRefresh = input && typeof input === 'object' && !Array.isArray(input)
        && (input as { forceRefresh?: unknown }).forceRefresh === true;
      const staleWhileRevalidate = input && typeof input === 'object' && !Array.isArray(input)
        && (input as { staleWhileRevalidate?: unknown }).staleWhileRevalidate === true;
      const fresh = forceRefresh || !staleWhileRevalidate;
      const engines = getPluginHarnessRegistry().list().filter(
        harness => supportsAccountModels(harness)
          && opts.remoteUse?.read(harness).enabled
          && !pluginEngineSettingsOf(harness).suspended,
      );
      const stamp = opts.currentOwnerStamp();
      const pending: Promise<void>[] = [];
      if (engines.length) {
        assertCatalogOwner(stamp);
        for (const harness of engines) {
          const refresh = refreshCatalog(harness, harness.key);
          if (refresh) {
            if (fresh) pending.push(refresh);
            else void refresh.catch(() => undefined);
          }
        }
      }
      const listed = listPluginEngineViews({ passive: !forceRefresh, allowStaleModels: omitIcons === true && !fresh });
      const dynamic = forceRefresh || (omitIcons && fresh)
        ? refreshListedPluginEngines(listed, forceRefresh ? 'full' : 'passive')
        : undefined;
      const reports = pending.length ? warmCatalogSource(Promise.allSettled(pending)) : undefined;
      const project = (current: PluginEngineView[]) => {
        const views = remotePluginEngineViews(current, true);
        if (lastRemotePayload && JSON.stringify(views) !== lastRemotePayload) {
          lastPayload = '';
          lastRemotePayload = '';
        }
        return omitIcons ? remotePluginEngineViews(current, false) : views;
      };
      if (!dynamic && !reports) return project(listed);
      return Promise.all([dynamic, reports]).then(() => {
        if (reports) assertCatalogOwner(stamp);
        return project(listPluginEngineViews({ passive: !forceRefresh }));
      });
    }
    opts.assertTrusted(event);
    const views = listPluginEngineViewsWithDetails();
    if (lastWindowPayload && JSON.stringify(views) !== lastWindowPayload) {
      lastPayload = '';
      lastWindowPayload = '';
    }
    return views;
  });
  opts.handle(PLUGIN_ENGINES_INVOKE.REFRESH, (event, targetGhostId) => {
    if (remote()) {
      requestPluginHarnessRefresh();
      return;
    }
    opts.assertTrusted(event);
    if (targetGhostId !== undefined && (typeof targetGhostId !== 'string' || !targetGhostId)) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin refresh target');
    }
    requestPluginHarnessRefresh(Date.now(), targetGhostId);
  });
  opts.handle(PLUGIN_ENGINES_INVOKE.USAGE, async (event, key, task) => {
    const isRemote = remote();
    if (!isRemote) opts.assertTrusted(event);
    if (typeof key !== 'string') return null;
    const request = task && typeof task === 'object' ? task as { sessionId?: unknown; hosted?: unknown; hostedForDeviceId?: unknown; forceRefresh?: unknown } : undefined;
    const forceRefresh = request?.forceRefresh === true;
    const sessionId = request?.sessionId;
    if (typeof sessionId === 'string' && sessionId && sessionId.length <= 256 && opts.readTaskUsage) {
      const engine = getPluginHarnessRegistry().list().find((item) => item.key === key.replace(/~[a-z0-9]{8}$/, ''));
      if (engine?.accounts?.methods.length) {
        if (request?.hosted === true) {
          if (!isRemote) {
            const peer = request.hostedForDeviceId;
            if (!isPluginTaskAgentDeviceId(peer) || isProviderShareAgentDeviceId(peer)) return null;
            return opts.readTaskUsage(key, hostSessionIdFor(peer, sessionId), {
              fallbackToOriginal: false,
              ...(forceRefresh ? { forceRefresh: true } : {}),
            });
          }
          const caller = getDeviceLinkInvokeContext();
          if (!caller || readDeviceLinkModelSelectionOrigin() !== 'owner') return null;
          return opts.readTaskUsage(key, hostSessionIdFor(caller.controllerDeviceId, sessionId), {
            fallbackToOriginal: true,
            ...(forceRefresh ? { forceRefresh: true } : {}),
          });
        }
        return opts.readTaskUsage(key, sessionId, {
          fallbackToOriginal: isRemote,
          ...(forceRefresh ? { forceRefresh: true } : {}),
        });
      }
    }
    let workerFailed = false;
    const usage = await readPluginHarnessUsage(key, undefined, {
      reportWorkerFailure: isRemote,
      ...(isRemote && !forceRefresh ? { staleWhileRevalidate: true } : {}),
      ...(forceRefresh ? { force: true } : {}),
      ...(!isRemote ? { onWorkerFailure: () => { workerFailed = true; } } : {}),
    });
    return !isRemote && workerFailed && usage ? { ...usage, readFailed: true as const } : usage;
  });
  opts.handle(PLUGIN_ENGINES_INVOKE.SET_REMOTE_USE, async (event, input) => {
    if (remote()) throw new Error('Remote use of a plugin engine can only be changed on the computer that has the plugin');
    opts.assertTrusted(event);
    const value = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
    if (typeof value.key !== 'string' || !value.key || value.key.length > 200 || typeof value.enabled !== 'boolean') {
      throw new Error('Invalid plugin engine remote use request');
    }
    if (!remoteUseAccess) throw new Error('Remote use of plugin engines is not available here');
    const remoteUse = await remoteUseAccess.set(value.key, value.enabled);
    publish();
    return remoteUse;
  });
  opts.handle(PLUGIN_ENGINES_INVOKE.SET_PREFS, async (event, input) => {
    if (remote()) {
      throwIpcError('PERMISSION_DENIED', 'Plugin engine settings can only be changed on the computer that has the plugin');
    }
    opts.assertTrusted(event);
    const request = parsePluginEnginePrefsInput(input);
    if (!request) throwIpcError('INVALID_PARAMS', 'Invalid plugin engine settings request');
    const access = settingsAccess;
    if (!access) throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engine settings are not available here');
    const { key, ownerStamp, ...patch } = request;
    if (ownerStamp && !opts.isCurrentOwner(ownerStamp)) {
      throwIpcError('PERMISSION_DENIED', 'The account changed while editing the plugin engine');
    }
    const engineKey = key.replace(/~[a-z0-9]{8}$/, '');
    const currentHarness = getPluginHarnessRegistry().list().find(item => item.key === engineKey);
    const publishedIds = new Set(currentHarness?.models?.map((model) => model.id) ?? []);
    const needsModelsForDisable = Boolean(patch.models?.disabled)
      && patch.models!.ids.some((id) => !publishedIds.has(id));
    const needsModelsForEffort = Boolean(patch.modelEffort?.effort)
      && !currentHarness?.models?.find((model) => model.id === patch.modelEffort!.id)?.efforts?.length;
    if (needsModelsForDisable || needsModelsForEffort) {
      const refresh = refreshAccountModels(pluginEngineProviderId(key), 'full');
      if (refresh) await refresh;
      if (settingsAccess !== access || (ownerStamp && !opts.isCurrentOwner(ownerStamp))) {
        throwIpcError('PERMISSION_DENIED', 'The account changed while editing the plugin engine');
      }
    }
    const findHarness = () => getPluginHarnessRegistry().list().find((item) => item.key === engineKey);
    let harness = findHarness();
    if (harness && patch.models?.disabled) {
      const stamp = ownerStamp ?? opts.currentOwnerStamp();
      const pending = refreshCatalog(harness, key, patch.models.ids);
      if (pending) {
        await pending;
        assertCatalogOwner(stamp);
        harness = findHarness();
      }
    }
    const sets = typeof patch.name === 'string' || patch.hidden === true || patch.suspended === true
      || patch.models?.disabled === true || Boolean(patch.modelEffort?.effort);
    if (sets && !harness) throwIpcError('NOT_FOUND', 'The plugin that provides this engine is disabled or removed');
    if (harness && patch.models?.disabled) {
      const published = new Set(harness.models?.map((model) => model.id) ?? []);
      const listed = patch.models.ids.every((id) => published.has(id))
        ? published
        : new Set(providerModels(harness, key).map((model) => model.id));
      if (patch.models.ids.some((id) => !listed.has(id))) throwIpcError('INVALID_PARAMS', 'Unknown plugin engine model');
    }
    if (harness && patch.modelEffort?.effort) {
      const { id, effort } = patch.modelEffort;
      const declaration = harness.models?.find((model) => model.id === id);
      const efforts = declaration?.efforts?.length
        ? declaration.efforts
        : engineModels(harness, key).find(model => model.id === id)?.efforts;
      if (!efforts?.includes(effort)) {
        throwIpcError('INVALID_PARAMS', 'The plugin does not offer this level for the model');
      }
    }
    if (harness && engineKey === key && patch.name === defaultProviderNameOf(harness)) patch.name = null;
    try {
      await access.update(key, patch);
    } catch {
      throwIpcError('INTERNAL', 'Plugin engine settings could not be saved');
    }
    publish();
    const updated = harness ? listPluginEngineViews({ passive: false }).find((view) => view.key === key) : undefined;
    return updated ? withReportedModelDetails(updated) : null;
  });
  const publishToWindows = (engines: PluginEngineView[]): void => {
    const views = engines.map(withReportedModelDetails);
    const payload = JSON.stringify(views);
    if (payload === lastWindowPayload) return;
    lastWindowPayload = payload;
    opts.broadcast(PLUGIN_ENGINES_PUSH.CHANGED, views);
  };
  const publish = (): void => {
    const engines = listPluginEngineViews();
    const payload = JSON.stringify(engines);
    if (payload === lastPayload) return;
    lastPayload = payload;
    publishToWindows(engines);
    const remotePayload = JSON.stringify(remotePluginEngineViews(engines, true));
    if (remotePayload !== lastRemotePayload) {
      lastRemotePayload = remotePayload;
      try {
        opts.notifyRemoteChanged?.();
      } catch {
      }
    }
    const boundByokRemotePayload = boundByokRemoteSnapshot(engines);
    if (boundByokRemotePayload !== lastBoundByokRemotePayload) {
      lastBoundByokRemotePayload = boundByokRemotePayload;
      try {
        opts.notifyRemoteBoundByokChanged?.();
      } catch (error) {
        console.warn(
          '[plugin-engines] failed to notify remote bound BYOK change',
          redactDiagnosticText(describeErrorChain(error), 1024),
        );
      }
    }
    for (const listener of [...viewListeners]) {
      try {
        listener();
      } catch {
      }
    }
  };
  const offRegistry = getPluginHarnessRegistry().onChange(publish);
  const offModels = onPluginHarnessModelsChanged(publish);
  const offDetails = onReportedPluginEngineModelDetailsChanged(() => publishToWindows(listPluginEngineViews()));
  const offRemoteUse = remoteUseAccess?.onChange(publish);
  const offSettings = settingsAccess?.onChange(publish);
  const offAccountProviders = opts.accountProviders.onChange(publish);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    activeIpcPublishers = Math.max(0, activeIpcPublishers - 1);
    offRegistry();
    offModels();
    offDetails();
    offRemoteUse?.();
    offSettings?.();
    offAccountProviders();
    remoteUseAccess = null;
    settingsAccess = null;
    accountProvidersAccess = null;
  };
}
