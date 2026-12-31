import type {
  BrowserControlRequest,
  BrowserControlResult,
  BrowserControlRuntime,
} from '@cindy/browser-control-runtime';
import type { BrowserBackendCallOptions } from '../browser-backend/types.js';

import { RealProfileError } from './types.js';

export interface BrowserProfileLifecycleQueue {
  run<T>(operation: () => Promise<T>): Promise<T>;
}

export function createBrowserProfileLifecycleQueue(): BrowserProfileLifecycleQueue {
  let tail: Promise<void> = Promise.resolve();
  return {
    run<T>(operation: () => Promise<T>): Promise<T> {
      const result = tail.then(operation);
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}

export function wrapRuntimeWithProfileLifecycleQueue<
  TRuntime extends {
    call(request: BrowserControlRequest, options?: BrowserBackendCallOptions): Promise<BrowserControlResult>;
  },
>(
  runtime: TRuntime,
  queue: BrowserProfileLifecycleQueue,
): { call(request: BrowserControlRequest, options?: BrowserBackendCallOptions): Promise<BrowserControlResult> } {
  return {
    call: (request, options) => queue.run(() => {
      options?.assertBeforeStart?.();
      return runtime.call(request, options);
    }),
  };
}

function runningFlag(data: unknown): boolean | null {
  if (data === null || typeof data !== 'object') return null;
  const running = (data as { running?: unknown }).running;
  return typeof running === 'boolean' ? running : null;
}

function isStoppedFlag(data: unknown): boolean {
  return (
    data !== null && typeof data === 'object' && (data as { stopped?: unknown }).stopped === true
  );
}

export function managedConfigPatchBeforeStop(_input: {
  rememberedCdpPort: number | null;
}): { useRealProfile: true; cdpPort: number; executablePath?: string } | null {
  return null;
}

function managedProcessPresent(data: unknown): boolean | null {
  if (data === null || typeof data !== 'object') return null;
  const pid = (data as { pid?: unknown }).pid;
  if (pid === undefined || pid === null) return false;
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? true : null;
}

function managedBrowserNeedsStop(data: unknown): boolean | null {
  const running = runningFlag(data);
  const processPresent = managedProcessPresent(data);
  if (running === null || processPresent === null) return null;
  return running || processPresent;
}

export async function stopManagedBrowserForProfile(
  runtime: Pick<BrowserControlRuntime, 'call'>,
  profile: string,
): Promise<void> {
  const status = await runtime.call({ action: 'status', profile });
  const stop = managedBrowserNeedsStopFromStatus(status)
    ? await runtime.call({ action: 'stop', profile })
    : null;
  assertManagedBrowserStopped({ status, stop });
}

export function managedBrowserNeedsStopFromStatus(status: BrowserControlResult): boolean {
  const needsStop = managedBrowserNeedsStop(status.data);
  if (!status.ok || needsStop === null) {
    throw new RealProfileError(
      'BROWSER_STATUS_UNAVAILABLE',
      'Could not read the agent browser status.',
    );
  }
  return needsStop;
}

export function assertManagedBrowserStopped(options: {
  status: BrowserControlResult;
  stop: BrowserControlResult | null;
}): void {
  const needsStop = managedBrowserNeedsStopFromStatus(options.status);
  if (!needsStop) return;
  if (!options.stop?.ok || !isStoppedFlag(options.stop.data)) {
    throw new RealProfileError(
      'STOP_FAILED',
      'Could not stop the agent browser before changing copied logins.',
    );
  }
}
