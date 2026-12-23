import { extractIpcError } from '@/utils/ipcError';

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 30_000;
const MAX_AUTOMATIC_RETRIES = 5;

const TRANSIENT_READ_FAILURE_CODES: ReadonlySet<string> = new Set([
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_BUSY',
  'DEVICE_LINK_NOT_CONNECTED',
]);
const DEVICE_UNRESPONSIVE_CODE = 'DEVICE_LINK_DEVICE_UNRESPONSIVE';

interface RetryWait {
  failures: number;
  until: number;
  timer?: ReturnType<typeof setTimeout>;
}

export function createRemoteResourceReadRetry(read: (deviceId: string) => void) {
  const waits = new Map<string, RetryWait>();
  const attempts = new Map<string, object>();
  const resumedStreaks = new Set<string>();

  const drop = (deviceId: string) => {
    clearTimeout(waits.get(deviceId)?.timer);
    waits.delete(deviceId);
  };

  const endStreak = (deviceId: string) => {
    drop(deviceId);
    attempts.delete(deviceId);
    resumedStreaks.delete(deviceId);
  };

  const arm = (deviceId: string, wait: RetryWait) => {
    if (wait.timer !== undefined) return;
    wait.timer = setTimeout(() => {
      wait.timer = undefined;
      wait.until = 0;
      read(deviceId);
    }, Math.min(Math.max(1, wait.until - Date.now()), RETRY_MAX_MS));
  };

  return {
    begin(deviceId: string): object {
      const attempt = {};
      attempts.set(deviceId, attempt);
      return attempt;
    },
    succeeded(deviceId: string, attempt: object): void {
      if (attempts.get(deviceId) === attempt) endStreak(deviceId);
    },
    failed(deviceId: string, attempt: object, error: unknown): void {
      if (attempts.get(deviceId) !== attempt) return;
      attempts.delete(deviceId);
      const code = extractIpcError(error)?.code ?? '';
      const previous = waits.get(deviceId);
      if (code === DEVICE_UNRESPONSIVE_CODE) {
        drop(deviceId);
        if (previous) waits.set(deviceId, { failures: previous.failures, until: 0 });
        return;
      }
      if (!TRANSIENT_READ_FAILURE_CODES.has(code)) {
        endStreak(deviceId);
        return;
      }
      const failures = (previous?.failures ?? 0) + 1;
      drop(deviceId);
      const delay = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS) * (0.7 + Math.random() * 0.3);
      const wait: RetryWait = { failures, until: Date.now() + delay };
      waits.set(deviceId, wait);
      if (failures <= MAX_AUTOMATIC_RETRIES) arm(deviceId, wait);
    },
    defer(deviceId: string): boolean {
      const wait = waits.get(deviceId);
      if (!wait || Date.now() >= wait.until) return false;
      arm(deviceId, wait);
      return true;
    },
    resume(deviceId: string): void {
      const wait = waits.get(deviceId);
      const waiting = wait !== undefined && Date.now() < wait.until;
      if ((!waiting && !attempts.has(deviceId)) || resumedStreaks.has(deviceId)) return;
      resumedStreaks.add(deviceId);
      attempts.delete(deviceId);
      if (!wait) return;
      clearTimeout(wait.timer);
      wait.timer = undefined;
      wait.until = 0;
    },
    clear: endStreak,
    clearAll(): void {
      for (const deviceId of [...waits.keys()]) drop(deviceId);
      attempts.clear();
      resumedStreaks.clear();
    },
  };
}
