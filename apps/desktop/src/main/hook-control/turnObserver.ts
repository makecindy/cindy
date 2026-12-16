import type { AgentEvent, SendOrigin, TurnContinuationState } from '@cindy/maker-core';
import { isTerminalAgentErrorEvent } from '@cindy/maker-core';

import {
  createTurnPresenter,
  type ProgressBodyMode,
  type TurnPresenter,
  type TurnProgressMeta,
} from '../im/shared/turnPresenter.js';
import {
  EXTERNAL_IM_RENDER_CAPABILITIES,
  type ClientRenderCapabilities,
} from '../im/shared/outboundRichAnswer.js';
import { buildActivityRecord, type TurnActivityRecord } from '../im/shared/turnActivity.js';
import { countsAsInTurnOverloadRetry, terminalErrorText } from '../im/shared/turnRetryNotice.js';
import { isImSubagentEvent } from '../im/shared/agentEventScope.js';

export interface ObservableSession {
  readonly id: string;
  onEvent(listener: (ev: AgentEvent) => void): () => void;
  beginTurnContinuationWait?(continuationId?: number): TurnContinuationState | null;
  onTurnContinuationChange?(
    listener: (continuationId: number, state: TurnContinuationState) => void,
  ): () => void;
  onStatusChange(
    listener: (status: 'active' | 'aborting' | 'closed' | 'error') => void,
  ): () => void;
}

export interface HookTurnObserverDeps {
  presenter?: TurnPresenter;
  onProgress?: (text: string, meta?: TurnProgressMeta) => void;
  progressBodyMode?: ProgressBodyMode;
  renderCapabilities?: ClientRenderCapabilities;
  flushProgressOnDone?: boolean;
  onToolResult?: (fullText: string) => void;
  onTurnTerminal?: (origin: SendOrigin | undefined, completion?: AgentEvent) => void;
  shouldDeferErrorTerminalNotify?: (errorData: unknown, errorReason: string | null) => boolean;
  onSilentStopSettled: (
    sessionId: string,
    cb: (sessionId: string, reason: string) => void,
  ) => () => void;
  log: { warn(msg: string): void };
}

export interface HookTurnObserver {
  readonly finished: Promise<void>;
  readonly errorReason: string | null;
  readonly errorData: unknown;
  readonly hasOutput: boolean;
  readonly hadOverloadRetryNotice: boolean;
  readonly presenter: TurnPresenter;
  stop(): void;
  markInteractionBoundary(): void;
  text(): string;
  finalText(): string;
  processRecord(): TurnActivityRecord | null;
  setNotice(notice: string | null): void;
}

export function observeHookTurn(
  session: ObservableSession,
  deps: HookTurnObserverDeps,
): HookTurnObserver {
  const {
    presenter: sharedPresenter,
    onProgress,
    progressBodyMode,
    renderCapabilities = EXTERNAL_IM_RENDER_CAPABILITIES,
    flushProgressOnDone,
    onToolResult,
    onTurnTerminal,
    shouldDeferErrorTerminalNotify,
    onSilentStopSettled,
    log,
  } = deps;
  const ownsPresenter = sharedPresenter === undefined;
  const presenter = sharedPresenter ?? createTurnPresenter({
    mode: 'finalized-segments',
    onProgress,
    progressBodyMode,
    renderCapabilities,
  });

  let errorReason: string | null = null;
  let errorData: unknown = null;
  let hasOutput = false;
  let hadOverloadRetryNotice = false;
  let turnOrigin: SendOrigin | undefined;
  let stopListening: (() => void) | undefined;
  const finished = new Promise<void>((resolve, reject) => {
    let turnTerminalNotified = false;
    let pendingSettleUnsub: (() => void) | undefined;
    let pendingContinuationUnsub: (() => void) | undefined;
    const notifyTurnTerminal = (completion?: AgentEvent): void => {
      if (turnTerminalNotified) return;
      turnTerminalNotified = true;
      try {
        onTurnTerminal?.(turnOrigin, completion);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`[hook-runner] onTurnTerminal failed: ${message}`);
      }
    };
    const teardown = (): void => {
      pendingSettleUnsub?.();
      pendingSettleUnsub = undefined;
      pendingContinuationUnsub?.();
      pendingContinuationUnsub = undefined;
      if (ownsPresenter) presenter.stopProgress();
      off();
      offStatus();
      stopListening = undefined;
    };
    const finish = (completion?: AgentEvent): void => {
      notifyTurnTerminal(completion);
      teardown();
      resolve();
    };
    const failTurn = (err: Error, deferTerminalNotify = false): void => {
      if (!deferTerminalNotify) notifyTurnTerminal();
      teardown();
      reject(err);
    };
    const offStatus = session.onStatusChange((status) => {
      if (status !== 'closed' && status !== 'error') return;
      failTurn(new Error(`hook turn session ended without a terminal event (${status})`));
    });
    const off = session.onEvent((ev: AgentEvent) => {
      if (isImSubagentEvent(ev) || ev.turnScope === 'background') return;
      if (ev.turnOrigin) turnOrigin = ev.turnOrigin;
      if (ev.type === 'text') {
        if (presenter.applyText(ev)) {
          const textData = ev.data as { text?: unknown } | null;
          if (typeof textData?.text === 'string' && textData.text.trim().length > 0) hasOutput = true;
          presenter.scheduleProgress();
        }
        return;
      }
      if (ev.type === 'status') {
        presenter.applyStatus(ev);
        return;
      }
      if (ev.type === 'thinking') {
        const thinkingData = ev.data as { text?: unknown; stage?: unknown } | null;
        if (
          thinkingData &&
          (thinkingData.stage === 'redacted' ||
            (typeof thinkingData.text === 'string' && thinkingData.text.trim().length > 0))
        ) {
          hasOutput = true;
        }
        if (presenter.applyThinking(ev)) {
          hasOutput = true;
          presenter.ensureProgressTicker();
          presenter.scheduleProgress();
        }
        return;
      }
      if (ev.type === 'tool_use') {
        if (presenter.applyToolUse(ev)) {
          hasOutput = true;
          presenter.ensureProgressTicker();
          presenter.scheduleProgress();
        }
        return;
      }
      if (ev.type === 'error' && !isTerminalAgentErrorEvent(ev)) {
        if (countsAsInTurnOverloadRetry(ev.data)) hadOverloadRetryNotice = true;
        if (presenter.applyRetryNotice(ev)) {
          presenter.ensureProgressTicker();
          presenter.scheduleProgress();
        }
        return;
      }
      if (ev.type === 'tool_result_full') {
        hasOutput = true;
        if (presenter.applyToolResultFull(ev)) {
          presenter.ensureProgressTicker();
          presenter.scheduleProgress();
        }
        const data = ev.data as { fullText?: unknown } | null;
        if (data && typeof data.fullText === 'string') onToolResult?.(data.fullText);
        return;
      }
      if (ev.type === 'done') {
        if ((ev.data as { silentStop?: boolean } | null | undefined)?.silentStop === true) {
          pendingSettleUnsub?.();
          pendingSettleUnsub = onSilentStopSettled(session.id, (_sid, reason) => {
            pendingSettleUnsub?.();
            pendingSettleUnsub = undefined;
            if (reason === 'exhausted' || reason === 'send-failed') {
              failTurn(new Error(reason === 'send-failed'
                ? 'silent-stop continuation dispatch failed' : 'silent-stop auto-resume exhausted'));
            } else {
              finish();
            }
          });
          return;
        }
        presenter.applyDone(ev);
        presenter.seal();
        if (flushProgressOnDone) presenter.flushProgress();
        const continuationId = ev.turnContinuationId;
        const continuationState = continuationId === undefined
          ? null
          : session.beginTurnContinuationWait?.(continuationId) ?? null;
        if (continuationState === 'cancelled') {
          finish();
          return;
        }
        if (continuationState === 'awaiting' || continuationState === 'active') {
          pendingContinuationUnsub?.();
          pendingContinuationUnsub = session.onTurnContinuationChange?.(
            (changedContinuationId, state) => {
              if (
                state !== 'cancelled' ||
                (continuationId !== undefined && changedContinuationId !== continuationId)
              ) {
                return;
              }
              pendingContinuationUnsub?.();
              pendingContinuationUnsub = undefined;
              finish();
            },
          );
          return;
        }
        finish(ev);
      } else if (isTerminalAgentErrorEvent(ev)) {
        const data = ev.data as {
          message?: string;
          errorStatus?: number;
          codexErrorInfo?: string;
          reason?: unknown;
        } | null;
        errorReason = typeof data?.reason === 'string' ? data.reason : null;
        errorData = data;
        if (errorReason === 'output-limit') presenter.seal();
        const raw = data?.message ?? 'agent terminal error';
        const friendly = terminalErrorText(data, { surface: 'official' });
        if (friendly !== raw) {
          log.warn(`hook turn failed (mapped channel error): ${raw}`);
        }
        failTurn(
          new Error(friendly),
          shouldDeferErrorTerminalNotify?.(errorData, errorReason) === true,
        );
      }
    });
    stopListening = teardown;
  });
  void finished.catch(() => undefined);

  return {
    finished,
    get errorReason() { return errorReason; },
    get errorData() { return errorData; },
    get hasOutput() { return hasOutput; },
    get hadOverloadRetryNotice() { return hadOverloadRetryNotice; },
    presenter,
    stop(): void {
      stopListening?.();
      stopListening = undefined;
    },
    markInteractionBoundary(): void {
      presenter.markInteractionBoundary();
    },
    setNotice(notice: string | null): void {
      if (!presenter.setInteractionNotice(notice)) return;
      presenter.ensureProgressTicker();
      presenter.scheduleProgress();
    },
    text(): string {
      return presenter.wholeText();
    },
    finalText(): string {
      return presenter.finalText();
    },
    processRecord(): TurnActivityRecord | null {
      return buildActivityRecord(presenter.activity, Date.now());
    },
  };
}
