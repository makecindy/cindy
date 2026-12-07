import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';
/**
 * agent-resource-settings-store —— agent 命令行资源占用治理的 main 端持久化设置。
 *
 * 文件: <userData>/agent-resource-settings.json
 *
 * 默认值为「不干预」,与本设置引入前的行为完全一致:
 *  - maxConcurrentCommands: 0 (不限制 agent Bash 命令的全局并发)
 *  - processPriority: 'normal' (不降 agent 进程优先级)
 *  - capToolchainThreads: false (不注入工具链限核 env)
 *
 * 配置层级:当前为隐藏配置(无 Settings UI,直接改 JSON 文件或由 agent 代改)。
 * 读取入口调 invalidateIfChanged(),文件被进程外修改后下次读取即生效,不需要重启;
 * 后续 Settings UI 接入(IPC 写路径)复用同一 store。
 */

import { userDataPath } from '../userDataPath.js';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';

import { inspectSettingsFile, isSettingBoolean, isSettingNumber, validateOptionalSettingsFields } from './settings-inspection.js';

const log = desktopMakerLogger.child('agent-resource-settings-store');

/** 只读偏好，不探测进程或修改优先级、线程限制。 */
export function inspectAgentResourceSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      maxConcurrentCommands: isSettingNumber,
      processPriority: (value) => value === 'normal' || value === 'low' || value === 'lowest',
      capToolchainThreads: isSettingBoolean,
    }),
  });
}

/**
 * agent 进程的 OS 调度优先级档位:
 *  - 'normal': 不干预(默认)。
 *  - 'low'   : nice/BELOW_NORMAL —— agent 照常用满空闲核,但前台应用永远优先。
 *  - 'lowest': nice 最低档 + macOS 上额外 taskpolicy -b(压到能效核,风扇安静),
 *              代价是 agent 任务明显变慢,agent 起的 dev server 也会变慢。
 *
 * POSIX 限制:非特权进程无法把已调低的优先级调回来——从 low/lowest 切回
 * normal 只对**新启动**的 agent 进程生效,在跑的进程保持原档直到退出
 * (macOS 的 taskpolicy 背景钳制是例外,可以清除)。
 */
export type AgentProcessPriority = 'normal' | 'low' | 'lowest';

export interface AgentResourceSettings {
  /**
   * 所有本地 Claude 会话(含 Orca worker、subagent)同时在跑的 Bash 命令数上限;
   * 超出的命令在启动前排队等待。0 = 不限(默认,历史行为)。
   */
  maxConcurrentCommands: number;
  /** agent 进程(claude / codex / pi / acp 插件引擎及其子进程)的调度优先级档位。 */
  processPriority: AgentProcessPriority;
  /**
   * 是否向 agent 进程注入工具链限核 env(VITEST_MAX_FORKS / MAKEFLAGS 等),
   * 防止单条测试/构建命令自己 fork 满全部核。只对新启动的 agent 进程生效;
   * 用户 env 里已有的同名变量不覆盖。
   */
  capToolchainThreads: boolean;
}

const DEFAULTS: AgentResourceSettings = {
  maxConcurrentCommands: 0,
  processPriority: 'normal',
  capToolchainThreads: false,
};

/** 默认值副本；只读调用方（如 Host 的 hold 期读取）据此拼装与 readState 相同的形状。 */
export function agentResourceSettingsDefaults(): AgentResourceSettings {
  return { ...DEFAULTS };
}

/** 上限的上限:超过这个值的并发治理已无意义,防手滑写进天文数字。IPC 写路径复用同一常量。 */
export const MAX_CONCURRENT_COMMANDS_CAP = 64;

function settingsFilePath(): string {
  return userDataPath('agent-resource-settings.json');
}

function normalize(raw: unknown): AgentResourceSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    maxConcurrentCommands:
      typeof r.maxConcurrentCommands === 'number' && Number.isFinite(r.maxConcurrentCommands)
        ? clampInt(r.maxConcurrentCommands, 0, MAX_CONCURRENT_COMMANDS_CAP)
        : DEFAULTS.maxConcurrentCommands,
    processPriority:
      r.processPriority === 'low' || r.processPriority === 'lowest'
        ? r.processPriority
        : DEFAULTS.processPriority,
    capToolchainThreads: r.capToolchainThreads === true,
  };
}

function clampInt(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(v)));
}

const store = createOverrideSettingsFile<AgentResourceSettings>({
  // Cloud settings reads only; ordinary writes are unchanged.
  validateOverrides: raw => validateAdditionalSettingsOverrides('agentResource', raw),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'agent-resource',
});

export function readAgentResourceSettings(): AgentResourceSettings {
  // 隐藏配置约定:直接改文件也是正式入口,读取前按 mtime 失效缓存。
  store.invalidateIfChanged();
  return store.read();
}

export function readAgentResourceSettingsState(): OverrideSettingsState<AgentResourceSettings> {
  store.invalidateIfChanged();
  return store.readState();
}

export function writeAgentResourceSetting<K extends keyof AgentResourceSettings>(
  key: K,
  value: AgentResourceSettings[K],
  options?: { repairMalformedFile?: boolean },
): void {
  // 写前同样按 mtime 失效缓存:隐藏配置约定允许直接改文件即生效,不失效的话
  // writePatch 会基于旧缓存的 overrides 计算,把进程外修改的其它 key 静默
  // 覆盖回去(bot review P1)。
  store.invalidateIfChanged();
  store.writePatch({ [key]: value } as Partial<AgentResourceSettings>, options);
  log.info('agent resource setting written', { key, value });
}

export function resetAgentResourceSettings(): AgentResourceSettings {
  return store.reset();
}

export const __testing = { normalize };

/** New-computer setup: values the user changed here (docs/product-rules/new-device-setup-migration.md). */
export const agentResourcePortableSettings = portableOverrideSettings(store);
/** Internal Host settings adapter; no new IPC or persistence location. */
export function getAgentResourceSettingsStore() { return store; }
