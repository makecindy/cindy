import type { HostStopOwner } from '../agent/hostStopCore.js';

export const MAC_SIGTERM_REFRESH_GRACE_MS = 800;
export const WINDOWS_SHUTDOWN_REFRESH_GRACE_MS = 1_000;
export const CONTROL_STOP_REFRESH_GRACE_MS = 3_000;

export function authRefreshGraceMsForStop(
  owner: Pick<HostStopOwner, 'source'>,
  platform: NodeJS.Platform = process.platform,
): number {
  if (owner.source === 'sigterm' && platform === 'darwin') return MAC_SIGTERM_REFRESH_GRACE_MS;
  if (owner.source === 'windows-shutdown') return WINDOWS_SHUTDOWN_REFRESH_GRACE_MS;
  return CONTROL_STOP_REFRESH_GRACE_MS;
}

export interface AuthRefreshAbortSignals {
  readonly signal: AbortSignal;
  readonly inFlightSignal: AbortSignal;
}

export interface AuthRefreshAbortControl {
  capture(): AuthRefreshAbortSignals;
  abort(graceMs?: number): void;
  reopen(): void;
  dispose(): void;
}

export function createAuthRefreshAbortControl(): AuthRefreshAbortControl {
  let immediate = new AbortController();
  let inFlight = new AbortController();
  let closed = false;
  let activeGrace: { target: AbortController; timer: NodeJS.Timeout; deadline: number } | null = null;
  const pendingTimers = new Set<NodeJS.Timeout>();

  const clearTimer = (timer: NodeJS.Timeout) => {
    clearTimeout(timer);
    pendingTimers.delete(timer);
  };

  return {
    capture(): AuthRefreshAbortSignals {
      if (!closed && (immediate.signal.aborted || inFlight.signal.aborted)) {
        immediate = new AbortController();
        inFlight = new AbortController();
      }
      return {
        signal: immediate.signal,
        inFlightSignal: inFlight.signal,
      };
    },
    abort(graceMs = 0): void {
      closed = true;
      const targetImmediate = immediate;
      const targetInFlight = inFlight;
      if (!targetImmediate.signal.aborted) targetImmediate.abort();
      if (targetInFlight.signal.aborted) return;
      if (!Number.isFinite(graceMs) || graceMs <= 0) {
        if (activeGrace?.target === targetInFlight) {
          clearTimer(activeGrace.timer);
          activeGrace = null;
        }
        targetInFlight.abort();
        return;
      }
      const deadline = Date.now() + graceMs;
      if (activeGrace?.target === targetInFlight) {
        if (deadline >= activeGrace.deadline) return;
        clearTimer(activeGrace.timer);
        activeGrace = null;
      }
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (activeGrace?.timer === timer) activeGrace = null;
        if (!targetInFlight.signal.aborted) targetInFlight.abort();
      }, graceMs);
      pendingTimers.add(timer);
      activeGrace = { target: targetInFlight, timer, deadline };
    },
    reopen(): void {
      closed = false;
      if (immediate.signal.aborted || inFlight.signal.aborted) {
        immediate = new AbortController();
        inFlight = new AbortController();
        activeGrace = null;
      }
    },
    dispose(): void {
      closed = true;
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      activeGrace = null;
      if (!immediate.signal.aborted) immediate.abort();
      if (!inFlight.signal.aborted) inFlight.abort();
    },
  };
}
