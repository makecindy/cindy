import { composeAtomicModelSelection } from '@cindy/model-providers';

import {
  assessModelSwitchContext,
  MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
  shouldHandoffAfterContextAssessment,
} from './modelSwitchAssessment.js';

export type RuntimeModelSwitchGate = {
  skipRebuild: boolean;
  defer: boolean;
  reject?: 'remote-shrink-rebuild';
};

export interface RuntimeModelSwitchGateInput {
  inTurn: boolean;
  isRemote: boolean;
  agentKind: string | null | undefined;
  runtimeRouteChanged: boolean;
  verifiedTargetWindow: number | null | undefined;
  verifiedCurrentWindow: number | null | undefined;
  contextTokensKnown: boolean;
  contextTokens: number;
}

function isPositiveWindow(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function assessRuntimeModelSwitchGate(
  input: RuntimeModelSwitchGateInput,
): RuntimeModelSwitchGate {
  if (input.isRemote && input.inTurn) {
    return { skipRebuild: true, defer: true };
  }
  if (input.agentKind === 'codex') return { skipRebuild: true, defer: false };
  if (input.agentKind === 'pi' && input.inTurn && input.runtimeRouteChanged) {
    return { skipRebuild: true, defer: true };
  }
  if (!input.runtimeRouteChanged) {
    return { skipRebuild: true, defer: false };
  }

  const targetWindow = input.verifiedTargetWindow;
  if (
    !isPositiveWindow(targetWindow) ||
    !input.contextTokensKnown
  ) {
    return { skipRebuild: true, defer: false };
  }

  const assessment = assessModelSwitchContext({
    contextTokens: input.contextTokens,
    targetContextWindow: targetWindow,
    autoCompactThresholdPct: MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
  });
  const needsRebuild = assessment.level === 'danger' || assessment.level === 'overflow';
  if (!needsRebuild) {
    return { skipRebuild: true, defer: false };
  }
  if (input.isRemote) {
    return { skipRebuild: false, defer: false, reject: 'remote-shrink-rebuild' };
  }
  if (input.inTurn) {
    return { skipRebuild: false, defer: true };
  }
  return { skipRebuild: false, defer: false };
}

export function shouldSkipColdPiWindowRehydration(input: {
  contextTokens: number | null | undefined;
  targetContextWindow: number | null | undefined;
}): boolean {
  const { contextTokens, targetContextWindow } = input;
  if (
    typeof contextTokens !== 'number' ||
    !Number.isFinite(contextTokens) ||
    contextTokens < 0
  ) {
    return false;
  }
  if (!isPositiveWindow(targetContextWindow)) return false;
  return !shouldHandoffAfterContextAssessment(
    assessModelSwitchContext({
      contextTokens,
      targetContextWindow,
      autoCompactThresholdPct: MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
    }),
  );
}

export function buildDeferredRuntimeSelectionProfile<
  TAgent extends string,
  TEffort extends string | null = string | null,
>(input: {
  agentKind: TAgent;
  model: string;
  providerId: string | null;
  atomicSelection?: { effort: TEffort; fastMode: boolean | 'ultrafast' } | null;
  currentEffort?: TEffort;
  currentFastMode: boolean | 'ultrafast';
}): {
  agentKind: TAgent;
  model: string;
  providerId: string | null;
  effort: TEffort | null;
  fastMode: boolean | 'ultrafast';
} {
  return {
    agentKind: input.agentKind,
    model: input.model,
    providerId: input.providerId,
    effort: input.atomicSelection ? input.atomicSelection.effort : input.currentEffort ?? null,
    fastMode: input.atomicSelection?.fastMode ?? input.currentFastMode,
  };
}

export type DeferredModelWindowRetry =
  { action: 'done' } | { action: 'retry'; confirmedContextWindow: number } | { action: 'cancel' };

export function nextDeferredModelWindowRetry(
  confirmationRequired: boolean,
  confirmedWindow: number | undefined,
): DeferredModelWindowRetry {
  if (!confirmationRequired) return { action: 'done' };
  if (
    typeof confirmedWindow === 'number' &&
    Number.isFinite(confirmedWindow) &&
    confirmedWindow > 0
  ) {
    return { action: 'retry', confirmedContextWindow: confirmedWindow };
  }
  return { action: 'cancel' };
}

export type UserRuntimeModelSwitchOutcome = 'hot-apply' | 'defer' | 'reject';

export interface UserRuntimeModelSwitchPlan {
  outcome: UserRuntimeModelSwitchOutcome;
  skipRebuild: boolean;
  reason?: 'remote-shrink-rebuild';
  selection: { effort: string | null; fastMode: boolean | 'ultrafast' };
  pendingProfile: {
    agentKind: string;
    model: string;
    providerId: string | null;
    effort: string | null;
    fastMode: boolean | 'ultrafast';
  };
}

export function planUserRuntimeModelSwitch(input: {
  agentKind: string;
  model: string;
  providerId: string | null;
  currentFastMode: boolean | 'ultrafast';
  gate: RuntimeModelSwitchGateInput;
  selection?: { effort: string | null; fastMode: boolean | 'ultrafast' };
  click?: {
    efforts: readonly string[];
    effort: string;
    fastSupported: boolean;
    requestedFast: boolean | 'ultrafast';
  };
}): UserRuntimeModelSwitchPlan {
  const selection =
    input.selection ??
    composeAtomicModelSelection({
      efforts: input.click?.efforts ?? [],
      effort: input.click?.effort ?? 'low',
      fastSupported: input.click?.fastSupported === true,
      requestedFast: input.click?.requestedFast === true,
    });
  const gate = assessRuntimeModelSwitchGate(input.gate);
  const pendingProfile = buildDeferredRuntimeSelectionProfile({
    agentKind: input.agentKind,
    model: input.model,
    providerId: input.providerId,
    atomicSelection: selection,
    currentFastMode: input.currentFastMode,
  });
  if (gate.reject === 'remote-shrink-rebuild') {
    return {
      outcome: 'reject',
      skipRebuild: gate.skipRebuild,
      reason: 'remote-shrink-rebuild',
      selection,
      pendingProfile,
    };
  }
  if (gate.defer) {
    return { outcome: 'defer', skipRebuild: gate.skipRebuild, selection, pendingProfile };
  }
  return { outcome: 'hot-apply', skipRebuild: gate.skipRebuild, selection, pendingProfile };
}

export async function applyWithVerifiedModelWindow<
  T extends {
    contextWindowConfirmationRequired?: number;
    contextTokensForConfirmation?: number;
  },
>(apply: (confirmedContextWindow?: number) => Promise<T>): Promise<T> {
  const requiresConfirmation = (result: T) =>
    result.contextWindowConfirmationRequired !== undefined ||
    result.contextTokensForConfirmation !== undefined;
  let result = await apply();
  const next = nextDeferredModelWindowRetry(
    requiresConfirmation(result),
    result.contextWindowConfirmationRequired,
  );
  if (next.action === 'cancel') throw new Error('Model window could not be verified for recovery');
  if (next.action === 'retry') {
    result = await apply(next.confirmedContextWindow);
    if (requiresConfirmation(result)) throw new Error('Model window changed during recovery');
  }
  return result;
}
