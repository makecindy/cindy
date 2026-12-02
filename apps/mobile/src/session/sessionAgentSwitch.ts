/**
 * 手机端跨 Agent 切换的纯契约适配：只接收 desktop main 的公开 pending intent，
 * 不在控制端持久化第二份真相。
 */
import type { MobileAgentCapabilities } from './agentCapabilities';
import { normalizePluginEngineSwitchIntent } from './pluginEngines';
import type { RemoteSession, RemoteSessionAgentSwitchIntent } from './types';

export type MobileSessionAgentKind = 'claude-code' | 'codex' | 'pi';

/**
 * desktop 意图投影拆成两个会话字段：切到内置引擎的进 agentSwitchIntent(既有展示与切换链路不变)，
 * 切到插件引擎的进 pluginEngineSwitchIntent(targetAgentKind = 'acp' 且带 acp-plugin: 标识)。
 * 两者互斥；非法值两边都按「无意图」。
 */
export function sessionAgentSwitchIntentPatch(
  value: unknown,
): {
  agentSwitchIntent: RemoteSessionAgentSwitchIntent | null;
  pluginEngineSwitchIntent: NonNullable<RemoteSession['pluginEngineSwitchIntent']> | null;
} {
  return {
    agentSwitchIntent: normalizeSessionAgentSwitchIntent(value),
    pluginEngineSwitchIntent: normalizePluginEngineSwitchIntent(value),
  };
}

/** 将不可信 device-link payload 收窄为公开 intent；非法值按“无意图”处理。 */
export function normalizeSessionAgentSwitchIntent(
  value: unknown,
): RemoteSessionAgentSwitchIntent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (
    item.targetAgentKind !== 'claude-code'
    && item.targetAgentKind !== 'codex'
    && item.targetAgentKind !== 'pi'
  ) return null;
  if (typeof item.model !== 'string' || item.model.length === 0) return null;
  // providerId 缺失(undefined)按 null 处理,与桌面 projectPendingAgentSwitchIntent 的
  // `providerId ?? null` 语义对齐——只有出现非 string / 非 null / 非 undefined 的脏值才判非法,
  // 避免协议演进或旧 host 漏发该字段时把合法 pending intent 静默丢弃。
  if (item.providerId != null && typeof item.providerId !== 'string') return null;
  if (item.effort !== undefined && typeof item.effort !== 'string') return null;
  if (item.fastMode !== undefined && (typeof item.fastMode !== 'boolean' && item.fastMode !== 'ultrafast')) return null;
  // 远程 Agent:只在这笔切换同时换 Agent 所在电脑时出现(null = 改回被控电脑本机)。
  // 缺省 = 位置不变;非空 string / null 之外的脏值与其它字段同口径判非法。
  if (
    item.agentDeviceId !== undefined
    && item.agentDeviceId !== null
    && (typeof item.agentDeviceId !== 'string' || item.agentDeviceId.length === 0)
  ) return null;
  return {
    targetAgentKind: item.targetAgentKind,
    ...(item.preparation === 'preparing' || item.preparation === 'failed' ? { preparation: item.preparation } : {}),
    ...(typeof item.preparationError === 'string' ? { preparationError: item.preparationError.slice(0, 4000) } : {}),
    model: item.model,
    providerId: typeof item.providerId === 'string' ? item.providerId : null,
    ...(typeof item.effort === 'string' && item.effort.length > 0
      ? { effort: item.effort }
      : {}),
    ...((typeof item.fastMode === 'boolean' || item.fastMode === 'ultrafast') ? { fastMode: item.fastMode } : {}),
    ...(item.agentDeviceId !== undefined
      ? { agentDeviceId: item.agentDeviceId as string | null }
      : {}),
  };
}

/** DB 会话行的 cc/codex 映射到 maker agent kind。 */
export function sessionAgentKind(session: Pick<RemoteSession, 'agentKind'>): MobileSessionAgentKind {
  return session.agentKind === 'codex' || session.agentKind === 'pi'
    ? session.agentKind
    : 'claude-code';
}

/** 手机是否应展示 Agent 分段；远程 SSH 仍由被控端能力限制。 */
export function supportsMobileSessionAgentSwitch(
  session: Pick<RemoteSession, 'remoteHostId' | 'orcaRole'>,
  capabilities: MobileAgentCapabilities | null,
): boolean {
  return capabilities?.supportsSessionAgentSwitch === true
    && !session.remoteHostId;
}

export function mobileAgentLabel(agentKind: MobileSessionAgentKind): string {
  return agentKind === 'codex' ? 'Codex' : agentKind === 'pi' ? 'Pi' : 'Claude Code';
}

/**
 * 边界行等不可信数据里的引擎名。'acp' = 插件引擎：用切换时记下的引擎名(fromEngineName /
 * toEngineName)，缺名称时用调用方本地化的通用名称(「插件引擎」)。
 */
export function mobileAgentLabelFromUnknown(
  agentKind: unknown,
  engineName?: unknown,
  pluginEngineFallback = 'Plugin engine',
): string {
  if (agentKind === 'acp') {
    return typeof engineName === 'string' && engineName.trim() ? engineName.trim() : pluginEngineFallback;
  }
  return agentKind === 'codex' ? 'Codex' : agentKind === 'pi' ? 'Pi' : 'Claude Code';
}

export function mobileAgentVendor(agentKind: MobileSessionAgentKind): 'cc' | 'codex' | 'pi' {
  return agentKind === 'claude-code' ? 'cc' : agentKind;
}

/** 任务的 Agent 是否在同账号另一台电脑上运行(desktop sessions.agent_device_id 非空)。 */
export function sessionAgentRunsOnOtherComputer(
  session: Pick<RemoteSession, 'agentDeviceId'> | null | undefined,
): boolean {
  return typeof session?.agentDeviceId === 'string' && session.agentDeviceId.length > 0;
}

/** pending intent 是否同时改 Agent 所在电脑(带 agentDeviceId 键,null = 改回被控电脑)。 */
export function intentChangesAgentLocation(
  intent: RemoteSessionAgentSwitchIntent | null | undefined,
): boolean {
  return !!intent && intent.agentDeviceId !== undefined;
}

/**
 * 下一条消息时 Agent 所在的电脑(与桌面 effectiveAgentDeviceId 同口径):pending intent 带
 * 位置就用它,否则用任务当前的位置。null = 被控电脑本机。
 */
export function effectiveAgentDeviceId(
  session: Pick<RemoteSession, 'agentDeviceId'> | null | undefined,
  intent: RemoteSessionAgentSwitchIntent | null | undefined,
): string | null {
  if (intent && intent.agentDeviceId !== undefined) return intent.agentDeviceId;
  return sessionAgentRunsOnOtherComputer(session) ? session!.agentDeviceId! : null;
}

/**
 * 选回任务当前的运行位置时不带位置，覆盖挂着的搬迁意图。
 * 固定位置的任务只接受当前电脑的目录。null 位置值指被控电脑。
 */
export function resolveAgentLocationPick(input: {
  movable: boolean;
  session: Pick<RemoteSession, 'agentDeviceId'> | null | undefined;
  catalogDeviceId: string | null;
}): { agentDeviceId?: string | null } | null {
  const current = effectiveAgentDeviceId(input.session, null);
  if (input.catalogDeviceId === current) return {};
  return input.movable ? { agentDeviceId: input.catalogDeviceId } : null;
}

/** agent_switch 边界行里 Agent 换电脑后的目标位置;缺 toAgentDeviceId 键 = 没换电脑。 */
export type AgentSwitchLocationTarget =
  | { kind: 'named'; name: string }
  | { kind: 'thisComputer' }
  | { kind: 'otherComputer' };

export function readAgentSwitchLocationTarget(
  data: Record<string, unknown> | undefined,
): AgentSwitchLocationTarget | null {
  if (!data || !Object.prototype.hasOwnProperty.call(data, 'toAgentDeviceId')) return null;
  const name = typeof data.toAgentDeviceName === 'string' ? data.toAgentDeviceName.trim() : '';
  if (name) return { kind: 'named', name };
  return data.toAgentDeviceId === null ? { kind: 'thisComputer' } : { kind: 'otherComputer' };
}

export interface ComposerModelPillCopyInput {
  /** 待生效切换的过程态（只标出 preparing / failed；待生效本身不再显示「下条消息」）。 */
  preparation?: 'preparing' | 'failed';
  /** 插件引擎（稳态任务或待切目标）；存在时覆盖内置模型文案。 */
  pluginEngine?: {
    /** 引擎展示名（已含缺省回退，如「Antigravity」或「插件引擎」）。 */
    engineName: string;
    /** 含远程电脑名时的来源说明（仅用于待切读屏）。 */
    sourceName: string;
    /** 「模型 · 深度」摘要；默认模型时为本地化「默认模型」与深度。 */
    modelSummary: string;
    /** true 表示未指定具体模型（默认模型），药丸保留「引擎名 · 默认模型」。 */
    isDefaultModel: boolean;
    /** true 表示下一条消息才切到该插件引擎。 */
    pending: boolean;
  } | null;
  /** 内置引擎目标模型摘要（含深度）。 */
  builtinModelSummary: string;
  /** 内置引擎待生效切换意图；无切换意图时为 null。 */
  builtinSwitch?: {
    targetAgentKind: MobileSessionAgentKind;
    switchesAgent: boolean;
  } | null;
  /** 下一条消息时 Agent 所在的另一台电脑展示名（缺名或同 deviceId 时不传）。 */
  nextAgentDeviceName?: string | null;
  labels: {
    preparation(state: 'preparing' | 'failed'): string;
    nextAgentSwitch(agent: string, model: string): string;
    nextModelSelection(model: string): string;
  };
}

export interface ComposerModelPillCopy {
  label: string;
  accessibilityDetails: string;
}

/**
 * 推导会话输入框模型药丸的可见文案与读屏说明（对齐桌面 ModelSelector 2026-11-30 裁决）：
 * - 药丸写的就是下一条消息会用的配置，待生效本身不再加「下条消息」前缀，也不加引擎名前缀；
 * - 只有需要感知的过程态（准备中 / 切换失败）在药丸前缀标出；
 * - 插件引擎在「默认模型」下保留引擎名前缀，具体模型名由图标表明引擎；
 * - 待生效时机、目标引擎与远程电脑名完整保留在读屏说明里。
 */
export function resolveComposerModelPillCopy(input: ComposerModelPillCopyInput): ComposerModelPillCopy {
  const preparationLabel = input.preparation === 'preparing' || input.preparation === 'failed'
    ? input.labels.preparation(input.preparation)
    : '';
  let targetLabel: string;
  let accessibilitySummary: string;
  if (input.pluginEngine) {
    const { engineName, sourceName, modelSummary, isDefaultModel, pending } = input.pluginEngine;
    targetLabel = isDefaultModel
      ? [engineName, modelSummary].filter(Boolean).join(' · ')
      : modelSummary;
    accessibilitySummary = pending
      ? input.labels.nextAgentSwitch(sourceName, modelSummary)
      : [engineName, modelSummary].filter(Boolean).join(' · ');
  } else {
    targetLabel = input.builtinModelSummary;
    accessibilitySummary = input.builtinModelSummary && input.builtinSwitch
      ? (input.builtinSwitch.switchesAgent
          ? input.labels.nextAgentSwitch(mobileAgentLabel(input.builtinSwitch.targetAgentKind), input.builtinModelSummary)
          : input.labels.nextModelSelection(input.builtinModelSummary))
      : input.builtinModelSummary;
  }
  const accessibilityTarget = input.nextAgentDeviceName
    ? [accessibilitySummary, input.nextAgentDeviceName].filter(Boolean).join(', ')
    : accessibilitySummary;
  return {
    label: [preparationLabel, targetLabel].filter(Boolean).join(' · '),
    accessibilityDetails: [preparationLabel, accessibilityTarget].filter(Boolean).join(' · '),
  };
}
