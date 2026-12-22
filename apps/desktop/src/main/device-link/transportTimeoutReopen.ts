import { shortDeviceRef } from '@cindy/device-link';

type Timer = ReturnType<typeof setTimeout>;

export interface TransportTimeoutReopenDeps {
  onReset?(deviceId: string): void;
  onReopened?(deviceId: string): void;
  reopen(deviceId: string): Promise<unknown>;
  shouldAbort(deviceId: string): boolean;
  maxAttempts?: number;
  baseDelayMs?: number;
  log?: { info(msg: string): void; warn(msg: string): void };
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
}

interface ReopenEntry {
  timer: Timer | null;
}

export interface TransportTimeoutReopenLoop {
  trigger(deviceId: string): void;
  cancel(deviceId: string): void;
  dispose(): void;
  disposeWhere(matches: (deviceId: string) => boolean): void;
  isActive(deviceId: string): boolean;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 1_000;

export interface ReopenAuthorizationInputs {
  clientOnline: boolean;
  isOwner: boolean;
  controlDisabledLocally: boolean;
  hasOutboundControlIntent: boolean;
}

export function shouldAbortTransportTimeoutReopen(
  inputs: ReopenAuthorizationInputs,
): boolean {
  if (!inputs.clientOnline || !inputs.isOwner) return true;
  if (inputs.controlDisabledLocally) return true;
  return !inputs.hasOutboundControlIntent;
}

export function routeLinkCloseForReopen(
  reason: string | undefined,
  loop: Pick<TransportTimeoutReopenLoop, 'trigger' | 'cancel'>,
  deviceId: string,
): void {
  if (reason === 'transport-timeout') {
    loop.trigger(deviceId);
    return;
  }
  loop.cancel(deviceId);
}

export function createTransportTimeoutReopenLoop(
  deps: TransportTimeoutReopenDeps,
): TransportTimeoutReopenLoop {
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = Math.max(0, deps.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
  const entries = new Map<string, ReopenEntry>();

  const isCurrent = (deviceId: string, entry: ReopenEntry): boolean =>
    entries.get(deviceId) === entry;

  const finishEntry = (deviceId: string, entry: ReopenEntry): void => {
    if (!isCurrent(deviceId, entry)) return;
    if (entry.timer) clearTimer(entry.timer);
    entries.delete(deviceId);
  };

  const removeCurrent = (deviceId: string): void => {
    const entry = entries.get(deviceId);
    if (!entry) return;
    if (entry.timer) clearTimer(entry.timer);
    entries.delete(deviceId);
  };

  const attempt = (deviceId: string, entry: ReopenEntry, n: number): void => {
    if (!isCurrent(deviceId, entry)) return;
    entry.timer = null;
    if (deps.shouldAbort(deviceId)) {
      finishEntry(deviceId, entry);
      return;
    }
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(deps.reopen(deviceId));
    } catch (err) {
      result = Promise.reject(err);
    }
    result.then(
      () => {
        if (!isCurrent(deviceId, entry)) return;
        finishEntry(deviceId, entry);
        if (!deps.shouldAbort(deviceId)) deps.onReopened?.(deviceId);
      },
      (err) => {
        if (!isCurrent(deviceId, entry)) return;
        if (n >= maxAttempts) {
          deps.log?.warn(
            `transport-timeout reopen gave up for ${shortDeviceRef(deviceId)} after ${n} attempts: ${String(err)}`,
          );
          finishEntry(deviceId, entry);
          return;
        }
        const delay = baseDelayMs * 2 ** (n - 1);
        entry.timer = setTimer(() => attempt(deviceId, entry, n + 1), delay);
      },
    );
  };

  return {
    trigger(deviceId: string): void {
      deps.onReset?.(deviceId);
      if (entries.has(deviceId)) return;
      const entry: ReopenEntry = { timer: null };
      entries.set(deviceId, entry);
      attempt(deviceId, entry, 1);
    },
    cancel(deviceId: string): void {
      removeCurrent(deviceId);
    },
    dispose(): void {
      for (const deviceId of [...entries.keys()]) removeCurrent(deviceId);
    },
    disposeWhere(matches: (deviceId: string) => boolean): void {
      for (const deviceId of [...entries.keys()]) if (matches(deviceId)) removeCurrent(deviceId);
    },
    isActive(deviceId: string): boolean {
      return entries.has(deviceId);
    },
  };
}
