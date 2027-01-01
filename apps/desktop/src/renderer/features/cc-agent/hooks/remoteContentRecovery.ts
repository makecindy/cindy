import { extractRemoteHistoryError } from '@cindy/maker-shared/message-window';

export type RemoteContentRecoveryState = 'syncing' | 'ready';

export const REMOTE_CONTENT_HALT_COOLDOWN_MS = 5 * 60_000;

const TERMINAL_REMOTE_CONTENT_ERROR_CODES: ReadonlySet<string> = new Set([
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'AUTHORIZATION_REQUIRED',
  'DEVICE_LINK_ACCESS_REVOKED',
  'ACCESS_REVOKED',
  'DEVICE_LINK_REMOTE_DISABLED',
  'REMOTE_DISABLED',
  'DEVICE_LINK_CONTROL_DISABLED',
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_VERSION_MISMATCH',
  'VERSION_MISMATCH',
  'INVALID_PARAMS',
  'INVALID_ARGUMENT',
  'METHOD_NOT_FOUND',
  'UNSUPPORTED_CAPABILITY',
]);

export function remoteContentErrorCode(error: unknown): string {
  return extractRemoteHistoryError(error).code;
}

export function isTerminalRemoteContentError(error: unknown): boolean {
  const { code, message } = extractRemoteHistoryError(error);
  if (code === 'NOT_FOUND' && message.includes('History range changed')) return false;
  return TERMINAL_REMOTE_CONTENT_ERROR_CODES.has(code);
}

export function createRemoteContentRecovery(deps: {
  canRead?(): boolean;
  subscribe(): Promise<unknown>;
  reconcile(): Promise<boolean>;
  changed(state: RemoteContentRecoveryState): void;
  completed(elapsedMs: number): void;
  phaseCompleted?(phase: 'subscription' | 'snapshot', elapsedMs: number): void;
  isTerminalError?(error: unknown): boolean;
  onHalted?(error: unknown): void;
  onUnhalted?(): void;
  attemptFailed?(error: unknown): void;
  now?: () => number;
  retryMs?: number;
}) {
  const now = deps.now ?? Date.now;
  const isTerminalError = deps.isTerminalError ?? isTerminalRemoteContentError;
  let generation = 0;
  let available = true;
  let disposed = false;
  let ready = false;
  let halted = false;
  let haltedAt: number | null = null;
  let inFlight: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let startedAt = now();
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const readable = () => !disposed && !halted && available && deps.canRead?.() !== false;
  const halt = (error: unknown, expectedGeneration: number): boolean => {
    if (disposed || halted || expectedGeneration !== generation) return false;
    if (!isTerminalError(error)) return false;
    halted = true;
    haltedAt = now();
    ready = false;
    attempt = 0;
    generation++;
    clearTimer();
    deps.onHalted?.(error);
    return true;
  };
  const request = (): void => {
    if (!readable() || halted || ready || inFlight !== null) return;
    clearTimer();
    const current = generation;
    inFlight = current;
    void (async () => {
      try {
        const subscribeAt = now();
        await deps.subscribe();
        if (!readable() || halted || generation !== current) return;
        deps.phaseCompleted?.('subscription', Math.max(0, now() - subscribeAt));
        const snapshotAt = now();
        const applied = await deps.reconcile();
        if (!readable() || halted || generation !== current || !applied) return;
        deps.phaseCompleted?.('snapshot', Math.max(0, now() - snapshotAt));
        ready = true;
        attempt = 0;
        deps.changed('ready');
        deps.completed(Math.max(0, now() - startedAt));
      } catch (error) {
        if (generation === current && !halt(error, current)) {
          deps.attemptFailed?.(error);
        }
      } finally {
        if (inFlight === current) inFlight = null;
        if (!readable() || halted || ready) return;
        if (generation !== current) {
          request();
          return;
        }
        timer = setTimeout(
          () => {
            timer = null;
            request();
          },
          Math.min((deps.retryMs ?? 3_000) * 2 ** Math.min(attempt++, 4), 30_000),
        );
      }
    })();
  };
  return {
    request(availableNow = available) {
      if (disposed) return;
      available = availableNow;
      request();
    },
    isReady: () => ready,
    isHalted: () => halted,
    generation: () => generation,
    halt,
    probeIfCooldownElapsed(nextAvailable: boolean, cooldownMs = REMOTE_CONTENT_HALT_COOLDOWN_MS): boolean {
      if (disposed || !halted || haltedAt === null || !nextAvailable || deps.canRead?.() === false) return false;
      if (now() - haltedAt < cooldownMs) return false;
      generation++;
      available = nextAvailable;
      ready = false;
      halted = false;
      haltedAt = null;
      attempt = 0;
      startedAt = now();
      clearTimer();
      deps.onUnhalted?.();
      request();
      return true;
    },
    invalidate(nextAvailable: boolean) {
      if (disposed) return;
      generation++;
      available = nextAvailable;
      ready = false;
      halted = false;
      haltedAt = null;
      attempt = 0;
      startedAt = now();
      clearTimer();
      deps.changed('syncing');
    },
    dispose() {
      disposed = true;
      generation++;
      clearTimer();
    },
  };
}
