import { inspectSettingsJson, isSettingsRecord } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';
import path from 'node:path';
/**
 * User preferences for plugin-created ordinary tasks. The legacy errand adapter
 * consumes these same preferences; it does not own the model/permission policy.
 * Keep ghost-errand-prefs.json and its `errand`/`sessions` keys for installed-plugin
 * compatibility. `sessions` belongs only to the old errand sessionKey adapter.
 * Empty model preferences use the originating task or the current new-task route.
 * New ordinary tasks use ask; the legacy adapter retains its historical default.
 * Permissions stay independently user-owned, never caller-inherited.
 * A plugin that hides its Host task card does not read or use this store at runtime.
 * Model admission belongs to the shared ordinary-session resolver, never this store.
 * The same model fields are the plugin's single "model" preference: Cindy quick
 * answers (cindy.text.oneshot) use them too; empty = the system auxiliary model.
 * Legacy per-ability oneshot catalog pins (ghost-cindy-prefs.json `overrides`)
 * are migrated here once on first read; see migrateLegacyOneshotPins.
 * `agentDeviceId` saves where the Agent runs (another computer or share:<id>), like
 * an explicit plugin route: tasks stay on this computer and the Agent runs there.
 * Quick answers are local one-shot requests, so a remote model leaves them on the
 * declared/auxiliary chain instead of borrowing a local namesake.
 */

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

/** User-owned plugin task permission policy. A model source never grants authority. */
export function clampPluginTaskPermissionMode(value: unknown, fallback: GhostErrandPermissionMode = 'ask'): GhostErrandPermissionMode {
  return typeof value === 'string' && (GHOST_ERRAND_PERMISSION_MODES as readonly string[]).includes(value)
    ? value as GhostErrandPermissionMode : fallback;
}

const log = desktopMakerLogger.child('errand-prefs-store');

export async function relocateGhostErrandPrefs(from: string, to: string): Promise<void> {
  await relocateGhostPreferenceMaps('ghost-errand-prefs.json', ['errand', 'sessions'], from, to, () => {
    store = createStore();
  });
}

/** 插件任务可选的 agent 种类(与 sessions.agent_kind 同词汇表)。 */
export const PLUGIN_TASK_AGENT_KINDS = ['cc', 'codex', 'pi', 'acp'] as const;
export type PluginTaskAgentKind = (typeof PLUGIN_TASK_AGENT_KINDS)[number];

/** 插件任务可选的思考强度(与 worker 同集合;包含 minimal)。 */
export const PLUGIN_TASK_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type PluginTaskEffort = (typeof PLUGIN_TASK_EFFORTS)[number];

/** 单插件的任务配置(全部可缺省;缺省语义见文件头)。 */
export interface PluginTaskConfig {
  agentKind?: PluginTaskAgentKind;
  model?: string;
  effort?: PluginTaskEffort;
  fastMode?: boolean | 'ultrafast';
  providerId?: string;
  /**
   * Agent 运行位置:同账号另一台电脑或 share:<id>;null = 明确选本机。缺省保留历史
   * 默认/errand 复用语义。只随完整模型组合保存,单独出现视为脏数据丢弃。
   */
  agentDeviceId?: string | null;
  /** 可选智能路由 id；与上面的具体模型字段成对保存，旧插件或路由失效时回落具体模型。 */
  modelGroup?: string;
  permissionMode?: GhostErrandPermissionMode;
  /** 绝对路径(用户亲选的项目目录);缺省 = 专属对话目录。 */
  workingDir?: string;
}

interface PluginTaskPrefs {
  errand: Record<string, PluginTaskConfig>;
  /**
   * 映射键 → 专属 errand 会话 id(runner 复用映射)。键形态两种:
   * `ghostId` = 该插件的缺省共用间;`ghostId#sessionKey` = 按钥匙分的间
   * (ghostId 与 sessionKey 的合法字符集都不含 `#`,拼接无歧义)。放在偏好
   * 文件里而非 DB:这是"哪间是它的干活间"的宿主侧记忆,丢了(手删/损坏)
   * 的后果只是下一单重建一间,不值得动 sessions schema(migration 风险不对等)。
   */
  sessions: Record<string, string>;
}

/** sessions 表的映射键(见 PluginTaskPrefs.sessions 注释)。 */
function sessionMapKey(ghostId: string, sessionKey?: string): string {
  return sessionKey ? `${ghostId}#${sessionKey}` : ghostId;
}

const DEFAULTS: PluginTaskPrefs = { errand: {}, sessions: {} };

/** 单字段清洗:类型/值域不合法一律丢弃(= 回到跟随默认),不迁就脏数据。 */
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
  });
}

let store = createStore();

/** Saved Host choices only, never starts an errand or resolves its model connection. */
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
    // Session mappings are runtime association data, not configuration to inspect.
    return normalize({ errand: raw.errand });
  });
}

// Register owns the runtime catalog; configuration persistence never builds another picker.
let validateSelection: ((config: PluginTaskConfig, previous?: PluginTaskConfig) => Promise<void>) | null = null;
export function setPluginTaskConfigValidator(
  validator: (config: PluginTaskConfig, previous?: PluginTaskConfig) => Promise<void>,
): void {
  validateSelection = validator;
}
// previous = the config already saved for this plugin, when the caller has it. It lets a host
// without a remote catalog keep an unchanged saved remote route; it never grants a new one.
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

/**
 * 单条旧钉档 → 当前配置的映射(读取投影与落盘迁移共用同一优先级):
 * 已有 model 的配置保持不变;轻量档位键、解码失败、跨设备钉档丢弃;
 * effort/fastMode/agentDeviceId 一律清空,由新模型默认补。
 */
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
  // 旧钉档是本机目录项,不继承任何运行位置。
  delete rest.agentDeviceId;
  const next = normalizeConfig({
    ...rest,
    agentKind: route.agentKind === 'claude-code' ? 'cc' : 'codex',
    providerId: route.providerId,
    model: route.model,
  });
  if (next.model === undefined || next.providerId === undefined) return { kind: 'ignored' };
  return { kind: 'migrated', config: next };
}

/**
 * 只读地把旧钉档叠到已存配置上,不写 ghost-errand-prefs.json,也不清
 * ghost-cindy-prefs.json。coexistence hold 下的快照必须看到桌面原读取会看到的模型。
 */
function projectLegacyPins(
  errand: Record<string, PluginTaskConfig>,
  legacy: Record<string, string | null>,
): Record<string, PluginTaskConfig> {
  const projected: Record<string, PluginTaskConfig> = { ...errand };
  for (const [ghostId, pin] of Object.entries(legacy)) {
    if (pin === null) continue;
    const merged = mergeLegacyPin(projected[ghostId] ?? {}, pin);
    if (merged.kind === 'migrated') projected[ghostId] = merged.config;
  }
  return projected;
}

/**
 * 旧钉档的只读投影读取;文件不可读/不存在返回 null(= 没有可解释的旧钉档)。
 */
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

/** 已完成旧钉档迁移的 owner 作用域(按旧文件的 owner 路径区分账号)。 */
const legacyPinMigrationDone = new Set<string>();

/**
 * 一次性迁移(幂等):旧插件详情「Cindy 能力」里快问快答的目录钉(cat: 编码的
 * 供应商×agent×模型)→ 本插件的「模型」字段。规则:
 * - 只在该插件的任务配置还没有 model 时写入 agentKind/providerId/model;effort 与
 *   fastMode 留空,由现有解析按模型默认补;权限、目录等其它字段原样保留;
 * - 已有 model(用户已显式选过)、轻量档位键(非 cat:)、解码失败的值,以及图像/
 *   视频/向量覆盖一律丢弃(它们从此跟随系统默认);
 * - 先写新配置、再删旧文件的 `overrides` 键:中途失败下一次读取重跑,已写入的
 *   插件因已有 model 被跳过,不会重复或覆盖。
 */
function migrateLegacyOneshotPins(): void {
  let scope: string;
  try {
    scope = ownerScopedUserDataPath(GHOST_CINDY_PREFS_FILE);
  } catch {
    return;
  }
  if (legacyPinMigrationDone.has(scope)) return;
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
        const merged = mergeLegacyPin(errand[ghostId] ?? {}, pin);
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
  } catch (error) {
    // 迁移失败(偏好正在搬迁/文件暂不可写)不影响读取:本次按现有配置返回,下次重试。
    log.warn('legacy plugin oneshot pin migration failed; will retry', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 读某插件的任务配置(缺省空对象 = 全跟随默认)。 */
export function readPluginTaskConfig(ghostId: string, options?: { allowMigrate?: boolean }): PluginTaskConfig {
  if (options?.allowMigrate !== false) migrateLegacyOneshotPins();
  // mtime 守卫现读:直接改文件也算配置入口(与 cindy prefs 同契约)。
  store.invalidateIfChanged();
  return store.read().errand[ghostId] ?? {};
}

/**
 * 读取当前 owner 全部插件任务配置快照（供客户端同步镜像复用）。
 * `allowMigrate: false` 严格只读：不迁移落盘、不写任何偏好文件，但仍按落盘迁移
 * 完全相同的优先级把旧钉档投影进结果，因此快照与桌面原读取一致。
 */
export function readAllPluginTaskConfigs(options?: { allowMigrate?: boolean }): Record<string, PluginTaskConfig> {
  if (options?.allowMigrate !== false) {
    migrateLegacyOneshotPins();
  }
  store.invalidateIfChanged();
  let errand = store.read().errand;
  if (options?.allowMigrate === false) {
    const legacy = readLegacyPinsForProjection();
    if (legacy) errand = projectLegacyPins(errand, legacy);
  }
  const copy: Record<string, PluginTaskConfig> = {};
  for (const [ghostId, cfg] of Object.entries(errand)) {
    copy[ghostId] = { ...cfg };
  }
  return copy;
}

/**
 * Strict snapshot for the client-mode mirror. A preference file that exists but
 * cannot be read must not be published as "nothing saved": only ENOENT is
 * absence. Either source throwing keeps the whole errand slice non-authoritative.
 */
export function readAllPluginTaskConfigsStrict(): Record<string, PluginTaskConfig> {
  store.invalidateIfChanged();
  let errand = store.readStrict().errand;
  const legacy = readLegacyOneshotPinsStrict();
  if (legacy) errand = projectLegacyPins(errand, legacy);
  const copy: Record<string, PluginTaskConfig> = {};
  for (const [ghostId, cfg] of Object.entries(errand)) {
    copy[ghostId] = { ...cfg };
  }
  return copy;
}

/**
 * 整份替换某插件的任务配置(设置卡整卡提交);传 null / 清洗后为空
 * 即删除条目(恢复全跟随默认,规则 20 语义)。入参收 unknown:IPC 层只做
 * 形状粗筛,逐字段值域清洗统一在这里(单一执法点)。返回清洗后的落盘值。
 */
export function writePluginTaskConfig(ghostId: string, config: unknown): PluginTaskConfig {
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

/** 读某插件的专属 errand 会话 id(可带分会话钥匙);null = 还没建过(或映射被清)。 */
export function readGhostErrandSessionId(ghostId: string, sessionKey?: string): string | null {
  store.invalidateIfChanged();
  return store.read().sessions[sessionMapKey(ghostId, sessionKey)] ?? null;
}

/** 写/清某插件的专属 errand 会话映射(可带分会话钥匙;null 即清除;会话失效重建时更新)。 */
export function writeGhostErrandSessionId(
  ghostId: string,
  sessionId: string | null,
  sessionKey?: string,
): void {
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
