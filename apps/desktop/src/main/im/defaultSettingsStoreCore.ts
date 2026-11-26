import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

import path from 'node:path';

import {
  IM_DEFAULT_SETTINGS,
  IM_DEFAULT_SETTINGS_CHANNELS,
  type ImDefaultBuiltinAgentKind,
  type ImDefaultAgentKind,
  type ImDefaultAgentSettings,
  type ImDefaultPermissionMode,
  type ImDefaultPluginEngineSettings,
  type ImDefaultSettingsChannel,
  type ImDefaultSettingsPatch,
  type ImDefaultSettings,
  isImDefaultAgentKind,
  isImDefaultEffort,
  isImDefaultPermissionMode,
  isImDefaultPluginEngineEffort,
  isImReplyFormat,
} from '../../shared/imDefaultSettings.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { dataOwnerStorageKey } from '../dataOwnerPath.js';
import { OWNER_NAMESPACE_CLAIM_MARKER, parseOwnerNamespaceClaim, readLegacyImOwnerKey } from '../legacyOwnerMarkersCore.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../profile/profileRegistryModel.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from '../maker-host/override-settings-file.js';

import { inspectSettingsJson } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';

function validateInspectionSettings(raw: Record<string, unknown>): void {
  const nullableText = (value: unknown) => value === null || typeof value === 'string';
  validateOptionalSettingsFields(raw, { agentKind: isImDefaultAgentKind, permissionMode: isImDefaultPermissionMode,
    replyFormat: isImReplyFormat,
    groupPermissionMode: isImDefaultPermissionMode, groupCtrPermissionMode: isImDefaultPermissionMode,
    modelGroup: nullableText,
    providerId: nullableText, model: value => typeof value === 'string', effort: isImDefaultEffort, agents: isRecord });
  if (isRecord(raw.agents)) {
    for (const agent of ['claude-code', 'codex', 'pi']) {
      const route = raw.agents[agent];
      if (route === undefined) continue;
      if (!isRecord(route)) throw new Error('invalid IM route');
      validateOptionalSettingsFields(route, { providerId: nullableText, model: value => typeof value === 'string', effort: isImDefaultEffort });
    }
    if (raw.agents.acp !== undefined) {
      if (!isRecord(raw.agents.acp)) throw new Error('invalid IM route');
      validateOptionalSettingsFields(raw.agents.acp, {
        agentDeviceId: nullableText,
        providerId: nullableText,
        model: value => typeof value === 'string',
        effort: isImDefaultPluginEngineEffort,
      });
    }
  }
}
function inspectNormalizeDocument(raw: Record<string, unknown>): ImDefaultSettingsDocument {
  validateOptionalSettingsFields(raw, { schemaVersion: value => value === 1 || value === 2 || value === 3, global: isRecord, channels: isRecord });
  validateInspectionSettings(raw);
  if (isRecord(raw.global)) validateInspectionSettings(raw.global);
  if (isRecord(raw.channels)) for (const channel of IM_DEFAULT_SETTINGS_CHANNELS) {
    const value = raw.channels[channel];
    if (value === undefined) continue;
    if (!isRecord(value)) throw new Error('invalid IM channel');
    validateInspectionSettings(value);
  }
  return normalizeDocument(raw);
}

export function inspectImDefaultSettings(ownerRoot: string, userDataPath: string) {
  const result = inspectSettingsJson(path.join(ownerRoot, 'im-default-settings.json'), inspectNormalizeDocument);
  if (result.status === 'ready' && result.missing && path.resolve(ownerRoot) !== path.resolve(userDataPath)) {
    try { fs.lstatSync(path.join(userDataPath, 'im-default-settings.json')); return { status: 'migrationPending' as const }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'unreadable' as const }; }
  }
  return result.status === 'ready' ? { ...result, legacy: usesLegacyRootSettings(result.raw) } : result;
}

const log = desktopMakerLogger.child('im-default-settings-store');
const SETTINGS_SCHEMA_VERSION = 3;

interface ImDefaultSettingsDocument {
  schemaVersion: typeof SETTINGS_SCHEMA_VERSION;
  global: ImDefaultSettings;
  channels: Record<ImDefaultSettingsChannel, ImDefaultSettings>;
}

const IM_DEFAULT_SETTINGS_DOCUMENT: ImDefaultSettingsDocument = {
  schemaVersion: SETTINGS_SCHEMA_VERSION,
  global: cloneSettings(IM_DEFAULT_SETTINGS),
  channels: Object.fromEntries(
    IM_DEFAULT_SETTINGS_CHANNELS.map((channel) => [channel, cloneSettings(IM_DEFAULT_SETTINGS)]),
  ) as Record<ImDefaultSettingsChannel, ImDefaultSettings>,
};

function normalizeSettings(raw: unknown): ImDefaultSettings {
  if (!raw || typeof raw !== 'object') return { ...IM_DEFAULT_SETTINGS };
  const r = raw as Record<string, unknown>;
  const rawAgentKind = isImDefaultAgentKind(r.agentKind) ? r.agentKind : IM_DEFAULT_SETTINGS.agentKind;
  const rawAgents = isRecord(r.agents) ? r.agents : {};
  const legacySettings = legacyAgentSettings(r);
  const acp = normalizePluginEngineSettings(rawAgents.acp);
  const agentKind = rawAgentKind === 'acp' && !acp ? IM_DEFAULT_SETTINGS.agentKind : rawAgentKind;
  const modelGroup =
    typeof r.modelGroup === 'string' && r.modelGroup.trim()
      ? r.modelGroup.trim().slice(0, 128)
      : undefined;
  return {
    agentKind,
    permissionMode: isImDefaultPermissionMode(r.permissionMode)
      ? r.permissionMode
      : IM_DEFAULT_SETTINGS.permissionMode,
    // 旧文件没有这个键: 缺省 card = 升级后行为不变。
    replyFormat: isImReplyFormat(r.replyFormat)
      ? r.replyFormat
      : IM_DEFAULT_SETTINGS.replyFormat,
    groupPermissionMode: readGroupPermissionMode(r),
    ...(modelGroup ? { modelGroup } : {}),
    agents: {
      'claude-code': normalizeAgentSettings(
        'claude-code',
        rawAgentOrLegacy(rawAgents, 'claude-code', agentKind, legacySettings),
      ),
      codex: normalizeAgentSettings(
        'codex',
        rawAgentOrLegacy(rawAgents, 'codex', agentKind, legacySettings),
      ),
      pi: normalizeAgentSettings(
        'pi',
        rawAgentOrLegacy(rawAgents, 'pi', agentKind, legacySettings),
      ),
      ...(acp ? { acp } : {}),
    },
  };
}

function readGroupPermissionMode(r: Record<string, unknown>): ImDefaultPermissionMode {
  if (isImDefaultPermissionMode(r.groupPermissionMode)) return r.groupPermissionMode;
  if (isImDefaultPermissionMode(r.groupCtrPermissionMode)) return r.groupCtrPermissionMode;
  return IM_DEFAULT_SETTINGS.groupPermissionMode;
}

function normalizeChannelSettings(raw: unknown): ImDefaultSettings {
  return normalizeSettings(raw);
}

function usesLegacyRootSettings(record: Record<string, unknown>): boolean {
  if ((record.schemaVersion === 2 || record.schemaVersion === 3) && isRecord(record.channels)
    && !('providerId' in record || 'model' in record || 'effort' in record)
    && record.global === undefined && record.agentKind === IM_DEFAULT_SETTINGS.agentKind
    && JSON.stringify(record.agents) === JSON.stringify(IM_DEFAULT_SETTINGS.agents)) return false;
  const hasLegacyScalarOverrides =
    'providerId' in record || 'model' in record || 'effort' in record;
  const globalRecord = isRecord(record.global) ? record.global : null;
  const normalizedGlobal = globalRecord ? normalizeSettings(globalRecord) : null;
  const rootAgentKindDiverges =
    'agentKind' in record && normalizedGlobal !== null &&
    record.agentKind !== normalizedGlobal.agentKind;
  const rootAgentsOnlyWithDefaultGlobal =
    'agents' in record && isRecord(record.agents) &&
    !('agentKind' in record) && normalizedGlobal !== null &&
    JSON.stringify(normalizedGlobal.agents) ===
      JSON.stringify(IM_DEFAULT_SETTINGS.agents);
  const hasLegacyAgentFields =
    ('agentKind' in record || 'agents' in record) &&
    (globalRecord === null || rootAgentKindDiverges || rootAgentsOnlyWithDefaultGlobal);
  return hasLegacyScalarOverrides || hasLegacyAgentFields;
}

function normalizeDocument(raw: unknown): ImDefaultSettingsDocument {
  const record = isRecord(raw) ? raw : {};

  const hasLegacyRootSettings = usesLegacyRootSettings(record);

  if (hasLegacyRootSettings) {
    const legacy = normalizeSettings(record);
    return {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      global: cloneSettings(legacy),
      channels: Object.fromEntries(
        IM_DEFAULT_SETTINGS_CHANNELS.map((channel) => [
          channel,
          normalizeChannelSettings(legacy),
        ]),
      ) as Record<ImDefaultSettingsChannel, ImDefaultSettings>,
    };
  }

  const rawChannels = isRecord(record.channels) ? record.channels : {};
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    global: normalizeSettings(record.global),
    channels: Object.fromEntries(
      IM_DEFAULT_SETTINGS_CHANNELS.map((channel) => [
        channel,
        normalizeChannelSettings(rawChannels[channel]),
      ]),
    ) as Record<ImDefaultSettingsChannel, ImDefaultSettings>,
  };
}

function rawAgentOrLegacy(
  rawAgents: Record<string, unknown>,
  target: ImDefaultBuiltinAgentKind,
  selected: ImDefaultAgentKind,
  legacySettings: Partial<ImDefaultAgentSettings> | null,
): unknown {
  const raw = rawAgents[target];
  if (target !== selected || !legacySettings) return raw ?? null;
  if (!isRecord(raw)) return legacySettings;
  return agentSettingsMatchesDefaults(target, raw) ? legacySettings : raw;
}

function agentSettingsMatchesDefaults(
  agentKind: ImDefaultBuiltinAgentKind,
  raw: Record<string, unknown>,
): boolean {
  const normalized = normalizeAgentSettings(agentKind, raw);
  return JSON.stringify(normalized) === JSON.stringify(IM_DEFAULT_SETTINGS.agents[agentKind]);
}

function normalizeAgentSettings(
  agentKind: ImDefaultBuiltinAgentKind,
  raw: unknown,
): ImDefaultAgentSettings {
  const defaults = IM_DEFAULT_SETTINGS.agents[agentKind];
  if (!isRecord(raw)) return { ...defaults };
  return {
    ...(typeof raw.agentDeviceId === 'string' && raw.agentDeviceId.trim()
      ? { agentDeviceId: raw.agentDeviceId.trim() } : {}),
    providerId:
      typeof raw.providerId === 'string' && raw.providerId.trim() ? raw.providerId.trim() : null,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : defaults.model,
    effort: isImDefaultEffort(raw.effort) ? raw.effort : defaults.effort,
  };
}

function normalizePluginEngineSettings(raw: unknown): ImDefaultPluginEngineSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const providerId =
    typeof raw.providerId === 'string' && raw.providerId.trim() ? raw.providerId.trim() : null;
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : '';
  if (!pluginEngineKeyFromProviderId(providerId) || !model) return undefined;
  return {
    ...(typeof raw.agentDeviceId === 'string' && raw.agentDeviceId.trim()
      ? { agentDeviceId: raw.agentDeviceId.trim() } : {}),
    providerId,
    model,
    effort: isImDefaultPluginEngineEffort(raw.effort) ? raw.effort : '',
  };
}

function legacyAgentSettings(raw: Record<string, unknown>): Partial<ImDefaultAgentSettings> | null {
  if (!('providerId' in raw) && !('model' in raw) && !('effort' in raw)) return null;
  return {
    providerId:
      typeof raw.providerId === 'string' && raw.providerId.trim() ? raw.providerId.trim() : null,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined,
    effort: isImDefaultEffort(raw.effort) ? raw.effort : undefined,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function createImDefaultSettingsStore(settingsFilePath: () => string, prepareLockedWrite?: () => void) {
  const store = createOverrideSettingsFile<ImDefaultSettingsDocument>({
    filePath: settingsFilePath,
    defaults: IM_DEFAULT_SETTINGS_DOCUMENT,
    normalize: normalizeDocument,
    mergeOverrides: ({ next, defaults }) => documentOverrides(next, defaults),
    log,
    label: 'im-default',
  });

  function readImDefaultSettings(channel?: ImDefaultSettingsChannel): ImDefaultSettings {
    store.invalidateIfChanged();
    const document = store.read();
    return cloneSettings(channel ? document.channels[channel] : document.global);
  }

  function readImDefaultSettingsState(
    channel?: ImDefaultSettingsChannel,
  ): OverrideSettingsState<ImDefaultSettings> {
    return imDefaultSettingsState(readImDefaultSettings(channel));
  }

  function writeImDefaultSettingsPatch(
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
  ): OverrideSettingsState<ImDefaultSettings> {
    const document = store.read();
    const current = channel ? document.channels[channel] : document.global;
    const next = mergeSettingsPatch(current, patch);
    if (channel) {
      store.writePatch({
        channels: {
          ...document.channels,
          [channel]: next,
        },
      });
    } else {
      store.writePatch({ global: next });
    }
    log.info('im default settings written', { channel: channel ?? 'global', patch });
    return readImDefaultSettingsState(channel);
  }

  async function writeImDefaultSettingsPatchAtomic(
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
    options?: { assertWritable?: () => void },
  ): Promise<OverrideSettingsState<ImDefaultSettings>> {
    await store.updateAtomic((state): Partial<ImDefaultSettingsDocument> => {
      const document = state.value;
      const current = channel ? document.channels[channel] : document.global;
      const next = mergeSettingsPatch(current, patch);
      return channel
        ? { channels: { ...document.channels, [channel]: next } }
        : { global: next };
    }, { assertWritable: options?.assertWritable, prepareLockedWrite });
    log.info('im default settings written', { channel: channel ?? 'global', patch });
    return readImDefaultSettingsState(channel);
  }

  async function resetImDefaultSettingsAtomic(
    channel?: ImDefaultSettingsChannel,
    options?: { assertWritable?: () => void },
  ): Promise<OverrideSettingsState<ImDefaultSettings>> {
    await store.updateAtomic((state): Partial<ImDefaultSettingsDocument> => {
      const document = state.value;
      return channel
        ? { channels: { ...document.channels, [channel]: cloneSettings(IM_DEFAULT_SETTINGS) } }
        : { global: cloneSettings(IM_DEFAULT_SETTINGS) };
    }, { assertWritable: options?.assertWritable, prepareLockedWrite });
    log.info('im default settings reset', { channel: channel ?? 'global' });
    return readImDefaultSettingsState(channel);
  }

  function previewImDefaultSettingsChange(
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
  ): { current: ImDefaultSettings; next: ImDefaultSettings } {
    const current = readImDefaultSettings(channel);
    return { current, next: mergeSettingsPatch(current, patch) };
  }

  function previewImDefaultSettingsReset(
    channel?: ImDefaultSettingsChannel,
  ): { current: ImDefaultSettings; next: ImDefaultSettings } {
    return {
      current: readImDefaultSettings(channel),
      next: cloneSettings(IM_DEFAULT_SETTINGS),
    };
  }

  function previewImDefaultSettingsPatch(
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
  ): ImDefaultSettings {
    const document = store.read();
    const current = channel ? document.channels[channel] : document.global;
    return mergeSettingsPatch(current, patch);
  }

  function resetImDefaultSettings(): ImDefaultSettings {
    return store.reset().global;
  }

  function resetImDefaultSettingsGlobal(): OverrideSettingsState<ImDefaultSettings> {
    store.writePatch({ global: cloneSettings(IM_DEFAULT_SETTINGS) });
    log.info('im default settings reset', { channel: 'global' });
    return readImDefaultSettingsState();
  }

  function resetImDefaultSettingsChannel(
    channel: ImDefaultSettingsChannel,
  ): OverrideSettingsState<ImDefaultSettings> {
    const document = store.read();
    store.writePatch({
      channels: {
        ...document.channels,
        [channel]: cloneSettings(IM_DEFAULT_SETTINGS),
      },
    });
    log.info('im default settings reset', { channel });
    return readImDefaultSettingsState(channel);
  }
  return {
    readImDefaultSettings,
    readImDefaultSettingsState,
    writeImDefaultSettingsPatch,
    writeImDefaultSettingsPatchAtomic,
    previewImDefaultSettingsPatch,
    previewImDefaultSettingsChange,
    previewImDefaultSettingsReset,
    resetImDefaultSettings,
    resetImDefaultSettingsGlobal,
    resetImDefaultSettingsChannel,
    resetImDefaultSettingsAtomic,
  };
}

function imDefaultSettingsState(value: ImDefaultSettings): OverrideSettingsState<ImDefaultSettings> {
  const customizedKeys = settingsCustomizedKeys(value, IM_DEFAULT_SETTINGS);
  return { value, isCustomized: customizedKeys.length > 0, defaults: cloneSettings(IM_DEFAULT_SETTINGS), customizedKeys };
}

const migrationPending = () => createIpcError('PRECONDITION_FAILED', '旧版 IM 默认设置尚未完成归属迁移，请在普通桌面模式完成迁移后重试');

function imSettingsPathExists(file: string): boolean {
  try { fs.lstatSync(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw migrationPending();
  }
}

function claimedLegacyImSettingsPath(root: string, ownerId: string | null): string | null {
  if (!ownerId || ownerId === LOCAL_PROFILE_DATA_OWNER_ID) return null;
  const legacy = path.join(root, 'im-default-settings.json');
  if (!imSettingsPathExists(legacy)) return null;
  const ownerKey = dataOwnerStorageKey(ownerId);
  const claim = inspectSettingsJson(path.join(root, OWNER_NAMESPACE_CLAIM_MARKER), parseOwnerNamespaceClaim, 4096);
  if (claim.status !== 'ready' || !claim.value) throw migrationPending();
  if (claim.value.ownerKey !== ownerKey) return null;
  const imOwnerKey = readLegacyImOwnerKey(root);
  if (imOwnerKey && imOwnerKey !== ownerKey) return null;
  if (!claim.value.complete || imOwnerKey === null) throw migrationPending();
  return legacy;
}

function readImSettingsDocument(file: string) {
  const settings = inspectSettingsJson(file, normalizeDocument);
  if (settings.status !== 'ready') throw migrationPending();
  return settings.missing ? null : settings;
}

function retireLegacyImSettings(legacy: string, scoped: string): void {
  if (!readImSettingsDocument(scoped)) throw migrationPending();
  fs.rmSync(legacy, { force: true });
}

export function retireLegacyImSettingsBeforeScopedReset(
  root: string,
  ownerId: string | null,
  scoped: string,
  canRetire: () => boolean,
): void {
  const legacy = claimedLegacyImSettingsPath(root, ownerId);
  if (!legacy) return;
  if (!canRetire()) throw migrationPending();
  retireLegacyImSettings(legacy, scoped);
}

export function createHostOwnerImDefaultSettingsStore(paths: {
  userDataDir: () => string;
  scopedFile: () => string;
  ownerId: () => string | null;
}) {
  const scopedStore = createImDefaultSettingsStore(paths.scopedFile, prepareWrite);
  const claimedLegacyPath = () => claimedLegacyImSettingsPath(paths.userDataDir(), paths.ownerId());

  function readImDefaultSettings(channel?: ImDefaultSettingsChannel): ImDefaultSettings {
    const scoped = paths.scopedFile();
    if (imSettingsPathExists(scoped)) return scopedStore.readImDefaultSettings(channel);
    const legacy = claimedLegacyPath();
    const settings = legacy ? readImSettingsDocument(legacy) : null;
    if (!settings || imSettingsPathExists(scoped)) return scopedStore.readImDefaultSettings(channel);
    return cloneSettings(channel ? settings.value.channels[channel] : settings.value.global);
  }

  function prepareWrite(): void {
    const legacy = claimedLegacyPath();
    if (!legacy) return;
    const scoped = paths.scopedFile();
    if (!imSettingsPathExists(scoped)) {
      const settings = readImSettingsDocument(legacy);
      if (!settings) return;
      const staged = `${scoped}.${randomUUID()}.tmp`;
      const fd = fs.openSync(staged, 'wx', 0o600);
      try {
        try {
          fs.writeFileSync(fd, JSON.stringify(settings.raw));
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        try { fs.linkSync(staged, scoped); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      } finally {
        fs.rmSync(staged, { force: true });
      }
    }
    retireLegacyImSettings(legacy, scoped);
  }

  return {
    readImDefaultSettings,
    readImDefaultSettingsState: (channel?: ImDefaultSettingsChannel) => imDefaultSettingsState(readImDefaultSettings(channel)),
    previewImDefaultSettingsChange: (patch: ImDefaultSettingsPatch, channel?: ImDefaultSettingsChannel) => {
      const current = readImDefaultSettings(channel);
      return { current, next: mergeSettingsPatch(current, patch) };
    },
    previewImDefaultSettingsReset: (channel?: ImDefaultSettingsChannel) => ({
      current: readImDefaultSettings(channel), next: cloneSettings(IM_DEFAULT_SETTINGS),
    }),
    writeImDefaultSettingsPatchAtomic: scopedStore.writeImDefaultSettingsPatchAtomic,
    resetImDefaultSettingsAtomic: scopedStore.resetImDefaultSettingsAtomic,
  };
}

export const __testing = {
  normalize: normalizeSettings,
  normalizeDocument,
};

function routeIdentityChanged(
  current: { model: string; providerId: string | null; agentDeviceId?: string | null } | undefined,
  next: { model: string; providerId: string | null; agentDeviceId?: string | null } | undefined,
): boolean {
  if (!current || !next) return Boolean(current) !== Boolean(next);
  return (
    current.model !== next.model ||
    (current.providerId ?? null) !== (next.providerId ?? null) ||
    (current.agentDeviceId ?? null) !== (next.agentDeviceId ?? null)
  );
}

function concreteRouteChanged(
  current: ImDefaultSettings,
  patch: ImDefaultSettingsPatch,
): boolean {
  if (patch.agentKind !== undefined && patch.agentKind !== current.agentKind) {
    return true;
  }
  if (!patch.agents) return false;
  for (const key of ['claude-code', 'codex', 'pi', 'acp'] as const) {
    if (!Object.hasOwn(patch.agents, key)) continue;
    if (routeIdentityChanged(current.agents[key], patch.agents[key])) {
      return true;
    }
  }
  return false;
}

function mergeSettingsPatch(
  current: ImDefaultSettings,
  patch: ImDefaultSettingsPatch,
): ImDefaultSettings {
  const clearGroupOnConcreteRouteChange =
    patch.modelGroup === undefined && concreteRouteChanged(current, patch);
  return normalizeSettings({
    ...current,
    ...patch,
    ...(clearGroupOnConcreteRouteChange ? { modelGroup: null } : {}),
    agents: patch.agents ? { ...current.agents, ...patch.agents } : current.agents,
  });
}

function documentOverrides(
  next: ImDefaultSettingsDocument,
  defaults: ImDefaultSettingsDocument,
): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  const global = settingsOverrides(next.global, defaults.global);
  if (Object.keys(global).length > 0) overrides.global = global;

  const channels: Partial<Record<ImDefaultSettingsChannel, Record<string, unknown>>> = {};
  for (const channel of IM_DEFAULT_SETTINGS_CHANNELS) {
    const channelOverrides = settingsOverrides(next.channels[channel], defaults.channels[channel]);
    if (Object.keys(channelOverrides).length > 0) channels[channel] = channelOverrides;
  }
  if (Object.keys(channels).length > 0) overrides.channels = channels;

  if (Object.keys(overrides).length === 0) return overrides;

  overrides.schemaVersion = SETTINGS_SCHEMA_VERSION;

  overrides.agentKind = next.global.agentKind;
  overrides.agents = next.global.agents;

  return overrides;
}

function settingsOverrides(
  value: ImDefaultSettings,
  defaults: ImDefaultSettings,
): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  if (value.agentKind !== defaults.agentKind) overrides.agentKind = value.agentKind;
  if (value.permissionMode !== defaults.permissionMode) {
    overrides.permissionMode = value.permissionMode;
  }
  if (value.replyFormat !== defaults.replyFormat) {
    overrides.replyFormat = value.replyFormat;
  }
  if (value.groupPermissionMode !== defaults.groupPermissionMode) {
    overrides.groupPermissionMode = value.groupPermissionMode;
  }
  if (value.modelGroup) overrides.modelGroup = value.modelGroup;
  const agents: Partial<Record<ImDefaultAgentKind, ImDefaultAgentSettings | ImDefaultPluginEngineSettings>> = {};
  for (const agentKind of ['claude-code', 'codex', 'pi'] as const) {
    if (!agentSettingsEqual(value.agents[agentKind], defaults.agents[agentKind])) {
      agents[agentKind] = value.agents[agentKind];
    }
  }
  if (value.agents.acp) {
    agents.acp = value.agents.acp;
  }
  if (Object.keys(agents).length > 0) overrides.agents = agents;
  return overrides;
}

function settingsCustomizedKeys(value: ImDefaultSettings, defaults: ImDefaultSettings): string[] {
  const keys: string[] = [];
  if (value.agentKind !== defaults.agentKind) keys.push('agentKind');
  if (value.permissionMode !== defaults.permissionMode) keys.push('permissionMode');
  if (value.replyFormat !== defaults.replyFormat) keys.push('replyFormat');
  if (value.groupPermissionMode !== defaults.groupPermissionMode) {
    keys.push('groupPermissionMode');
  }
  if (value.modelGroup) keys.push('modelGroup');
  for (const agentKind of ['claude-code', 'codex', 'pi'] as const) {
    if (!agentSettingsEqual(value.agents[agentKind], defaults.agents[agentKind])) {
      keys.push(`agents.${agentKind}`);
    }
  }
  if (value.agents.acp) keys.push('agents.acp');
  return keys;
}

function agentSettingsEqual(a: ImDefaultAgentSettings, b: ImDefaultAgentSettings): boolean {
  return (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null)
    && a.providerId === b.providerId && a.model === b.model && a.effort === b.effort;
}

function cloneSettings(settings: ImDefaultSettings): ImDefaultSettings {
  return {
    agentKind: settings.agentKind,
    permissionMode: settings.permissionMode,
    replyFormat: settings.replyFormat,
    groupPermissionMode: settings.groupPermissionMode,
    ...(settings.modelGroup ? { modelGroup: settings.modelGroup } : {}),
    agents: {
      'claude-code': { ...settings.agents['claude-code'] },
      codex: { ...settings.agents.codex },
      pi: { ...settings.agents.pi },
      ...(settings.agents.acp ? { acp: { ...settings.agents.acp } } : {}),
    },
  };
}

export function createHostImDefaultsStore(filePath: () => string) {
  return createOverrideSettingsFile<Record<string, unknown>>({
    filePath,
    defaults: {}, normalize: raw => raw as Record<string, unknown>,
    validateOverrides: raw => { inspectNormalizeDocument(raw); },
    maxBytes: 64 * 1024, preserveUnreadableFile: true, logLoadedValue: false,
    log, label: 'im-default',
  });
}
export function interpretHostImDefaults(raw: Record<string, unknown>) { return normalizeDocument(raw); }
