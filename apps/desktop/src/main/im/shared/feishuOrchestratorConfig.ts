import { IM_DEFAULT_EFFORT_OVERRIDES, IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings.js';
import type { ImOrchestratorConfig } from './types';

/**
 * Feishu 普通 IM 会话的产品默认值。
 *
 * 这些默认值属于 IM 编排层，不属于 feishu/ 适配层，也不属于桌面输入框的
 * UserPreferences。feishu/ 只负责渠道收发，不理解 agent、model、permission 的
 * 产品选择；新 IM 会话和 /new 都从这里的共享默认值出发，再叠加用户 override。
 *
 * 当前默认值的依据：
 *   - claude-code：系统默认 IM agent，用户可在 Settings 里覆盖为 Codex。
 *   - claude-opus-4-8：当前 IM 系统默认模型，未自定义用户随版本默认值升级。
 *   - auto：常规工具由 classifier 自动批准，敏感工具仍回落 canUseTool 卡片。
 *   - effortOverrides[claude-opus-4-8] = xhigh：目录 defaultEffort 是应用内默认，
 *     IM 普通会话默认需要更深推理；其它模型回落模型自己的 defaultEffort。
 */
export const FEISHU_ORCHESTRATOR_CONFIG: ImOrchestratorConfig = {
  agentKind: IM_DEFAULT_SETTINGS.agentKind,
  defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
  defaultPermissionMode: 'auto',
  effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
};
