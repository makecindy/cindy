import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
/**
 * IM 默认设置的 main 端持久化源。
 *
 * 每个渠道独立保存新会话路由。文件只保存用户 override；系统默认值来自
 * shared/imDefaultSettings。旧版单槽配置会在首次写入新版结构时按渠道复制一次，
 * 既保留用户原选择，又让之后的渠道修改互不影响。
 */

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

/** Bypass settingsFilePath: claiming the legacy path is a mutation, not inspection. */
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
    // 旧键 `groupCtrPermissionMode` 只在「群 /ctr」时期存在过, 读侧回落一次 ——
    // 已经存过该键的用户升级后必须保持原选择, 不能静默回默认(存量兼容)。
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
      // 键序必须与 IM_DEFAULT_SETTINGS.agents 一致:legacy 检测(信号 4)靠
      // JSON.stringify 与系统默认整体比对,键序漂移会让检测失灵。
      pi: normalizeAgentSettings(
        'pi',
        rawAgentOrLegacy(rawAgents, 'pi', agentKind, legacySettings),
      ),
      ...(acp ? { acp } : {}),
    },
  };
}

/**
 * 群聊新建会话权限档的读取:新键优先, 回落旧键 `groupCtrPermissionMode`。
 *
 * 该设置最初叫「群聊 /ctr 新建任务权限档」, 作用域扩到「群里新建的所有会话」后
 * 键名改成 `groupPermissionMode`。写侧只写新键, 但已经存了旧键的配置文件必须继续
 * 生效 —— 用户升级后什么都不做, 原来选的档位照旧。
 */
function readGroupPermissionMode(r: Record<string, unknown>): ImDefaultPermissionMode {
  if (isImDefaultPermissionMode(r.groupPermissionMode)) return r.groupPermissionMode;
  if (isImDefaultPermissionMode(r.groupCtrPermissionMode)) return r.groupCtrPermissionMode;
  return IM_DEFAULT_SETTINGS.groupPermissionMode;
}

function normalizeChannelSettings(raw: unknown): ImDefaultSettings {
  return normalizeSettings(raw);
}

function usesLegacyRootSettings(record: Record<string, unknown>): boolean {
  // Native v2/v3 channel-only writes omitted the empty global override while
  // retaining its compatibility mirrors. Those mirrors are not v1 overrides.
  if ((record.schemaVersion === 2 || record.schemaVersion === 3) && isRecord(record.channels)
    && !('providerId' in record || 'model' in record || 'effort' in record)
    && record.global === undefined && record.agentKind === IM_DEFAULT_SETTINGS.agentKind
    && JSON.stringify(record.agents) === JSON.stringify(IM_DEFAULT_SETTINGS.agents)) return false;
  // Detect legacy v1 overrides even after createOverrideSettingsFile merges
  // them with v2 defaults (which injects schemaVersion/global/channels).
  //
  // Signals that root-level fields came from a v1 persisted file:
  //   1. providerId/model/effort at root — v2 never writes these at root.
  //   2. Root agentKind disagrees with global.agentKind — in v2 backward-compat
  //      the root mirror always matches global; a v1 override diverges.
  //   3. Root agentKind/agents present without any global — pure v1 input.
  //   4. Root agents present without root agentKind, and global.agents equals
  //      system defaults — a v1 agents-only override (user changed model/provider
  //      without switching agent) merged over v2 defaults. In a real v2 file the
  //      global.agents would reflect the user's customization, not defaults.
  const hasLegacyScalarOverrides =
    'providerId' in record || 'model' in record || 'effort' in record;
  const globalRecord = isRecord(record.global) ? record.global : null;
  const normalizedGlobal = globalRecord ? normalizeSettings(globalRecord) : null;
  // In v2, the root agentKind mirror always equals normalizedGlobal.agentKind.
  // A divergence means a v1 override's agentKind sits at root while global
  // retains the defaults value. Normalize global before comparing so a partial
  // v2 global (with agents but no agentKind) falls back to the default agentKind
  // and doesn't spuriously diverge.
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

  // Before schema v2 there was one flat route shared by every IM channel.
  // A legacy file is unambiguous user customization, so seed every channel
  // from it once. The next write serializes a v2 document and ends inheritance.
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

  /**
   * 跨进程锁内重读最新文档再合并这次 patch: 回填等待期间外部(桌面)写入的其他渠道
   * 设置不会被本次请求带来的旧 document.channels 整份覆盖。Host 的写通道用它;
   * assertWritable 同时作为锁前与每轮重试前的准入检查。
   */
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

  /** 跨进程锁内把某个渠道(或全局)恢复成系统默认, 保留其他渠道的并发写入。 */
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

  /**
   * 保存前的变更预览: 从磁盘重读到同一份 current 后再算出 next, 前后指纹都取自这一份快照。
   * 另一个实例刚改过磁盘时, 纯权限保存不会拿旧缓存算 before、拿新磁盘算 after, 从而误判
   * 成路由变更并触发阻塞回填。
   */
  function previewImDefaultSettingsChange(
    patch: ImDefaultSettingsPatch,
    channel?: ImDefaultSettingsChannel,
  ): { current: ImDefaultSettings; next: ImDefaultSettings } {
    const current = readImDefaultSettings(channel);
    return { current, next: mergeSettingsPatch(current, patch) };
  }

  /** reset 的同一份快照预览: current 与恢复默认后的 next 出自同一次读盘。 */
  function previewImDefaultSettingsReset(
    channel?: ImDefaultSettingsChannel,
  ): { current: ImDefaultSettings; next: ImDefaultSettings } {
    return {
      current: readImDefaultSettings(channel),
      next: cloneSettings(IM_DEFAULT_SETTINGS),
    };
  }

  /**
   * 合并后的设置预览(不写盘) —— 保存前比较路由指纹用: 只改权限档等不动路由默认的
   * 保存, 不该被阻塞式回填(PR #5155 review P2)。
   */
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
      const staged = `4{scoped}.4{randomUUID()}.tmp`;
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

  // Write schemaVersion only when there are actual overrides, so that the
  // "empty overrides → reset()" cleanup path in createOverrideSettingsFile works.
  overrides.schemaVersion = SETTINGS_SCHEMA_VERSION;

  // Preserve flat legacy fields so that an older app version (pre-v2) reading
  // this file still picks up the global route instead of falling back to
  // system defaults.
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

/** Closed Host adapter uses the same file/lock while preserving explicit default choices. */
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
