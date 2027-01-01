export interface MobileModelOption {
  id: string;
  label: string;
  description?: string;
  efforts: string[];
  effortDisplayNames: Record<string, string>;
  defaultEffort: string | null;
  supportsFastMode: boolean;
  supportsUltrafastMode?: boolean;
  contextWindow?: number;
  newSessionDefault?: ('claude-code' | 'codex' | 'pi')[];
}

export interface MobileChoiceOption {
  id: string;
  label: string;
  description?: string;
}

export interface MobileAgentCapabilities {
  availableModels: MobileModelOption[];
  effortLevels: MobileChoiceOption[];
  permissionModes: MobileChoiceOption[];
  hasFastMode: boolean;
  planModeSupported: boolean;
  supportsSessionAgentSwitch?: boolean;
  supportsOrcaWorkerPermissionMode?: boolean;
  supportsOrcaWorkerUpdate?: boolean;
  supportsOrcaWorkerAgentDevice?: boolean;
  supportsOrcaWorkerModelGroup?: boolean;
  supportsModelRouteRequiresRouted?: boolean;
  supportsOrcaWorkerProject?: boolean;
  supportsOrcaWorkerDialogue?: boolean;
  supportsSideChatChildId?: boolean;
  supportsOrcaAgentRelocation?: boolean;
  supportsOrcaRemoteWorkerAgentRelocation?: boolean;
  supportsScheduleAgentDeviceSelection?: boolean;
  supportsScheduleModelGroup?: boolean;
  supportsScheduleGroupDelivery?: boolean;
  supportsScheduleLocalModelSelection?: boolean;
  supportsScheduleDesktopNotification?: boolean;
  supportsModelWindowSwitchGuard?: boolean;
  supportsRemoteModelWindowRebuild?: boolean;
}

export interface MobileSessionRuntimeOptions {
  modelOptions: MobileModelOption[];
  currentModel: MobileModelOption | null;
  effortOptions: MobileChoiceOption[];
  permissionOptions: MobileChoiceOption[];
  fastModeSupported: boolean;
  planModeSupported: boolean;
  capabilitiesLoaded: boolean;
}

export interface MobileRuntimeDraft {
  model: string;
  effort: string;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
}

export type MobileModelCategory = 'anthropic' | 'gpt' | 'gpt-budget' | 'google' | 'ungrouped';

export const MOBILE_MODEL_CATEGORY_LABEL: Record<MobileModelCategory, string> = {
  anthropic: 'Anthropic',
  gpt: 'GPT',
  'gpt-budget': 'GPT 折扣',
  google: 'Google',
  ungrouped: '未分组',
};

export interface MobileModelSwitchConfirmation {
  fromCategory: MobileModelCategory;
  toCategory: MobileModelCategory;
  fromLabel: string;
  toLabel: string;
  targetModelId: string;
  title: string;
  description: string;
}

export const MOBILE_EFFORT_LABELS: Record<string, string> = {
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
  ultra: '极致',
  persistent: '持久',
};

const ENGLISH_COMPACT_EFFORT_LABELS: Record<string, string> = {
  auto: 'Auto',
  balanced: 'Balanced',
  default: 'Default',
  extrahigh: 'Extra',
  high: 'High',
  low: 'Low',
  max: 'Max',
  maximum: 'Max',
  medium: 'Medium',
  minimal: 'Minimal',
  none: 'Off',
  off: 'Off',
  persistent: 'Persistent',
  standard: 'Standard',
  ultra: 'Ultra',
  xhigh: 'Extra',
};

export function compactEnglishEffortLabel(effort: string, displayName?: string): string {
  const normalizedEffort = effort.toLowerCase().replace(/[^a-z0-9]/g, '');
  const standardLabel = ENGLISH_COMPACT_EFFORT_LABELS[normalizedEffort];
  if (standardLabel) return standardLabel;

  return displayName?.trim() || effort;
}

const FALLBACK_EFFORT_OPTIONS: MobileChoiceOption[] = [
  { id: 'low', label: MOBILE_EFFORT_LABELS.low },
  { id: 'medium', label: MOBILE_EFFORT_LABELS.medium },
  { id: 'high', label: MOBILE_EFFORT_LABELS.high },
];

const FALLBACK_PERMISSION_OPTIONS: MobileChoiceOption[] = [
  { id: 'default', label: 'default' },
  { id: 'ask', label: 'ask' },
  { id: 'acceptEdits', label: 'acceptEdits' },
  { id: 'plan', label: 'plan' },
  { id: 'bypassPermissions', label: 'bypassPermissions' },
];

export function normalizeMobileAgentCapabilities(value: unknown): MobileAgentCapabilities | null {
  if (!isRecord(value)) return null;
  const availableModels = Array.isArray(value.availableModels)
    ? value.availableModels.map(normalizeModelOption).filter((item): item is MobileModelOption => !!item)
    : [];
  const effortLevels = Array.isArray(value.effortLevels)
    ? value.effortLevels.map(normalizeChoiceOption).filter((item): item is MobileChoiceOption => !!item)
      .map((item) => ({ ...item, label: MOBILE_EFFORT_LABELS[item.id] ?? item.label }))
    : [];
  const permissionModes = Array.isArray(value.permissionModes)
    ? value.permissionModes.map(normalizeChoiceOption).filter((item): item is MobileChoiceOption => !!item)
    : [];

  return {
    availableModels,
    effortLevels,
    permissionModes,
    hasFastMode: value.hasFastMode === true,
    planModeSupported: isRecord(value.planMode) && value.planMode.supported === true,
    supportsSessionAgentSwitch: value.supportsSessionAgentSwitch === true,
    supportsModelWindowSwitchGuard: value.supportsModelWindowSwitchGuard === true,
    supportsRemoteModelWindowRebuild: value.supportsRemoteModelWindowRebuild === true,
    supportsOrcaWorkerPermissionMode: value.supportsOrcaWorkerPermissionMode === true,
    supportsOrcaWorkerUpdate: value.supportsOrcaWorkerUpdate === true,
    supportsOrcaWorkerAgentDevice: value.supportsOrcaWorkerAgentDevice === true,
    supportsOrcaWorkerModelGroup: value.supportsOrcaWorkerModelGroup === true,
    supportsModelRouteRequiresRouted: value.supportsModelRouteRequiresRouted === true,
    supportsOrcaWorkerProject: value.supportsOrcaWorkerProject === true,
    supportsOrcaWorkerDialogue: value.supportsOrcaWorkerDialogue === true,
    supportsSideChatChildId: value.supportsSideChatChildId === true,
    supportsOrcaAgentRelocation: value.supportsOrcaAgentRelocation === true,
    supportsOrcaRemoteWorkerAgentRelocation: value.supportsOrcaRemoteWorkerAgentRelocation === true,
    supportsScheduleAgentDeviceSelection: value.supportsScheduleAgentDeviceSelection === true,
    supportsScheduleModelGroup: value.supportsScheduleModelGroup === true,
    supportsScheduleGroupDelivery: value.supportsScheduleGroupDelivery === true,
    supportsScheduleLocalModelSelection: value.supportsScheduleLocalModelSelection === true,
    ...(typeof value.supportsScheduleDesktopNotification === 'boolean'
      ? { supportsScheduleDesktopNotification: value.supportsScheduleDesktopNotification } : {}),
  };
}

export function shouldBlockLegacyRemoteModelWindowSwitch(args: {
  hostGuardSupported: boolean;
  agentKind: string | null | undefined;
  contextTokens: number | null | undefined;
  currentContextWindow: number | null | undefined;
  targetContextWindow: number | null | undefined;
}): boolean {
  if (args.hostGuardSupported) return false;
  if (args.agentKind === 'pi') return true;
  const { contextTokens, currentContextWindow, targetContextWindow } = args;
  const hasKnownWindows =
    typeof currentContextWindow === 'number' &&
    Number.isFinite(currentContextWindow) &&
    currentContextWindow > 0 &&
    typeof targetContextWindow === 'number' &&
    Number.isFinite(targetContextWindow) &&
    targetContextWindow > 0;
  if (!hasKnownWindows) return true;
  if (targetContextWindow >= currentContextWindow) return false;
  if (
    typeof contextTokens !== 'number' ||
    !Number.isFinite(contextTokens) ||
    contextTokens < 0
  ) {
    return true;
  }
  return contextTokens / targetContextWindow >= 0.9;
}

export function buildSessionRuntimeOptions(
  session: { model: string },
  capabilities: MobileAgentCapabilities | null,
): MobileSessionRuntimeOptions {
  const currentModel = capabilities?.availableModels.find((item) => item.id === session.model) ?? null;
  const modelEfforts = currentModel?.efforts ?? null;
  const effortMeta = new Map((capabilities?.effortLevels ?? []).map((item) => [item.id, item]));
  const effortOptions = modelEfforts
    ? modelEfforts.map((id) => ({
      id,
      label: currentModel?.effortDisplayNames[id] ?? effortMeta.get(id)?.label ?? MOBILE_EFFORT_LABELS[id] ?? id,
      description: effortMeta.get(id)?.description,
    }))
    : capabilities?.effortLevels.length
      ? capabilities.effortLevels
      : FALLBACK_EFFORT_OPTIONS;

  return {
    modelOptions: capabilities?.availableModels ?? [],
    currentModel,
    effortOptions,
    permissionOptions: capabilities?.permissionModes.length
      ? capabilities.permissionModes
      : FALLBACK_PERMISSION_OPTIONS,
    fastModeSupported: capabilities
      ? capabilities.hasFastMode && currentModel?.supportsFastMode === true
      : true,
    planModeSupported: capabilities?.planModeSupported === true,
    capabilitiesLoaded: !!capabilities,
  };
}

export function reconcileRuntimeDraftWithCapabilities<T extends MobileRuntimeDraft>(
  draft: T,
  capabilities: MobileAgentCapabilities | null,
): T {
  if (!capabilities) return draft;
  const currentModel = capabilities.availableModels.find((item) => item.id === draft.model)
    ?? (draft.model ? null : capabilities.availableModels[0])
    ?? null;
  if (!currentModel && draft.model) return draft;
  const model = currentModel?.id ?? draft.model;
  const runtime = buildSessionRuntimeOptions({ model }, capabilities);
  const effortIds = new Set(runtime.effortOptions.map((item) => item.id));
  const permissionIds = new Set(runtime.permissionOptions.map((item) => item.id));
  const nextEffort = effortIds.size === 0
    ? ''
    : effortIds.has(draft.effort)
      ? draft.effort
      : currentModel?.defaultEffort && effortIds.has(currentModel.defaultEffort)
        ? currentModel.defaultEffort
        : runtime.effortOptions[0]?.id ?? '';
  const nextPermissionMode = permissionIds.size > 0 && !permissionIds.has(draft.permissionMode)
    ? runtime.permissionOptions[0]?.id ?? draft.permissionMode
    : draft.permissionMode;
  const nextFastMode = runtime.fastModeSupported && (draft.fastMode !== 'ultrafast' || currentModel?.supportsUltrafastMode === true) ? draft.fastMode : false;

  if (
    draft.model === model
    && draft.effort === nextEffort
    && draft.permissionMode === nextPermissionMode
    && draft.fastMode === nextFastMode
  ) {
    return draft;
  }

  return {
    ...draft,
    model,
    effort: nextEffort,
    permissionMode: nextPermissionMode,
    fastMode: nextFastMode,
  };
}

export function categorizeMobileModel(id: string): MobileModelCategory {
  const lower = id.toLowerCase();
  const tail = lower.slice(lower.lastIndexOf('/') + 1);
  if (lower.startsWith('claude-') || tail.startsWith('claude-')) return 'anthropic';
  if (
    (lower.startsWith('openai-codex/') && lower.length > 'openai-codex/'.length) ||
    (lower.startsWith('codex/') && lower.length > 'codex/'.length)
  ) return 'gpt-budget';
  if (lower.startsWith('gpt-') || tail.startsWith('gpt-')) return 'gpt';
  if (lower.startsWith('gemini-') || tail.startsWith('gemini-')) return 'google';
  return 'ungrouped';
}

export function isMobileHistoryCompatibleModelSwitch(
  from: MobileModelCategory,
  to: MobileModelCategory,
): boolean {
  return (
    (from === 'gpt' && to === 'gpt-budget') ||
    (from === 'gpt-budget' && to === 'gpt')
  );
}

export function buildMobileModelSwitchConfirmation({
  currentModelId,
  messageCount,
  targetModelId,
}: {
  currentModelId: string;
  messageCount: number;
  targetModelId: string;
}): MobileModelSwitchConfirmation | null {
  if (!currentModelId || !targetModelId || currentModelId === targetModelId || messageCount <= 0) {
    return null;
  }
  const fromCategory = categorizeMobileModel(currentModelId);
  const toCategory = categorizeMobileModel(targetModelId);
  if (fromCategory === toCategory || isMobileHistoryCompatibleModelSwitch(fromCategory, toCategory)) {
    return null;
  }
  const fromLabel = MOBILE_MODEL_CATEGORY_LABEL[fromCategory];
  const toLabel = MOBILE_MODEL_CATEGORY_LABEL[toCategory];
  return {
    fromCategory,
    toCategory,
    fromLabel,
    toLabel,
    targetModelId,
    title: `切换到 ${toLabel} 模型?`,
    description: `这个任务已有历史消息。${fromLabel} 和 ${toLabel} 的消息格式可能不兼容，切换后旧上下文可能无法继续使用。`,
  };
}

function normalizeModelOption(value: unknown): MobileModelOption | null {
  if (!isRecord(value)) return null;
  const id = readString(value.id);
  if (!id) return null;
  const effortDisplayNames = isRecord(value.effortDisplayNames)
    ? Object.fromEntries(Object.entries(value.effortDisplayNames).filter((entry): entry is [string, string] =>
      typeof entry[1] === 'string',
    ))
    : {};
  const contextWindow =
    typeof value.contextWindow === 'number' &&
    Number.isFinite(value.contextWindow) &&
    value.contextWindow > 0
      ? value.contextWindow
      : undefined;
  const newSessionDefault = Array.isArray(value.newSessionDefault)
    ? [...new Set(value.newSessionDefault.filter(
      (item): item is 'claude-code' | 'codex' | 'pi' =>
        item === 'claude-code' || item === 'codex' || item === 'pi',
    ))]
    : [];
  return {
    id,
    label: readString(value.displayName) ?? id,
    description: readString(value.description) ?? undefined,
    efforts: Array.isArray(value.efforts)
      ? value.efforts.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [],
    effortDisplayNames,
    defaultEffort: readString(value.defaultEffort),
    supportsFastMode: value.supportsFastMode === true,
    supportsUltrafastMode: value.supportsUltrafastMode === true,
    ...(contextWindow ? { contextWindow } : {}),
    ...(newSessionDefault.length > 0 ? { newSessionDefault } : {}),
  };
}

function normalizeChoiceOption(value: unknown): MobileChoiceOption | null {
  if (!isRecord(value)) return null;
  const id = readString(value.id);
  if (!id) return null;
  return {
    id,
    label: readString(value.displayName) ?? id,
    description: readString(value.description) ?? undefined,
  };
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export type FastMode = boolean | 'ultrafast';

export const MODEL_SPEEDS = ['standard', 'fast', 'ultrafast'] as const;
export type ModelSpeed = (typeof MODEL_SPEEDS)[number];

export function normalizeModelSpeeds(value: unknown): ModelSpeed[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const speeds = MODEL_SPEEDS.filter((speed) => value.includes(speed));
  return speeds.some((speed) => speed !== 'standard') ? speeds : undefined;
}

export function modelSpeedOf(value: unknown): ModelSpeed {
  return value === 'ultrafast' ? 'ultrafast' : value === true ? 'fast' : 'standard';
}

export function fastModeOfSpeed(speed: ModelSpeed): FastMode {
  return speed === 'ultrafast' ? 'ultrafast' : speed === 'fast';
}

export function offersFastMode(speeds: readonly ModelSpeed[] | null | undefined, value: unknown): boolean {
  const speed = modelSpeedOf(value);
  return speeds?.length ? speeds.includes(speed) : speed === 'standard';
}

export function convergeFastMode(speeds: readonly ModelSpeed[] | null | undefined, value: unknown): FastMode {
  if (offersFastMode(speeds, value)) return fastModeOfSpeed(modelSpeedOf(value));
  return fastModeOfSpeed(speeds?.[0] ?? 'standard');
}

export function fastModeToStorage(value: unknown): number {
  return value === 'ultrafast' || value === 2 ? 2 : value === true || value === 1 ? 1 : 0;
}

export function fastModeFromStorage(value: unknown): FastMode {
  return value === 2 ? 'ultrafast' : value === 1 || value === true;
}
