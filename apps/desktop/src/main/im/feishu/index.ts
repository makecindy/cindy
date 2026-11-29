/**
 * main/im/feishu/index.ts
 * ---------------------------------------------------------------------------
 * Wire a feishu IM transport up to the shared orchestrator.
 *
 * 设置页那份个人 bot 在 app ready 时接一次(订阅随进程存活); 伙伴自有连接每条一份
 * 传输层实例, 带 `instanceKey` 与 `companionBotId`, 可随连接移除而注销。
 *
 * The caller passes an ImOrchestratorConfig that holds all IM-layer product
 * decisions (agent kind, default model, default permission mode, effort
 * overrides) — 编排逻辑全部在 im/shared/, 本文件只组装 feishu adapter。
 */

import type { FeishuIM } from '@cindy/im';
import { IM_DEFAULT_EFFORT_OVERRIDES, IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings.js';

import { createImOrchestrator, type ImOrchestrator } from '../shared/orchestrator';
import type { ImOrchestratorConfig } from '../shared/types';
import { buildFeishuAdapterCore, type FeishuAdapterPorts } from './adapterCore';

/** 兼容别名 — 历史命名, 形状即 ImOrchestratorConfig。 */
export type FeishuOrchestratorConfig = ImOrchestratorConfig;

export const FEISHU_ORCHESTRATOR_CONFIG: ImOrchestratorConfig = {
  agentKind: IM_DEFAULT_SETTINGS.agentKind,
  defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
  defaultPermissionMode: 'auto',
  effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
};

export interface WireFeishuOrchestratorOptions {
  /** Platform-owned filesystem and localized text; the channel logic stays shared. */
  adapterPorts: FeishuAdapterPorts;
  /** 注册表键(缺省 = 渠道名, 即设置页那份)。 */
  instanceKey?: string;
  /** 固定 id(伙伴自有连接), 或每条消息现读(设置页那份个人机器人的「谁来回复」)。 */
  companionBotId?: string | (() => string | null);
}

export function wireFeishuOrchestrator(
  feishuIm: FeishuIM,
  config: ImOrchestratorConfig,
  options: WireFeishuOrchestratorOptions,
): ImOrchestrator {
  return createImOrchestrator(
    buildFeishuAdapterCore(feishuIm, config, options.adapterPorts, {
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    }),
    {
      ...(options.instanceKey ? { instanceKey: options.instanceKey } : {}),
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    },
  );
}
