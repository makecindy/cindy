export type ModelSwitchContextLevel = 'ok' | 'warn' | 'danger' | 'overflow';

export interface ModelSwitchContextAssessment {
  level: ModelSwitchContextLevel;
  projectedPct: number;
}

const WARN_RATIO = 0.7;
export const MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT = 90;
const DEFAULT_DANGER_PCT = MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT;
const MIN_THRESHOLD_PCT = 50;
const MAX_THRESHOLD_PCT = 95;

export interface AssessModelSwitchContextInput {
  contextTokens: number;
  targetContextWindow: number | undefined;
  autoCompactThresholdPct?: number;
}

export function shouldBlockLegacyRemotePiModelWindowSwitch(input: {
  hostGuardSupported: boolean;
  contextTokens: number | null | undefined;
  currentContextWindow: number | null | undefined;
  targetContextWindow: number | null | undefined;
}): boolean {
  return !input.hostGuardSupported;
}

export function assessModelSwitchContext(
  input: AssessModelSwitchContextInput,
): ModelSwitchContextAssessment {
  const { contextTokens, targetContextWindow, autoCompactThresholdPct } = input;
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) {
    return { level: 'ok', projectedPct: 0 };
  }
  if (
    targetContextWindow === undefined ||
    !Number.isFinite(targetContextWindow) ||
    targetContextWindow <= 0
  ) {
    return { level: 'ok', projectedPct: 0 };
  }

  const ratio = contextTokens / targetContextWindow;
  const projectedPct = Math.round(ratio * 100);

  let dangerPct = DEFAULT_DANGER_PCT;
  if (
    typeof autoCompactThresholdPct === 'number' &&
    Number.isFinite(autoCompactThresholdPct)
  ) {
    const rounded = Math.round(autoCompactThresholdPct);
    if (rounded >= MIN_THRESHOLD_PCT && rounded <= MAX_THRESHOLD_PCT) {
      dangerPct = rounded;
    }
  }

  if (ratio >= 1) return { level: 'overflow', projectedPct };
  if (ratio >= dangerPct / 100) return { level: 'danger', projectedPct };
  if (ratio >= WARN_RATIO) return { level: 'warn', projectedPct };
  return { level: 'ok', projectedPct };
}

export function shouldHandoffAfterContextAssessment(
  assessment: ModelSwitchContextAssessment,
): boolean {
  return assessment.level === 'danger' || assessment.level === 'overflow';
}

export function modelSwitchPreservesContextWindow(
  currentWindow: number | null | undefined,
  targetWindow: number | null | undefined,
): boolean {
  return typeof currentWindow === 'number' && Number.isFinite(currentWindow) && currentWindow > 0
    && typeof targetWindow === 'number' && Number.isFinite(targetWindow) && targetWindow >= currentWindow;
}

export function agentSwitchKeepsContextHeadroom(input: {
  contextTokens: number | null;
  currentContextWindow: number | null | undefined;
  targetContextWindow: number | null | undefined;
}): boolean {
  const { contextTokens, currentContextWindow, targetContextWindow } = input;
  if (typeof targetContextWindow !== 'number' || !Number.isFinite(targetContextWindow) || targetContextWindow <= 0) {
    return true;
  }
  if (
    typeof currentContextWindow === 'number' &&
    Number.isFinite(currentContextWindow) &&
    currentContextWindow > 0 &&
    targetContextWindow >= currentContextWindow
  ) {
    return true;
  }
  if (contextTokens === null) return false;
  return assessModelSwitchContext({ contextTokens, targetContextWindow }).level === 'ok';
}
