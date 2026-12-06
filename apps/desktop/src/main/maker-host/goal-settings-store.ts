/**
 * goal-settings-store —— `/goal` 自主目标的安全护栏**默认值**(main 端持久化)。
 *
 * 文件: <userData>/goal-settings.json(只存 user override,遵守规则 20)
 *
 * 这是「系统默认 + 用户 override + isCustomized + 恢复默认」模型(复用
 * createOverrideSettingsFile,同 collaboration / compaction settings)。三个护栏
 * 都**可空**:null = 不设该上限(允许"无限续跑/无预算")。当前 `/goal` 新建
 * 直接读取这里的默认值;目标编辑器只改当前 goal 行,不写全局默认。
 *
 * 系统默认(创作者推荐的安全体验):
 *  - maxTurns: null      默认不限轮数(让目标自然跑到 complete/blocked/用户停;
 *                        AI 首轮评估若发现任务过大仍可建议用户设个轮次上限)
 *  - budgetTokens: null  默认不设 token 预算(对齐 Codex 可空 tokenBudget)
 *  - noProgressLimit: 3  连续空轮(无 tool_use)上限
 */

import { app } from 'electron';
import path from 'node:path';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';

import { DEFAULT_GOAL_SETTINGS, normalizeGoalSettings, type GoalSettings } from '../goal-host/settings.js';
export type { GoalSettings } from '../goal-host/settings.js';

const log = desktopMakerLogger.child('goal-settings-store');

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'goal-settings.json');
}

const store = createOverrideSettingsFile<GoalSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULT_GOAL_SETTINGS,
  normalize: normalizeGoalSettings,
  log,
  label: 'goal',
});

export function readGoalSettings(): GoalSettings {
  return store.read();
}

export function readGoalSettingsState(): OverrideSettingsState<GoalSettings> {
  return store.readState();
}

/** 写一组护栏 override(预留给未来 settings UI 更新下次默认)。 */
export function writeGoalSettings(patch: Partial<GoalSettings>): void {
  store.writePatch(patch);
  log.info('goal settings written', { ...patch });
}

export function resetGoalSettings(): GoalSettings {
  return store.reset();
}

export const __testing = { normalize: normalizeGoalSettings, DEFAULTS: DEFAULT_GOAL_SETTINGS };

/** New-computer setup: values the user changed here (docs/product-rules/new-device-setup-migration.md). */
export const goalPortableSettings = portableOverrideSettings(store);
