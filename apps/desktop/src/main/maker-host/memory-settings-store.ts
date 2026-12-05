import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';
/**
 * memory-settings-store —— memory 开关的 main 端持久化 source of truth。
 *
 * 背景:
 *  - Codex 的 enable 走 app-server in-memory enablement (重启即失效)
 *  - Claude 的 enable 走 BaseAgent.memoryOverride (内存字段)
 *  - Maker 的 enable 走 MakerMemoryManager.enabled (内存字段)
 *  三者都不持久化, 重启后用户上次设置丢失 → 这里收口落 JSON。
 *
 * 文件: <userData>/memory-settings.json
 *   { "maker": true, "claudeCode": true, "codex": true }
 *
 * Cindy 记忆开着时它统一为所有 harness 管理记忆, Claude Code / Codex 的原生记忆不生效,
 * 设置页也不显示那两行; 关掉 Cindy 记忆后才轮到 `claudeCode` / `codex` 生效并显示
 * (docs/product-rules/cindy-memory.md §6)。旧版本的 `pi` 字段 (Pi 压缩摘要的开关) 已随该
 * 功能移除, 读取时忽略, 不改写文件。
 *
 * 默认值跟原 runtime-configs.ts / maker-memory-host.ts 的硬编码对齐:
 *  - maker      : true (默认开启，用户可以关闭)
 *  - claudeCode : true  (Claude SDK autoMemoryEnabled 默认 true, host 跟随)
 *  - codex      : true  (host 强制开 to match Claude — 跟原 runtime-configs.ts:95 一致)
 *
 * 同步 R/W —— 文件小 (< 100B), Electron main 已是 background, 不会卡 UI 主线程。
 * read 失败 (corrupt JSON / 文件不存在) → 走默认值, 同时清掉坏文件避免反复报错。
 */

import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';
import { hasCommittedOwner, ownerScopedPath } from '../ownerContext.js';
import { userDataPath } from '../userDataPath.js';

import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './settings-inspection.js';
import { inspectSettingsJson } from './inspect-settings-json.js';

const log = desktopMakerLogger.child('memory-settings-store');

/** 调用方传入已捕获的 owner 目录；此入口不得加载或修复会话意图。 */
export function inspectMemorySettings(ownerRoot: string) {
  return inspectSettingsFile({ filePath: () => settingsFilePath(ownerRoot), defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      maker: isSettingBoolean, claudeCode: isSettingBoolean, codex: isSettingBoolean,
    }),
  });
}

export interface MemorySettings {
  maker: boolean;
  claudeCode: boolean;
  codex: boolean;
  /** Retired (Pi digest switch). Still in the frozen cloud snapshot and old files; never read or shown. */
  pi?: boolean;
}

const DEFAULTS: MemorySettings = {
  maker: true,
  claudeCode: true,
  codex: true,
};

export const MEMORY_SETTINGS_KEYS = ['maker', 'claudeCode', 'codex', 'pi'] as const;
export const LEGACY_MAKER_MIGRATION_KEY = 'legacyMakerMigrationOwner';
type MemorySettingsFile = MemorySettings & { [LEGACY_MAKER_MIGRATION_KEY]?: string };

export function inspectMemorySettingsForHost(ownerRoot: string) {
  return inspectSettingsJson(settingsFilePath(ownerRoot), (raw) => {
    validateAdditionalSettingsOverrides('memory', raw);
    return memorySettingsPublicState({
      value: normalize(raw),
      defaults: { ...DEFAULTS },
      customizedKeys: Object.keys(raw),
      isCustomized: false,
    });
  }, 64 * 1024);
}

export function memorySettingsPublicState(state: OverrideSettingsState<MemorySettings>): OverrideSettingsState<MemorySettings> {
  const customizedKeys = state.customizedKeys.filter(key => Object.hasOwn(DEFAULTS, key));
  return { value: state.value, defaults: state.defaults, customizedKeys, isCustomized: customizedKeys.length > 0 };
}

function settingsFilePath(rootPath?: string): string {
  return rootPath ? path.join(rootPath, 'memory-settings.json') : userDataPath('memory-settings.json');
}

function normalize(raw: unknown): MemorySettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    maker: typeof r.maker === 'boolean' ? r.maker : DEFAULTS.maker,
    claudeCode: typeof r.claudeCode === 'boolean' ? r.claudeCode : DEFAULTS.claudeCode,
    codex: typeof r.codex === 'boolean' ? r.codex : DEFAULTS.codex,
  };
}

const stores = new Map<string, ReturnType<typeof createOverrideSettingsFile<MemorySettingsFile>>>();

function currentStore(rootPath?: string) {
  const ownerRoot = rootPath ?? (hasCommittedOwner() ? ownerScopedPath() : null);
  const key = ownerRoot ?? '<global>';
  let current = stores.get(key);
  if (!current) {
    current = createOverrideSettingsFile<MemorySettingsFile>({
      validateOverrides: raw => validateAdditionalSettingsOverrides('memory', raw),
      filePath: () => settingsFilePath(ownerRoot ?? undefined),
      defaults: DEFAULTS,
      normalize,
      log,
      label: 'memory',
    });
    stores.set(key, current);
  }
  return current;
}

/**
 * 同步读取持久化设置. 第一次调用时从磁盘读, 后续调用走内存 cache.
 * IPC handler / runtime-configs.ts module load 都直接用同步读, 不引入 async race。
 */
export function readMemorySettings(options?: { rootPath?: string }): MemorySettings {
  return currentStore(options?.rootPath).read();
}

export function readMemorySettingsState(): OverrideSettingsState<MemorySettings> {
  return memorySettingsPublicState(currentStore().readState());
}

/**
 * 写一个字段, 落盘 + 更新 cache. 失败抛错让 IPC handler 反馈给 UI。
 */
export function writeMemorySetting<K extends Exclude<keyof MemorySettings, 'pi'>>(
  key: K,
  value: MemorySettings[K],
  options?: { preserveDefault?: boolean },
): OverrideSettingsState<MemorySettings> {
  currentStore().writePatch({ [key]: value } as Partial<MemorySettings>, {
    preserveDefaults: options?.preserveDefault === true,
  });
  log.info('memory setting written', { key, value });
  return readMemorySettingsState();
}

/**
 * 把旧版任一入口明确关闭记忆的用户意图迁成新默认下的 `maker:false` override。
 *
 * 旧默认值为 false 时，renderer localStorage 的 Maker 专属 marker 最精确；缺失时
 * 已持久化的任一 native false 是保留旧 opt-out 的可用证据。
 *
 * `legacyRendererValue=null` 表示旧 renderer marker 缺失；此时若存在 native false
 * 则迁移为 Maker false。marker=true 表示用户曾明确开启 Maker，迁移时保留这个显式 opt-in。
 * 已存在 maker override 时始终保持 main 端事实源。
 */
export function preserveLegacyMakerMemoryDisabled(
  legacyRendererValue: boolean | null,
): MemorySettings {
  const state = readMemorySettingsState();
  if (state.customizedKeys.includes('maker')) return state.value;
  if (legacyRendererValue === true) {
    // The new default is true, so keep an explicit legacy opt-in durable.
    return writeMemorySetting('maker', true, { preserveDefault: true }).value;
  }
  if (legacyRendererValue === false) {
    return writeMemorySetting('maker', false).value;
  }
  return state.value;
}

export function resetMemorySettings(): MemorySettings {
  return currentStore().reset();
}

/** New-computer setup: values the user changed here (docs/product-rules/new-device-setup-migration.md). */
export const memoryPortableSettings = portableOverrideSettings(() => currentStore());
/** Internal Host settings adapter; no new IPC or persistence location. */
export function getMemorySettingsStore(ownerRoot?: string) { return currentStore(ownerRoot); }
