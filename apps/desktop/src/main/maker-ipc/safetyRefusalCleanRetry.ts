/**
 * Clean session rebuild helpers for upstream provider safety-refusal retries and model fallback.
 *
 * When a model's safety classifier interrupts a turn (e.g. Anthropic Opus 5.5 `[reasoning_extraction]`
 * after leaked markup, Codex `cyberPolicy`, Gemini `SAFETY`, or Pi/ACP `refusal`), retrying directly
 * on the polluted native thread frequently re-triggers the same refusal. This module trims the
 * refused attempt from the handoff history while preserving any completed tool side effects, clears
 * the native `sdkSessionId`, and lets the retry or fallback model start from a clean thread.
 *
 * Shared by Desktop (`register.ts`) and Node Host (`apps/host`); must not import Electron.
 */

import { buildHandoff, type HandoffCoverage, type HandoffSourceMessage } from './agentHandoff.js';

export type CleanSafetyRefusalRetryMode = 'replay-original' | 'continue';

export interface CleanSafetyRefusalHistoryPlan<T extends HandoffSourceMessage> {
  mode: CleanSafetyRefusalRetryMode;
  cleanHistory: T[];
}

function isCompletedSideEffectRole(role: string): boolean {
  return role === 'tool_result' || role === 'ask_user' || role === 'plan_review';
}

/** Model output a refused attempt can leave behind: text, reasoning, unexecuted tool calls and the error row. */
function isRefusedFragmentRole(role: string): boolean {
  return role === 'assistant' || role === 'thinking' || role === 'tool_use' || role === 'error';
}

export interface PlanCleanSafetyRefusalHistoryOptions {
  /**
   * When `sourceUserClientId` is absent or not found in `history` (for example,
   * a manual switch-offer apply or Goal-host fallback without a `retryClientId`),
   * keep through the latest user message (or its last completed side effect) and
   * strip trailing refused assistant/thinking/unexecuted tool_use/error fragments.
   */
  preserveLatestUserOnFallback?: boolean;
}

/**
 * Computes the cleanest safe handoff history for retrying or switching models after a safety refusal.
 *
 * - If the failed turn produced no completed `tool_result` / `ask_user` / `plan_review` side effects
 *   (including turns that only emitted corrupted assistant text or an incomplete `tool_use` before
 *   the refusal), exclude the failed turn and everything after it so the retry cleanly replays the
 *   original user message with only prior turns as context.
 * - If the failed turn already completed one or more side effects, retain history through the last
 *   completed side effect, strip trailing refused fragments and error rows, and continue safely
 *   without replaying completed side effects.
 * - If the source user anchor is absent or outside the loaded history window, never request
 *   `replay-original` over non-empty history (which could replay completed side effects); stay in
 *   `continue` mode and return `replay-original` only when history is empty.
 */
export function planCleanSafetyRefusalHistory<T extends HandoffSourceMessage>(
  history: readonly T[],
  sourceUserClientId?: string | null,
  options?: PlanCleanSafetyRefusalHistoryOptions,
): CleanSafetyRefusalHistoryPlan<T> {
  let userIndex = -1;
  if (sourceUserClientId) {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i].role === 'user' && history[i].clientId === sourceUserClientId) {
        userIndex = i;
        break;
      }
    }
  }
  if (userIndex < 0) {
    if (history.length === 0) {
      return {
        mode: 'replay-original',
        cleanHistory: [],
      };
    }
    if (options?.preserveLatestUserOnFallback !== false) {
      let latestUserIndex = -1;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (history[i].role === 'user') {
          latestUserIndex = i;
          break;
        }
      }
      if (latestUserIndex >= 0) {
        let lastSideEffectIndex = -1;
        for (let i = latestUserIndex + 1; i < history.length; i += 1) {
          if (isCompletedSideEffectRole(history[i].role)) {
            lastSideEffectIndex = i;
          }
        }
        const keepThrough = Math.max(latestUserIndex, lastSideEffectIndex);
        return {
          mode: 'continue',
          cleanHistory: history.slice(0, keepThrough + 1).filter((entry) => entry.role !== 'error'),
        };
      }
      let lastSideEffectIndex = -1;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (isCompletedSideEffectRole(history[i].role)) {
          lastSideEffectIndex = i;
          break;
        }
      }
      if (lastSideEffectIndex >= 0) {
        return {
          mode: 'continue',
          cleanHistory: history.slice(0, lastSideEffectIndex + 1).filter((entry) => entry.role !== 'error'),
        };
      }
    }
    // No user message or completed side effect anchors the window, so the refused attempt is
    // the trailing run of model output. Drop it rather than hand the same refusal to the retry.
    let keepEnd = history.length;
    while (keepEnd > 0 && isRefusedFragmentRole(history[keepEnd - 1].role)) keepEnd -= 1;
    return {
      mode: 'continue',
      cleanHistory: history.slice(0, keepEnd).filter((entry) => entry.role !== 'error'),
    };
  }
  let lastSideEffectIndex = -1;
  for (let i = userIndex + 1; i < history.length; i += 1) {
    if (isCompletedSideEffectRole(history[i].role)) {
      lastSideEffectIndex = i;
    }
  }
  if (lastSideEffectIndex >= 0) {
    return {
      mode: 'continue',
      cleanHistory: history.slice(0, lastSideEffectIndex + 1).filter((entry) => entry.role !== 'error'),
    };
  }
  return {
    mode: 'replay-original',
    cleanHistory: history.slice(0, userIndex).filter((entry) => entry.role !== 'error'),
  };
}

export type SafetyRefusalCleanRebuildAgentKind = 'cc' | 'codex' | 'pi' | 'acp';

export interface CleanSafetyRefusalSessionRow {
  status: string;
  agentKind: SafetyRefusalCleanRebuildAgentKind;
  model: string | null;
  providerId: string | null;
  clearedAt: number | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

export interface CleanSafetyRefusalRetryPorts<RuntimeSession extends object> {
  withSendToSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  getLiveSession(sessionId: string): RuntimeSession | null | undefined;
  closeSession(sessionId: string): Promise<void>;
  pendingSessionRuntimeFallbackRebuilds: {
    set(session: RuntimeSession, attemptToken: number): unknown;
    delete?(session: RuntimeSession): unknown;
  };
  drainPersistQueue?: () => Promise<void>;
  readSessionRow(sessionId: string): Promise<CleanSafetyRefusalSessionRow | null>;
  listMessagesForAgentHandoff(sessionId: string, limit: number): Promise<HandoffSourceMessage[]>;
  resolveHandoffWindow(sessionId: string, row: CleanSafetyRefusalSessionRow): Promise<number | null>;
  readHandoffGeneration(sessionId: string): number;
  setPendingHandoff(sessionId: string, handoff: string, generation: number): void;
  clearPendingHandoff(sessionId: string): void;
  commitContextRebuild(
    sessionId: string,
    handoff: string,
    meta: {
      reason: 'native-session-recovery';
      handoffCoverage?: HandoffCoverage;
      sourceUserClientId: string | null;
      sourceAgentKind: SafetyRefusalCleanRebuildAgentKind;
      sourceModel: string | null;
      sourceProviderId: string | null;
      expectedClearedAt: number | null;
    },
  ): Promise<unknown>;
  broadcastSessionPatched(sessionId: string, patch: { sdkSessionId: null; contextTokens: 0 }): void;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface CleanSafetyRefusalRetryRequest {
  sourceUserClientId: string;
  attemptToken: number;
  isCurrent: () => boolean;
  drainPersistQueue?: () => Promise<void>;
}

export interface CleanSafetyRefusalRetryResult {
  mode: CleanSafetyRefusalRetryMode;
  rebuilt: boolean;
}

function engineLabelOf(agentKind: SafetyRefusalCleanRebuildAgentKind): string {
  if (agentKind === 'codex') return 'Codex';
  if (agentKind === 'pi') return 'Pi';
  if (agentKind === 'acp') return 'the plugin engine';
  return 'Claude Code';
}

/**
 * Tears down the refused native thread across any harness (Claude Code, Codex, Pi, ACP) and writes a
 * clean hidden `context_rebuild` boundary so the subsequent same-model retry starts on a pristine
 * native session with only verified clean history.
 */
export async function prepareCleanSafetyRefusalRetryWithPorts<RuntimeSession extends object>(
  ports: CleanSafetyRefusalRetryPorts<RuntimeSession>,
  sessionId: string,
  request: CleanSafetyRefusalRetryRequest,
): Promise<CleanSafetyRefusalRetryResult | null> {
  return ports.withSendToSessionLock(sessionId, async () => {
    if (!request.isCurrent()) return null;
    const live = ports.getLiveSession(sessionId);
    if (live) {
      ports.pendingSessionRuntimeFallbackRebuilds.set(live, request.attemptToken);
    }
    try {
      if (live) {
        await ports.closeSession(sessionId).catch((error: unknown) => {
          ports.log?.warn('safety-refusal clean retry close failed; continuing rebuild', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      if (!request.isCurrent()) return null;
      await ports.drainPersistQueue?.();
      await request.drainPersistQueue?.();
      if (!request.isCurrent()) return null;
      const row = await ports.readSessionRow(sessionId);
      if (!row || row.status !== 'active' || !request.isCurrent()) return null;
      const generation = ports.readHandoffGeneration(sessionId);
      const history = await ports.listMessagesForAgentHandoff(sessionId, 2000);
      if (!request.isCurrent()) return null;
      const plan = planCleanSafetyRefusalHistory(history, request.sourceUserClientId);
      let handoff = '';
      let handoffCoverage: HandoffCoverage | undefined;
      if (plan.cleanHistory.length > 0) {
        const label = engineLabelOf(row.agentKind);
        const targetContextWindow = await ports.resolveHandoffWindow(sessionId, row);
        if (!request.isCurrent()) return null;
        const built = buildHandoff(plan.cleanHistory, {
          fromLabel: label,
          toLabel: label,
          sessionId,
          targetContextWindow,
          reason: 'native-session-recovery',
        });
        handoff = built.handoff;
        handoffCoverage = built.handoffCoverage;
      }
      await ports.commitContextRebuild(sessionId, handoff, {
        reason: 'native-session-recovery',
        handoffCoverage,
        sourceUserClientId: request.sourceUserClientId || null,
        sourceAgentKind: row.agentKind,
        sourceModel: row.model ?? null,
        sourceProviderId: row.providerId ?? null,
        expectedClearedAt: row.clearedAt,
      });
      if (handoff) {
        ports.setPendingHandoff(sessionId, handoff, generation);
      } else {
        ports.clearPendingHandoff(sessionId);
      }
      ports.broadcastSessionPatched(sessionId, { sdkSessionId: null, contextTokens: 0 });
      ports.log?.info('safety-refusal clean retry prepared fresh native session', {
        sessionId,
        agentKind: row.agentKind,
        model: row.model,
        mode: plan.mode,
        handoffChars: handoff.length,
      });
      return { mode: plan.mode, rebuilt: true };
    } finally {
      if (live) {
        ports.pendingSessionRuntimeFallbackRebuilds.delete?.(live);
      }
    }
  });
}
