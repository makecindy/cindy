import type { AutoResumeInfo } from '../../shared/agentInputQueue.js';
import {
  isRemoteStartupRestartRecoverableError,
  type StartupBootstrapReplayScope,
} from '../../shared/sharedTaskRecovery.js';
import { REMOTE_STARTUP_RESTART_RECOVERY_REASON } from './botCandidateRecovery.js';
import { interruptedTurnResumeDelayMs } from './interruptedTurnAutoResume.js';

/**
 * Universal fallback recovery for pre-dispatch `LAZY_CREATE_FAILED` on remote
 * sessions (built-in providers, plugin engines `acp`, shared providers, and own
 * remote computers) when a supplier computer restarts without prior notice (or
 * while a restart notice is active).
 *
 * - Operates strictly on `queue-head` items before any remote turn was accepted,
 *   so re-draining never duplicates user messages or tool side effects.
 * - Shows a subtle `autoResumePending` warning strip (`providerRestarting` when
 *   a shutdown notice was received) instead of popping up the blocking machine-
 *   switch dialog during a transient restart.
 * - Wakes immediately via `onPeerRecovered` when the peer comes back online.
 * - Fails fast on denials, share pause/removal, quota/model/history errors,
 *   Stop, user input, or session teardown.
 */

export const REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS = 5;
export const REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS = 6;
const REMOTE_STARTUP_WINDOW_MS = 3 * 60_000;

export interface RemoteStartupRestartRecoveryDeps {
  /** Synchronously resolve the session's remote `agentDeviceId` (null/undefined for local or SSH sessions). */
  getRemoteAgentDeviceId(sessionId: string): string | null | undefined;
  /** True when `agentDeviceId` recently sent `link-close('shutdown')`. */
  isPeerRestarting(agentDeviceId: string): boolean;
  /** Subscribe to instant wakeup when `agentDeviceId` recovers online. */
  onPeerRecovered(agentDeviceId: string, wake: () => void): () => void;
  /** Re-verify session eligibility (active, still remote, not paused/archived/deleted) before retrying. */
  isEligible(sessionId: string): Promise<boolean>;
  /** Retry the failed queue-head item through `AgentInputCoordinator.autoRetryLastError`. */
  retry(sessionId: string, attemptToken: number): Promise<unknown>;
  /** Abandon the pending startup takeover and restore the error if eligibility fails or retry cannot proceed. */
  abandon(sessionId: string, message: string, attemptToken: number): void;
  now?(): number;
  delayMs?(attempt: number): number;
  setTimer?(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer?(timer: ReturnType<typeof setTimeout>): void;
  log?: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
}

interface SessionRetryState {
  used: number;
  deadlineAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  offRecovered: (() => void) | null;
  /** Pending token awaiting timer/recovery wakeup (`null` once fired or cancelled). */
  pendingToken: number | null;
  /** Latest monotonically unique token issued for this state instance. */
  latestToken: number;
}

export interface RemoteStartupRestartRecovery {
  /**
   * Attempt to claim a `LAZY_CREATE_FAILED` startup error for silent wait +
   * automatic retry. Returns the `AutoResumeInfo` takeover to place in
   * `autoResumePending`, or `null` when the error should surface immediately.
   */
  schedule(
    sessionId: string,
    message: string,
    options?: { replayScope?: StartupBootstrapReplayScope },
  ): AutoResumeInfo | null;
  /** Cancel any in-flight wait and clear attempt counters (on Stop, user input, success, close). */
  reset(sessionId: string): void;
  /** Cancel all pending waits on shutdown/account boundary. */
  dispose(): void;
}

export function createRemoteStartupRestartRecovery(
  deps: RemoteStartupRestartRecoveryDeps,
): RemoteStartupRestartRecovery {
  const now = deps.now ?? (() => Date.now());
  const delayMs = deps.delayMs ?? ((attempt: number) => interruptedTurnResumeDelayMs(attempt));
  const setTimer = deps.setTimer ?? ((fn, ms) => {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  });
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t));

  const states = new Map<string, SessionRetryState>();
  let nextToken = 1;

  const clearPendingWait = (state: SessionRetryState): void => {
    if (state.timer !== null) {
      clearTimer(state.timer);
      state.timer = null;
    }
    if (state.offRecovered) {
      state.offRecovered();
      state.offRecovered = null;
    }
    state.pendingToken = null;
  };

  return {
    schedule(sessionId, message, options) {
      if (!isRemoteStartupRestartRecoverableError(message, options?.replayScope)) return null;
      const agentDeviceId = deps.getRemoteAgentDeviceId(sessionId);
      if (!agentDeviceId) return null;

      const current = now();
      let state = states.get(sessionId);
      if (!state) {
        state = {
          used: 0,
          deadlineAt: current + REMOTE_STARTUP_WINDOW_MS,
          timer: null,
          offRecovered: null,
          pendingToken: null,
          latestToken: 0,
        };
        states.set(sessionId, state);
      } else {
        clearPendingWait(state);
        // Keep a fixed budget/deadline for the same undispatched queue head:
        // slow startup probes (e.g. shared-task recovery) exceeding the window
        // must give up instead of resetting `used` back to 0 forever.
        if (current >= state.deadlineAt) {
          states.delete(sessionId);
          return null;
        }
      }

      const restarting = deps.isPeerRestarting(agentDeviceId);
      const maxAttempts = restarting
        ? REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS
        : REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS;
      if (state.used >= maxAttempts) {
        states.delete(sessionId);
        return null;
      }

      const attempt = state.used + 1;
      state.used = attempt;
      const token = nextToken++;
      state.pendingToken = token;
      state.latestToken = token;
      const ownedState = state;
      const isCurrentAttempt = (): boolean => {
        const live = states.get(sessionId);
        return live === ownedState && live.latestToken === token;
      };

      const fire = () => {
        const live = states.get(sessionId);
        if (live !== ownedState || live.pendingToken !== token) return;
        clearPendingWait(live);
        if (now() >= ownedState.deadlineAt) {
          states.delete(sessionId);
          deps.abandon(sessionId, message, token);
          return;
        }
        void Promise.resolve()
          .then(() => deps.isEligible(sessionId))
          .then(async (eligible) => {
            if (!isCurrentAttempt()) return;
            if (!eligible || now() >= ownedState.deadlineAt) {
              states.delete(sessionId);
              deps.abandon(sessionId, message, token);
              return;
            }
            const outcome = await deps.retry(sessionId, token);
            if (!isCurrentAttempt()) return;
            if (outcome === 'no-progress') {
              // e.g., user reordered the failed item away from queue head while waiting:
              // clear the pending auto-resume strip so the queue never stalls indefinitely.
              states.delete(sessionId);
              deps.abandon(sessionId, message, token);
            } else if (outcome === 'superseded') {
              states.delete(sessionId);
            }
          })
          .catch((error: unknown) => {
            if (!isCurrentAttempt()) return;
            deps.log?.warn('remote startup restart recovery retry failed', {
              sessionId,
              attempt,
              error: error instanceof Error ? error.message : String(error),
            });
            states.delete(sessionId);
            deps.abandon(sessionId, message, token);
          });
      };

      const remainingMs = Math.max(0, state.deadlineAt - current);
      state.timer = setTimer(fire, Math.min(delayMs(attempt), remainingMs));
      state.offRecovered = deps.onPeerRecovered(agentDeviceId, fire);

      deps.log?.info?.('remote startup transient failure; scheduling silent retry', {
        sessionId,
        attempt,
        maxAttempts,
        restarting,
      });

      return {
        reason: REMOTE_STARTUP_RESTART_RECOVERY_REASON,
        attempt,
        maxAttempts,
        sessionTotal: token,
        error: message,
        ...(restarting ? { providerRestarting: true as const } : {}),
      };
    },

    reset(sessionId) {
      const state = states.get(sessionId);
      if (!state) return;
      clearPendingWait(state);
      states.delete(sessionId);
    },

    dispose() {
      for (const state of states.values()) clearPendingWait(state);
      states.clear();
    },
  };
}
