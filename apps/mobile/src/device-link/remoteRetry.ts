import {
  isPeerAppNotRunningError,
  withTransientRemoteRetry as withSharedTransientRemoteRetry,
  type RemoteRetryOptions,
} from '@cindy/maker-shared/device-link-contract';

export { isTransientRemoteError, type RemoteRetryOptions } from '@cindy/maker-shared/device-link-contract';

const APP_NOT_RUNNING_RETRY_DELAYS_MS = [1_750, 5_000] as const;
export const APP_NOT_RUNNING_MAX_RETRIES = APP_NOT_RUNNING_RETRY_DELAYS_MS.length;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function withTransientRemoteRetry<T>(
  operation: () => Promise<T>,
  options: RemoteRetryOptions = {},
): Promise<T> {
  const sleep = options.sleep ?? realSleep;
  let appNotRunningRetries = 0;
  let nextDelayMs: number | undefined;
  return withSharedTransientRemoteRetry(operation, {
    ...options,
    shouldRetry: (error) => {
      nextDelayMs = undefined;
      if (options.shouldRetry && !options.shouldRetry(error)) return false;
      if (!isPeerAppNotRunningError(error)) return true;
      nextDelayMs = APP_NOT_RUNNING_RETRY_DELAYS_MS[appNotRunningRetries];
      appNotRunningRetries += 1;
      return nextDelayMs !== undefined;
    },
    sleep: (ms) => sleep(nextDelayMs ?? ms),
  });
}
