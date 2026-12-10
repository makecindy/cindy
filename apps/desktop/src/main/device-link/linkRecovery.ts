import { DeviceLinkError, parseFsWatchTopic } from '@cindy/device-link';

export async function ensureInvokeLinkReady(
  needsRecovery: () => boolean,
  reopen: () => Promise<unknown>,
  assertCurrent: () => void,
): Promise<void> {
  assertCurrent();
  if (!needsRecovery()) return;
  await reopen();
  assertCurrent();
}

export function requiresSessionLink(topics: readonly string[]): boolean {
  return topics.some((topic) => (
    (topic.startsWith('session:') && topic.length > 'session:'.length)
    || parseFsWatchTopic(topic) !== null
  ));
}

export async function invokeWithClosedLinkRecovery<T>(
  invoke: () => Promise<T>,
  reopen: () => Promise<unknown>,
  beforeRetry?: () => void,
  onRetryGuardFailure?: () => void,
): Promise<T> {
  try {
    return await invoke();
  } catch (err) {
    const retryable = err instanceof DeviceLinkError
      && (
        (err.code === 'LINK_NOT_OPEN' && err.inFlight !== true)
        || (err.code === 'PEER_RESET' && err.inFlight === true)
      );
    if (!retryable) {
      throw err;
    }
  }

  await reopen();
  try {
    beforeRetry?.();
  } catch (err) {
    try {
      onRetryGuardFailure?.();
    } catch {
    }
    throw err;
  }
  return invoke();
}
