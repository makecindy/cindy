import type { BrowserControlRuntime } from '@cindy/browser-control-runtime';

interface QuitLogger {
  warn(message: string, ...args: unknown[]): void;
}

interface QuitInfoLogger extends QuitLogger {
  info(message: string, ...args: unknown[]): void;
}

export interface UsageTrackedBrowserRuntime extends Pick<BrowserControlRuntime, 'call'> {
  everCalled(): boolean;
  settleInFlight(): Promise<void>;
  beginQuiescence(): void;
}

export function trackBrowserRuntimeUsage(
  inner: Pick<BrowserControlRuntime, 'call'>,
): UsageTrackedBrowserRuntime {
  let everCalled = false;
  let quiescing = false;
  let dispatchSeq = 0;
  let stopInvalidationBarrier = -1;
  const inFlight = new Set<Promise<unknown>>();
  return {
    call(request) {
      if (quiescing && request.action !== 'stop') {
        return Promise.resolve({
          ok: false,
          action: request.action,
          errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
          message: 'browser runtime is shutting down — new calls are not dispatched',
        });
      }
      const result = inner.call(request);
      const mySeq = dispatchSeq;
      dispatchSeq += 1;
      let settled: Promise<unknown>;
      if (request.action !== 'stop') {
        settled = result.then(
          (response) => {
            const status = (response as { status?: unknown } | null | undefined)?.status;
            if (typeof status === 'number' && mySeq > stopInvalidationBarrier) {
              everCalled = true;
            }
          },
          () => {
          },
        );
      } else {
        settled = result.then(
          (response) => {
            const r = response as
              | { ok?: unknown; data?: { stopped?: unknown } | null }
              | null
              | undefined;
            if (r?.ok === true && r.data?.stopped === true) {
              everCalled = false;
              stopInvalidationBarrier = Math.max(stopInvalidationBarrier, mySeq);
            }
          },
          () => {},
        );
      }
      inFlight.add(settled);
      void settled.finally(() => inFlight.delete(settled));
      return result;
    },
    everCalled: () => everCalled,
    settleInFlight: async () => {
      while (inFlight.size > 0) {
        await Promise.all([...inFlight]);
      }
    },
    beginQuiescence: () => {
      quiescing = true;
    },
  };
}

export async function stopRuntimeForQuitIfUsed(
  runtime: UsageTrackedBrowserRuntime,
  logger: QuitInfoLogger,
  profile?: string,
): Promise<void> {
  runtime.beginQuiescence();
  await runtime.settleInFlight();
  if (!runtime.everCalled()) {
    logger.info('browser runtime never used this session — skipping quit-time stop');
    return;
  }
  await stopRuntimeForQuit(runtime, logger, profile);
}

export async function stopRuntimeForQuit(
  runtime: Pick<BrowserControlRuntime, 'call'>,
  logger: QuitLogger,
  profile?: string,
): Promise<void> {
  try {
    const res = await runtime.call({ action: 'stop', ...(profile ? { profile } : {}) });
    if (!res.ok) {
      logger.warn('browser runtime stop returned not-ok', {
        errorCode: res.errorCode,
        message: res.message,
      });
    }
  } catch (err) {
    logger.warn('browser runtime stop threw (ignored on quit path)', err);
  }
}
