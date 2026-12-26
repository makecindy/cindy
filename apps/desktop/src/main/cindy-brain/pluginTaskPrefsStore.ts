import { desktopTaskWriter } from '../maker-ipc/pluginTaskWriterCore.js';
import { inspectSettingsJson, isSettingsRecord } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';
import path from 'node:path';

import {
  GHOST_ERRAND_PERMISSION_MODES,
  type GhostErrandPermissionMode,
} from '../../shared/ghost.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { decodeCatalogModelPin } from '../../shared/catalogModelPin.js';
import { isPluginTaskAgentDeviceId } from '../../shared/pluginTasks.js';
import { assertGhostPrefsWritable, relocateGhostPreferenceMaps } from './ghostPreferenceRelocation.js';
import {
  GHOST_CINDY_PREFS_FILE,
  clearLegacyOverrides,
  readLegacyOneshotPins,
  readLegacyOneshotPinsStrict,
} from './cindyPrefsStore.js';

export function clampPluginTaskPermissionMode(value: unknown, fallback: GhostErrandPermissionMode = 'ask'): GhostErrandPermissionMode {
  return typeof value === 'string' && (GHOST_ERRAND_PERMISSION_MODES as readonly string[]).includes(value)
    ? value as GhostErrandPermissionMode : fallback;
}

const log = desktopMakerLogger.child('errand-prefs-store');

export async function relocateGhostErrandPrefs(from: string, to: string): Promise<void> {
  const leaveWriter = desktopTaskWriter.enter();
  try {
    await relocateGhostPreferenceMaps('ghost-errand-prefs.json', ['errand', 'sessions'], from, to, () => {
      store = createStore();
    });
  } finally { leaveWriter(); }
}

export const PLUGIN_TASK_AGENT_KINDS = ['cc', 'codex', 'pi', 'acp'] as const;
export type PluginTaskAgentKind = (typeof PLUGIN_TASK_AGENT_KINDS)[number];

export const PLUGIN_TASK_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
export type PluginTaskEffort = (typeof PLUGIN_TASK_EFFORTS)[number];

export interface PluginTaskConfig {
  agentKind?: PluginTaskAgentKind;
  model?: string;
  effort?: PluginTaskEffort;
  fastMode?: boolean | 'ultrafast';
  providerId?: string;
  agentDeviceId?: string | null;
  modelGroup?: string;
  permissionMode?: GhostErrandPermissionMode;
  workingDir?: string;
}

interface PluginTaskPrefs {
  errand: Record<string, PluginTaskConfig>;
  sessions: Record<string, string>;
}

function sessionMapKey(ghostId: string, sessionKey?: string): string {
  return sessionKey ? `${ghostId}#${sessionKey}` : ghostId;
}

const DEFAULTS: PluginTaskPrefs = { errand: {}, sessions: {} };

function normalizeConfig(raw: unknown): PluginTaskConfig {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  const cfg: PluginTaskConfig = {};
  if (
    typeof r.agentKind === 'string' &&
    (PLUGIN_TASK_AGENT_KINDS as readonly string[]).includes(r.agentKind)
  ) {
    cfg.agentKind = r.agentKind as PluginTaskAgentKind;
  }
  if (typeof r.model === 'string' && r.model.length > 0 && r.model.length <= 128) {
    cfg.model = r.model;
  }
  if (
    typeof r.effort === 'string' &&
    (PLUGIN_TASK_EFFORTS as readonly string[]).includes(r.effort)
  ) {
    cfg.effort = r.effort as PluginTaskEffort;
  }
  if ((typeof r.fastMode === 'boolean' || r.fastMode === 'ultrafast')
    && (cfg.agentKind !== 'acp' || r.fastMode === false)) cfg.fastMode = r.fastMode;
  if (typeof r.providerId === 'string' && r.providerId.length > 0 && r.providerId.length <= 128
    && (cfg.agentKind !== 'acp' || r.providerId.startsWith('acp-plugin:'))) {
    cfg.providerId = r.providerId;
  }
  if ((r.agentDeviceId === null || isPluginTaskAgentDeviceId(r.agentDeviceId)) && cfg.agentKind && cfg.model && cfg.providerId) {
    cfg.agentDeviceId = r.agentDeviceId;
  }
  if (typeof r.modelGroup === 'string' && r.modelGroup.trim().length > 0 && r.modelGroup.length <= 128) {
    cfg.modelGroup = r.modelGroup.trim();
  }
  if (
    typeof r.permissionMode === 'string' &&
    (GHOST_ERRAND_PERMISSION_MODES as readonly string[]).includes(r.permissionMode)
  ) {
    cfg.permissionMode = r.permissionMode as GhostErrandPermissionMode;
  }
  if (typeof r.workingDir === 'string' && r.workingDir.length > 0 && r.workingDir.length <= 1024) {
    cfg.workingDir = r.workingDir;
  }
  return cfg;
}

function normalize(raw: unknown): PluginTaskPrefs {
  if (!raw || typeof raw !== 'object') return { errand: {}, sessions: {} };
  const errandRaw = (raw as { errand?: unknown }).errand;
  const errand: PluginTaskPrefs['errand'] = {};
  if (errandRaw && typeof errandRaw === 'object') {
    for (const [ghostId, cfgRaw] of Object.entries(errandRaw as Record<string, unknown>)) {
      const cfg = normalizeConfig(cfgRaw);
      if (Object.keys(cfg).length > 0) errand[ghostId] = cfg;
    }
  }
  const sessionsRaw = (raw as { sessions?: unknown }).sessions;
  const sessions: PluginTaskPrefs['sessions'] = {};
  if (sessionsRaw && typeof sessionsRaw === 'object') {
    for (const [ghostId, v] of Object.entries(sessionsRaw as Record<string, unknown>)) {
      if (typeof v === 'string' && v.length > 0 && v.length <= 128) sessions[ghostId] = v;
    }
  }
  return { errand, sessions };
}

function createStore() {
  return createOverrideSettingsFile<PluginTaskPrefs>({
    filePath: () => ownerScopedUserDataPath('ghost-errand-prefs.json'),
    defaults: DEFAULTS,
    normalize,
    log,
    label: 'ghost-errand-prefs',
    preserveUnreadableFile: true,
    assertWritable: () => desktopTaskWriter.assertOpen(),
  });
}

let store = createStore();

export function inspectGhostErrandPrefs(root: string) {
  return inspectSettingsJson(path.join(root, 'ghost-errand-prefs.json'), raw => {
    validateOptionalSettingsFields(raw, { errand: isSettingsRecord });
    if (isSettingsRecord(raw.errand)) for (const config of Object.values(raw.errand)) {
      if (!isSettingsRecord(config)) throw new Error('invalid errand preferences');
      const normalized = normalizeConfig(config);
      for (const key of ['agentKind', 'model', 'effort', 'fastMode', 'providerId', 'modelGroup', 'permissionMode', 'workingDir']) {
        if (Object.hasOwn(config, key) && !Object.hasOwn(normalized, key)) throw new Error('invalid errand preference');
      }
    }
    return normalize({ errand: raw.errand });
  });
}

let validateSelection: ((config: PluginTaskConfig, previous?: PluginTaskConfig) => Promise<void>) | null = null;
export function setPluginTaskConfigValidator(
  validator: (config: PluginTaskConfig, previous?: PluginTaskConfig) => Promise<void>,
): void {
  validateSelection = validator;
}
export async function validatePluginTaskConfig(raw: unknown, previous?: PluginTaskConfig | null): Promise<void> {
  const config = normalizeConfig(raw);
  if (raw && typeof raw === 'object') {
    for (const key of ['agentKind', 'model', 'providerId', 'agentDeviceId', 'modelGroup', 'effort', 'fastMode', 'permissionMode', 'workingDir'] as const) {
      if ((raw as Record<string, unknown>)[key] !== undefined && config[key] === undefined) {
        throw new Error(`任务配置 ${key} 无效，请重新选择`);
      }
    }
  }
  if (![config.agentKind, config.model, config.providerId, config.effort, config.fastMode].some(v => v !== undefined)) return;
  if (!validateSelection) throw new Error('模型服务尚未就绪，请稍后重试');
  await validateSelection(config, previous ?? undefined);
}

type LegacyPinMerge =
  | { kind: 'ignored' }
  | { kind: 'kept' }
  | { kind: 'migrated'; config: PluginTaskConfig };

function mergeLegacyPin(current: PluginTaskConfig, pin: string): LegacyPinMerge {
  const route = decodeCatalogModelPin(pin);
  if (!route || route.agentDeviceId) return { kind: 'ignored' };
  if (current.model !== undefined) return { kind: 'kept' };
  const rest: PluginTaskConfig = { ...current };
  delete rest.effort;
  delete rest.fastMode;
  delete rest.agentDeviceId;
  const next = normalizeConfig({
    ...rest,
    agentKind: route.agentKind === 'claude-code' ? 'cc' : route.agentKind,
    providerId: route.providerId,
    model: route.model,
  });
  if (next.model === undefined || next.providerId === undefined) return { kind: 'ignored' };
  return { kind: 'migrated', config: next };
}

function projectLegacyPin(
  current: PluginTaskConfig,
  legacy: Record<string, string | null> | null,
  ghostId: string,
): PluginTaskConfig {
  const pin = legacy && Object.hasOwn(legacy, ghostId) ? legacy[ghostId] : null;
  if (typeof pin === 'string') {
    const merged = mergeLegacyPin(current, pin);
    if (merged.kind === 'migrated') return merged.config;
  }
  return { ...current };
}

function projectLegacyPins(
  errand: Record<string, PluginTaskConfig>,
  legacy: Record<string, string | null>,
): Record<string, PluginTaskConfig> {
  const projected: Record<string, PluginTaskConfig> = { ...errand };
  for (const [ghostId, pin] of Object.entries(legacy)) {
    if (pin === null) continue;
    const merged = mergeLegacyPin(Object.hasOwn(projected, ghostId) ? projected[ghostId]! : {}, pin);
    if (merged.kind === 'migrated') projected[ghostId] = merged.config;
  }
  return projected;
}

function readLegacyPinsForProjection(): Record<string, string | null> | null {
  try {
    return readLegacyOneshotPins();
  } catch (error) {
    log.warn('legacy plugin oneshot pins unavailable for projection', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

const legacyPinMigrationDone = new Set<string>();

function migrateLegacyOneshotPins(): boolean {
  if (!desktopTaskWriter.accepting) return false;
  let scope: string;
  try {
    scope = ownerScopedUserDataPath(GHOST_CINDY_PREFS_FILE);
  } catch {
    return false;
  }
  if (legacyPinMigrationDone.has(scope)) return true;
  try {
    const legacy = readLegacyOneshotPins();
    if (legacy) {
      assertGhostPrefsWritable('ghost-errand-prefs.json');
      store.invalidateIfChanged();
      const errand = { ...store.read().errand };
      const migrated: string[] = [];
      const kept: string[] = [];
      const dropped: string[] = [];
      for (const [ghostId, pin] of Object.entries(legacy)) {
        if (pin === null) continue;
        const merged = mergeLegacyPin(Object.hasOwn(errand, ghostId) ? errand[ghostId]! : {}, pin);
        if (merged.kind === 'kept') {
          kept.push(ghostId);
          continue;
        }
        if (merged.kind === 'ignored') {
          dropped.push(ghostId);
          continue;
        }
        errand[ghostId] = merged.config;
        migrated.push(ghostId);
      }
      if (migrated.length > 0) store.writePatch({ errand });
      clearLegacyOverrides();
      log.info('legacy plugin oneshot pins migrated to plugin model preference', {
        source: GHOST_CINDY_PREFS_FILE,
        migrated,
        keptExistingModel: kept,
        droppedUnsupportedPins: dropped,
      });
    }
    legacyPinMigrationDone.add(scope);
    return true;
  } catch (error) {
    log.warn('legacy plugin oneshot pin migration failed; will retry', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export function readPluginTaskConfig(ghostId: string, options?: { allowMigrate?: boolean }): PluginTaskConfig {
  const migrated = options?.allowMigrate !== false && migrateLegacyOneshotPins();
  const legacy = migrated ? null : readLegacyPinsForProjection();
  store.invalidateIfChanged();
  const errand = store.read().errand;
  const current = Object.hasOwn(errand, ghostId) ? errand[ghostId]! : {};
  if (!migrated) return projectLegacyPin(current, legacy, ghostId);
  return { ...current };
}

export function readAllPluginTaskConfigs(options?: { allowMigrate?: boolean }): Record<string, PluginTaskConfig> {
  const migrated = options?.allowMigrate !== false && migrateLegacyOneshotPins();
  const legacy = migrated ? null : readLegacyPinsForProjection();
  store.invalidateIfChanged();
  let errand = store.read().errand;
  if (!migrated && legacy) errand = projectLegacyPins(errand, legacy);
  const copy: Record<string, PluginTaskConfig> = {};
  for (const [ghostId, cfg] of Object.entries(errand)) {
    copy[ghostId] = { ...cfg };
  }
  return copy;
}

export function readAllPluginTaskConfigsStrict(): Record<string, PluginTaskConfig> {
  const legacy = readLegacyOneshotPinsStrict();
  store.invalidateIfChanged();
  let errand = store.readStrict().errand;
  if (legacy) errand = projectLegacyPins(errand, legacy);
  const copy: Record<string, PluginTaskConfig> = {};
  for (const [ghostId, cfg] of Object.entries(errand)) {
    copy[ghostId] = { ...cfg };
  }
  return copy;
}

export function writePluginTaskConfig(ghostId: string, config: unknown): PluginTaskConfig {
  desktopTaskWriter.assertOpen();
  assertGhostPrefsWritable('ghost-errand-prefs.json');
  migrateLegacyOneshotPins();
  store.invalidateIfChanged();
  const errand = { ...store.read().errand };
  const cfg = config === null ? {} : normalizeConfig(config);
  if (Object.keys(cfg).length === 0) delete errand[ghostId];
  else errand[ghostId] = cfg;
  store.writePatch({ errand });
  log.info('ghost errand config written', { ghostId, keys: Object.keys(cfg) });
  return cfg;
}

export function readGhostErrandSessionId(ghostId: string, sessionKey?: string): string | null {
  store.invalidateIfChanged();
  return store.read().sessions[sessionMapKey(ghostId, sessionKey)] ?? null;
}

export function writeGhostErrandSessionId(
  ghostId: string,
  sessionId: string | null,
  sessionKey?: string,
): void {
  desktopTaskWriter.assertOpen();
  assertGhostPrefsWritable('ghost-errand-prefs.json');
  store.invalidateIfChanged();
  const key = sessionMapKey(ghostId, sessionKey);
  const sessions = { ...store.read().sessions };
  if (sessionId === null) delete sessions[key];
  else sessions[key] = sessionId;
  store.writePatch({ sessions });
  log.info('ghost errand session mapping written', { ghostId, sessionKey: sessionKey ?? null, sessionId });
}

export const __testing = {
  normalize,
  normalizeConfig,
  sessionMapKey,
  resetLegacyPinMigration: () => legacyPinMigrationDone.clear(),
};
export const getHostPluginErrandStore = () => store;
