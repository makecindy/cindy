import { getDeviceLinkInvokeContext, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import { hostSessionIdFor } from '../remote-agent/host/sessionIdentity.js';
import type { IpcMainInvokeEvent } from 'electron';
import { ACP_PERMISSION_MODES, supportsAcpAutoReview } from '@cindy/maker-core';
import {
  isModelDisabled,
  isModelSelectableForNewRoute,
  isProviderDisabled,
  unifiedModelEntries,
  type ModelDisableOverrides,
  type ProviderView,
} from '@cindy/model-providers';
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
  isHostModelXaiSubscription,
  isPureHostRoutedPluginEngine,
  matchingHostRoutedPluginHarnesses,
  pluginEngineHostRoutedProviderId,
  pluginEngineProviderId,
  isPluginEngineEffort,
  resolveHostRoutedPluginHarnessEfforts,
  resolveHostRoutedPluginHarnessModelId,
  supportsPluginEngineHostModel,
  type PluginEnginePermissionMode,
  type PluginEnginePrefsInput,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isPluginTaskAgentDeviceId } from '../../shared/pluginTasks.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';

function engineModels(harness: PluginHarness): PluginEngineView['models'] {
  if (harness.models?.length) {
    return harness.models.map((model) => ({
      id: model.id,
      displayName: model.name,
      ...(model.description ? { description: model.description } : {}),
      ...(model.group ? { group: model.group } : {}),
      ...(model.efforts?.length ? { efforts: [...model.efforts] } : {}),
      ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
    }));
  }
  return getCachedPluginHarnessModels(harness.key).map((model) => ({
    id: model.id,
    displayName: model.displayName,
    ...(model.description ? { description: model.description } : {}),
    ...(model.group ? { group: model.group } : {}),
    ...(model.efforts?.length ? { efforts: [...model.efforts] } : {}),
  }));
}

export function pluginEngineModelsOf(harness: PluginHarness): PluginEngineView['models'] {
  return engineModels(harness);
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
  list(engineKey: string): Array<{ suffix: string; identity?: string }>;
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

function toView(harness: PluginHarness, key = harness.key, declared = defaultProviderNameOf(harness)): PluginEngineView {
  const settings = pluginEngineSettingsOf({ key });
  const providerId = pluginEngineProviderId(key);
  const branding = {
    ghostId: harness.ghostId,
    providerId,
    name: harness.name,
    iconDataUrl: harness.iconDataUrl,
  };
  const iconDataUrl = pluginEngineProviderIconDataUrl(branding);
  const listed = engineModels(harness).map(model => {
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

function separateProviderViews(harness: PluginHarness): PluginEngineView[] {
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
    );
    return {
      ...view,
      accountProviderOf: harness.key,
      remoteUse: { supported: false, enabled: false, shareSupported: false },
    };
  });
}

export function listPluginEngineViews(): PluginEngineView[] {
  return getPluginHarnessRegistry().list().flatMap((harness) => [toView(harness), ...separateProviderViews(harness)]);
}

function withReportedModelDetails(view: PluginEngineView): PluginEngineView {
  if (view.availability.state === 'unavailable') return view;
  const reportedModelDetails = getReportedPluginEngineModelDetails(view.providerId);
  return reportedModelDetails.length ? { ...view, reportedModelDetails } : view;
}

export function listPluginEngineViewsWithDetails(): PluginEngineView[] {
  return listPluginEngineViews().map(withReportedModelDetails);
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

export interface PluginEngineDescriptor {
  providerId: string;
  name: string;
  available: boolean;
  message?: string;
  models: Array<{ id: string; label: string; efforts?: string[] }>;
}

export interface PluginEngineHostModelCatalog {
  providers: readonly ProviderView[];
  hostModelAccess?: ModelDisableOverrides;
}

export interface PluginEngineDescriptorsOptions {
  hostModelCatalog?: PluginEngineHostModelCatalog;
}

function normalizeHostProviderForMatch(provider: ProviderView): ProviderView {
  return provider.id === 'xai' && provider.source === 'builtin' && !provider.auth?.native
    ? { ...provider, auth: { ...provider.auth, native: 'xai' as const } }
    : provider;
}

function stripXaiSubscriptionModelPrefix(modelId: string, hostProviderId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.startsWith('xai/')) return trimmed.slice('xai/'.length);
  if (trimmed.startsWith('x-ai/')) return trimmed.slice('x-ai/'.length);
  if (trimmed.startsWith(`${hostProviderId}/`)) return trimmed.slice(hostProviderId.length + 1);
  return trimmed;
}

function isHostRoutedModelDisabled(
  hostProviderId: string,
  modelId: string,
  hostModelAccess?: ModelDisableOverrides,
  provider?: Pick<ProviderView, 'auth'> | null,
): boolean {
  if (!hostModelAccess) return false;
  if (isProviderDisabled(hostModelAccess, hostProviderId)) return true;
  if (!isHostModelXaiSubscription(hostProviderId, provider)) {
    return isModelDisabled(hostModelAccess, hostProviderId, modelId);
  }
  const bare = stripXaiSubscriptionModelPrefix(modelId, hostProviderId);
  const modelIds = bare
    ? [...new Set([modelId, bare, `xai/${bare}`, `x-ai/${bare}`, `${hostProviderId}/${bare}`])]
    : [modelId];
  return modelIds.some((mid) => isModelDisabled(hostModelAccess, hostProviderId, mid));
}

function hostRoutedPluginEngineDescriptors(
  views: readonly PluginEngineView[],
  hostModelCatalog: PluginEngineHostModelCatalog,
): PluginEngineDescriptor[] {
  const candidates = views.flatMap((view) => {
    if (view.accountProviderOf || view.key.includes('~')) return [];
    if (!view.hostModelRouting?.protocols.length) return [];
    if (view.availability.state === 'unavailable') return [];
    const pure = isPureHostRoutedPluginEngine(view);
    if (!pure && view.suspended) return [];
    return [pure ? { ...view, suspended: undefined, hidden: undefined } : { ...view, hidden: undefined }];
  });
  if (candidates.length === 0) return [];

  const { providers, hostModelAccess } = hostModelCatalog;
  const activeProviders = providers
    .filter((provider) =>
      provider.connected
      && provider.suspended !== true
      && !isProviderDisabled(hostModelAccess, provider.id),
    )
    .map(normalizeHostProviderForMatch);
  if (activeProviders.length === 0) return [];

  const providerById = new Map(activeProviders.map((provider) => [provider.id, provider]));
  const entries = unifiedModelEntries({
    providers: activeProviders,
    includeHiddenProviders: true,
    scope: 'draft',
  });

  const grouped = new Map<
    string,
    {
      view: PluginEngineView;
      provider: ProviderView;
      models: Array<{ id: string; label: string; efforts?: string[] }>;
      seenModelIds: Set<string>;
    }
  >();
  const addModel = (
    view: PluginEngineView,
    provider: ProviderView,
    model: { id: string; label: string; efforts?: string[] },
  ) => {
    const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
    let bucket = grouped.get(routedProviderId);
    if (!bucket) {
      bucket = { view, provider, models: [], seenModelIds: new Set() };
      grouped.set(routedProviderId, bucket);
    }
    if (bucket.seenModelIds.has(model.id)) return;
    bucket.seenModelIds.add(model.id);
    bucket.models.push(model);
  };

  for (const entry of entries) {
    const provider = providerById.get(entry.providerId);
    if (!provider) continue;
    const isXaiSub = (id: string) => isHostModelXaiSubscription(id, provider);
    for (const view of matchingHostRoutedPluginHarnesses(candidates, entry, null, provider)) {
      const routedModelId = resolveHostRoutedPluginHarnessModelId(
        view,
        entry,
        entry.recommended,
        entry.capabilities[entry.recommended]?.wireModelId ?? entry.modelId,
        provider,
      );
      if (!routedModelId || routedModelId === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
      if (!supportsPluginEngineHostModel(view, provider.id, routedModelId, isXaiSub)) continue;
      if (isHostRoutedModelDisabled(provider.id, routedModelId, hostModelAccess, provider)) continue;
      const { efforts } = resolveHostRoutedPluginHarnessEfforts(view, entry, entry.recommended, provider);
      addModel(view, provider, {
        id: routedModelId,
        label: entry.displayName,
        ...(efforts.length ? { efforts } : {}),
      });
    }
  }

  for (const provider of activeProviders) {
    if (provider.source !== 'organization' || !provider.byokPluginModels?.length) continue;
    for (const model of provider.byokPluginModels) {
      if (!isModelSelectableForNewRoute(model)) continue;
      if (isHostRoutedModelDisabled(provider.id, model.id, hostModelAccess, provider)) continue;
      const syntheticEntry = { providerId: provider.id, modelId: model.id, capabilities: {} };
      for (const view of matchingHostRoutedPluginHarnesses(candidates, syntheticEntry, null, provider)) {
        if (!model.id || model.id === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
        const efforts = (model.efforts ?? []).filter(isPluginEngineEffort);
        addModel(view, provider, {
          id: model.id,
          label: model.name || model.id,
          ...(efforts.length ? { efforts } : {}),
        });
      }
    }
  }

  const descriptors: PluginEngineDescriptor[] = [];
  for (const view of candidates) {
    for (const provider of activeProviders) {
      const routedProviderId = pluginEngineHostRoutedProviderId(view.key, provider.id);
      const bucket = grouped.get(routedProviderId);
      if (!bucket || bucket.models.length === 0) continue;
      descriptors.push({
        providerId: routedProviderId,
        name: provider.name && provider.name !== view.name ? `${view.name} · ${provider.name}` : view.name,
        available: true,
        models: bucket.models,
      });
    }
  }
  return descriptors;
}

export function pluginEngineDescriptors(
  views: readonly PluginEngineView[] = listPluginEngineViews(),
  options?: PluginEngineDescriptorsOptions,
): PluginEngineDescriptor[] {
  const standalone: PluginEngineDescriptor[] = views.filter((view) => !isPureHostRoutedPluginEngine(view)).map((view) => ({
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
      })),
    ],
  }));
  if (!options?.hostModelCatalog) return standalone;
  return [...standalone, ...hostRoutedPluginEngineDescriptors(views, options.hostModelCatalog)];
}

export interface RegisterPluginEnginesIpcOpts {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, key?: unknown, extra?: unknown) => unknown): void;
  assertTrusted(event: IpcMainInvokeEvent): void;
  broadcast(channel: string, payload: unknown): void;
  isDeviceLinkInvoke?(): boolean;
  remoteUse?: PluginEngineRemoteUseAccess;
  settings?: PluginEngineSettingsAccess;
  accountProviders?: PluginEngineAccountProvidersAccess;
  readTaskUsage?(key: string, sessionId: string, options: { fallbackToOriginal: boolean }): Promise<unknown>;
  notifyRemoteChanged?(): void;
  isCurrentOwner?(stamp: DataOwnerPushStamp): boolean;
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
  accountProvidersAccess = opts.accountProviders ?? null;
  opts.handle(PLUGIN_ENGINES_INVOKE.LIST, (event, input) => {
    if (remote()) {
      const omitIcons = input && typeof input === 'object' && !Array.isArray(input)
        && (input as { includeIcons?: unknown }).includeIcons === false;
      return remotePluginEngineViews(listPluginEngineViews(), !omitIcons);
    }
    opts.assertTrusted(event);
    return listPluginEngineViewsWithDetails();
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
  opts.handle(PLUGIN_ENGINES_INVOKE.USAGE, (event, key, task) => {
    const isRemote = remote();
    if (!isRemote) opts.assertTrusted(event);
    if (typeof key !== 'string') return null;
    const request = task && typeof task === 'object' ? task as { sessionId?: unknown; hosted?: unknown; hostedForDeviceId?: unknown } : undefined;
    const sessionId = request?.sessionId;
    if (typeof sessionId === 'string' && sessionId && sessionId.length <= 256 && opts.readTaskUsage) {
      const engine = getPluginHarnessRegistry().list().find((item) => item.key === key.replace(/~[a-z0-9]{8}$/, ''));
      if (engine?.accounts?.methods.length) {
        if (request?.hosted === true) {
          if (!isRemote) {
            const peer = request.hostedForDeviceId;
            if (!isPluginTaskAgentDeviceId(peer) || isProviderShareAgentDeviceId(peer)) return null;
            return opts.readTaskUsage(key, hostSessionIdFor(peer, sessionId), { fallbackToOriginal: false });
          }
          const caller = getDeviceLinkInvokeContext();
          if (!caller || readDeviceLinkModelSelectionOrigin() !== 'owner') return null;
          return opts.readTaskUsage(key, hostSessionIdFor(caller.controllerDeviceId, sessionId), { fallbackToOriginal: true });
        }
        return opts.readTaskUsage(key, sessionId, { fallbackToOriginal: isRemote });
      }
    }
    return readPluginHarnessUsage(key, undefined, { reportWorkerFailure: isRemote });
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
    if (ownerStamp && !opts.isCurrentOwner?.(ownerStamp)) {
      throwIpcError('PERMISSION_DENIED', 'The account changed while editing the plugin engine');
    }
    const engineKey = key.replace(/~[a-z0-9]{8}$/, '');
    const harness = getPluginHarnessRegistry().list().find((item) => item.key === engineKey);
    const sets = typeof patch.name === 'string' || patch.hidden === true || patch.suspended === true
      || patch.models?.disabled === true || Boolean(patch.modelEffort?.effort);
    if (sets && !harness) throwIpcError('NOT_FOUND', 'The plugin that provides this engine is disabled or removed');
    if (harness && patch.models?.disabled) {
      const listed = new Set(engineModels(harness).map((model) => model.id));
      if (patch.models.ids.some((id) => !listed.has(id))) throwIpcError('INVALID_PARAMS', 'Unknown plugin engine model');
    }
    if (harness && patch.modelEffort?.effort) {
      const { id, effort } = patch.modelEffort;
      if (!engineModels(harness).find(model => model.id === id)?.efforts?.includes(effort)) {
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
    const updated = harness ? listPluginEngineViews().find((view) => view.key === key) : undefined;
    return updated ? withReportedModelDetails(updated) : null;
  });
  let lastWindowPayload = '';
  const publishToWindows = (engines: PluginEngineView[]): void => {
    const views = engines.map(withReportedModelDetails);
    const payload = JSON.stringify(views);
    if (payload === lastWindowPayload) return;
    lastWindowPayload = payload;
    opts.broadcast(PLUGIN_ENGINES_PUSH.CHANGED, views);
  };
  let lastPayload = '';
  let lastRemotePayload = JSON.stringify(remotePluginEngineViews(listPluginEngineViews(), true));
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
  const offAccountProviders = accountProvidersAccess?.onChange(publish);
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
    offAccountProviders?.();
    remoteUseAccess = null;
    settingsAccess = null;
    accountProvidersAccess = null;
  };
}
