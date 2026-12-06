/**
 * Claude / Codex 子代理模型覆盖的 main 进程事实源。
 *
 * 文件：<userData>/subagent-model-settings.json。默认值为 null，表示完全沿用 agent 原生逻辑。
 */

import {
  SUBAGENT_MODEL_SETTINGS_DEFAULTS,
  normalizeSubagentModelId,
  type SubagentModelSettings,
  type SubagentModelSettingsPatch,
} from '../../shared/subagentModelSettings.js';
import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';
import { ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';

import path from 'node:path';
import { isValidSubagentModelIdInput } from '../../shared/subagentModelSettings.js';
import { inspectSettingsFile, isSettingBoolean, validateOptionalSettingsFields } from './settings-inspection.js';

const log = desktopMakerLogger.child('subagent-model-settings-store');

/** 保留盘上旧键；不清理孤儿来源、不做动态准入、不读取凭据。 */
export function inspectSubagentModelSettings(ownerRoot: string) {
  return inspectSettingsFile({ filePath: () => path.join(ownerRoot, 'subagent-model-settings.json'),
    defaults: SUBAGENT_MODEL_SETTINGS_DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      claudeCode: isValidSubagentModelIdInput, claudeCodeProviderId: isValidSubagentModelIdInput,
      codexSmartSubagentRouting: isSettingBoolean,
    }),
  });
}

function settingsFilePath(): string {
  return ownerScopedUserDataPath('subagent-model-settings.json');
}

function normalize(raw: unknown): SubagentModelSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...SUBAGENT_MODEL_SETTINGS_DEFAULTS };
  }
  const input = raw as Record<string, unknown>;
  const claudeCode = normalizeSubagentModelId(input.claudeCode);
  return {
    claudeCode,
    // 磁盘直读同样执行配对不变量:模型未指定时来源无所依附,外部手改文件留下的
    // 孤儿 providerId 会让 isCustomized 误报「已自定义」却显示「不指定」(codex review)。
    claudeCodeProviderId:
      claudeCode === null ? null : normalizeSubagentModelId(input.claudeCodeProviderId),
    codexSmartSubagentRouting: input.codexSmartSubagentRouting === true,
  };
}

const ACTIVE_KEYS = new Set<keyof SubagentModelSettings>([
  'claudeCode',
  'claudeCodeProviderId',
  'codexSmartSubagentRouting',
]);

const store = createOverrideSettingsFile<SubagentModelSettings>({
  // Cloud settings reads only; ordinary writes are unchanged.
  validateOverrides: raw => validateOptionalSettingsFields(raw, {
    claudeCode: isValidSubagentModelIdInput, claudeCodeProviderId: isValidSubagentModelIdInput,
    codexSmartSubagentRouting: isSettingBoolean,
  }),
  filePath: settingsFilePath,
  defaults: SUBAGENT_MODEL_SETTINGS_DEFAULTS,
  normalize,
  // 写设置时顺便移除旧版 Codex 固定路由与护栏键；它们已不属于有效协议。
  mergeOverrides: ({ patch, next, defaults, overrides }) => {
    const activeOverrides = Object.fromEntries(
      Object.entries(overrides).filter(([key]) =>
        ACTIVE_KEYS.has(key as keyof SubagentModelSettings),
      ),
    );
    for (const key of Object.keys(patch) as Array<keyof SubagentModelSettings>) {
      if (next[key] === defaults[key]) delete activeOverrides[key];
      else activeOverrides[key] = next[key];
    }
    return activeOverrides;
  },
  log,
  label: 'subagent model',
});

/**
 * 每次新建 agent 会话 / codex app-server spawn 时读取。外部手改设置文件的生效
 * 时机按派发通道分:Claude 每会话独立 spawn,下一会话即生效;codex 共享
 * app-server,手改值在**下一次 app-server spawn**(应用重启或任一触发重启的
 * 设置变更)才进 `-c` 注入 —— 手改是逃生舱,不接文件监听换即时性;受支持的
 * 即时应用入口是设置 UI(变更会走 DeferredCodexRestart)。
 */
export function readSubagentModelSettings(): SubagentModelSettings {
  store.invalidateIfChanged();
  return store.read();
}

export function readSubagentModelSettingsState(): OverrideSettingsState<SubagentModelSettings> {
  store.invalidateIfChanged();
  const state = store.readState();
  // 磁盘孤儿自愈:手改文件留下的「有来源无模型」键已被 normalize 在 value 上归一为
  // null,但 override store 的 customizedKeys/isCustomized 取自 raw keys,会误报
  // 「已自定义」却显示「不指定」(codex review)。检测到时做一次清孤儿写回
  // (写 null = 删除该 override key,全空则删除文件)。仅设置 UI 的 State 读入口
  // 自愈;派发热路径 readSubagentModelSettings 只消费已归一的 value,无需触发写。
  const orphanPatch: SubagentModelSettingsPatch = {};
  if (state.value.claudeCode === null && state.customizedKeys.includes('claudeCodeProviderId')) {
    orphanPatch.claudeCodeProviderId = null;
  }
  const hasRetiredCodexKey = state.customizedKeys.some(
    (key) => !ACTIVE_KEYS.has(key as keyof SubagentModelSettings),
  );
  if (Object.keys(orphanPatch).length > 0 || hasRetiredCodexKey) {
    store.writePatch(orphanPatch);
    return store.readState();
  }
  return state;
}

export function writeSubagentModelSettingsPatch(patch: SubagentModelSettingsPatch): void {
  store.invalidateIfChanged();
  store.writePatch(patch);
  log.info('subagent model settings written', {
    customizedKeys: store.readState().customizedKeys,
  });
}

export function resetSubagentModelSettings(): SubagentModelSettings {
  store.invalidateIfChanged();
  return store.reset();
}

export const __testing = { normalize };

/** New-computer setup: values the user changed here (docs/product-rules/new-device-setup-migration.md). */
export const subagentModelPortableSettings = portableOverrideSettings(store);
/** Internal Host settings adapter; uses the native persistence and revision lock. */
export function getSubagentModelSettingsStore() { return store; }
