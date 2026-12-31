import type { HostStopOwner } from '../agent/hostStopCore.js';
import { HostRefreshCommitError, HostRefreshDeferredError } from './refresh.mjs';

export const MAC_SIGTERM_REFRESH_GRACE_MS = 800;
export const WINDOWS_SHUTDOWN_REFRESH_GRACE_MS = 1_000;
export const CONTROL_STOP_REFRESH_GRACE_MS = 8_000;
export const ACCOUNT_BOUNDARY_REFRESH_GRACE_MS = 10_000;
export const SIGN_IN_WAIT_REQUEST_GRACE_HEADROOM_MS = 6_000;

export function isBoundarySafeAuthRefreshError(error: unknown): boolean {
  if (error instanceof HostRefreshCommitError) return false;
  if (error instanceof HostRefreshDeferredError) return true;
  if (error instanceof Error) {
    if (error.name === 'AbortError') return true;
    const code = (error as { code?: unknown }).code;
    if (code === 'PRECONDITION_FAILED' || code === 'USER_CANCELLED') return true;
    if (error.message.includes('[PRECONDITION_FAILED]')) return true;
  }
  return false;
}

export async function settleAuthRefreshFlightForBoundary(
  flight: Promise<unknown> | null | undefined,
  onIgnoredError?: (error: unknown) => void,
): Promise<void> {
  if (!flight) return;
  try {
    await flight;
  } catch (error) {
    if (isBoundarySafeAuthRefreshError(error)) {
      onIgnoredError?.(error);
      return;
    }
    throw error;
  }
}

export function authRefreshGraceMsForStop(
  owner: Pick<HostStopOwner, 'source'>,
  platform: NodeJS.Platform = process.platform,
): number {
  if (owner.source === 'sigterm' && platform === 'darwin') return MAC_SIGTERM_REFRESH_GRACE_MS;
  if (owner.source === 'windows-shutdown') return WINDOWS_SHUTDOWN_REFRESH_GRACE_MS;
  return CONTROL_STOP_REFRESH_GRACE_MS;
}

export function shutdownRequestGraceMsForStop(
  owner: Pick<HostStopOwner, 'source'>,
  options: {
    readonly waitingForSignIn: boolean;
    readonly windowsShutdownGraceMs: number;
    readonly platform?: NodeJS.Platform;
  },
): number | undefined {
  const platform = options.platform ?? process.platform;
  if (owner.source === 'windows-shutdown') return options.windowsShutdownGraceMs;
  if (owner.source === 'sigterm' && platform === 'darwin') return undefined;
  if (!options.waitingForSignIn) return undefined;
  return authRefreshGraceMsForStop(owner, platform) + SIGN_IN_WAIT_REQUEST_GRACE_HEADROOM_MS;
}

export interface AuthRefreshAbortSignals {
  readonly signal: AbortSignal;
  readonly inFlightSignal: AbortSignal;
}

export interface AuthRefreshAbortControl {
  capture(): AuthRefreshAbortSignals;
  track<T>(fn: (signals: AuthRefreshAbortSignals) => Promise<T>): Promise<T>;
  hasActive(): boolean;
  abort(graceMs?: number): void;
  reopen(): void;
  dispose(): void;
}

export function createAuthRefreshAbortControl(options?: {
  isClosed?: () => boolean;
}): AuthRefreshAbortControl {
  let immediate = new AbortController();
  let inFlight = new AbortController();
  let closed = false;
  let activeCount = 0;
  let activeGrace: { target: AbortController; timer: NodeJS.Timeout; deadline: number } | null = null;
  const pendingTimers = new Set<NodeJS.Timeout>();

  const clearTimer = (timer: NodeJS.Timeout) => {
    clearTimeout(timer);
    pendingTimers.delete(timer);
  };

  const capture = (): AuthRefreshAbortSignals => {
    if (options?.isClosed) {
      closed = options.isClosed();
    }
    if (!closed && (immediate.signal.aborted || inFlight.signal.aborted)) {
      immediate = new AbortController();
      inFlight = new AbortController();
      activeGrace = null;
    }
    return {
      signal: immediate.signal,
      inFlightSignal: inFlight.signal,
    };
  };

  return {
    capture,
    async track<T>(fn: (signals: AuthRefreshAbortSignals) => Promise<T>): Promise<T> {
      const signals = capture();
      activeCount += 1;
      try {
        return await fn(signals);
      } finally {
        activeCount = Math.max(0, activeCount - 1);
        if (activeCount === 0 && closed) {
          if (activeGrace) {
            clearTimer(activeGrace.timer);
            activeGrace = null;
          }
          if (!inFlight.signal.aborted) inFlight.abort();
        }
      }
    },
    hasActive: () => activeCount > 0,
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
      timer.unref?.();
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
