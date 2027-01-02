import {
  COMPANION_LIVE_CHANNEL,
  COMPANION_LIVE_VERSION,
  DeviceLinkError,
  isOrcaMemberWrite,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  parseFsWatchTopic,
  workerCatalogShareId,
  type InvokeResultPayload,
} from '@cindy/device-link';

export const MEMBER_LINK_NOT_OPEN_MESSAGE = 'Member request was not admitted: reopen the control link';
export const COMPANION_LINK_NOT_OPEN_MESSAGE = 'Companion read was not admitted: reopen the control link';
const COMPANION_CONTROLLER_CHANGED_MESSAGE = 'Companion controller changed';
const BRIDGED_COMPANION_CONTROLLER_CHANGED_MESSAGE = `[ACCESS_REVOKED] ${COMPANION_CONTROLLER_CHANGED_MESSAGE}`;
const LINK_RECOVERY_COOLDOWN_MS = 3_000;

export interface AcceptedRemoteHandshake {
  companionRetryAfter?: number;
  memberRecoveryAttempted?: true;
  memberRecoveryRetryAfter?: number;
}

export function isCompanionLiveRead(channel: string, args: unknown[] | undefined): boolean {
  if (channel !== COMPANION_LIVE_CHANNEL) return false;
  const request = args?.[0];
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || !('version' in request) || request.version !== COMPANION_LIVE_VERSION || !('kind' in request)) return false;
  return request.kind === 'list' || ((request.kind === 'history' || request.kind === 'reply')
    && 'companionId' in request && typeof request.companionId === 'string' && !!request.companionId);
}

export function isMemberLinkInvoke(channel: string, args: unknown[] | undefined): boolean {
  return isOrcaMemberWrite(channel) || channel === 'maker:worker:project-context'
    || (channel === ORCA_REMOTE_WORKER_MODELS_CHANNEL && !!workerCatalogShareId(args?.[0]));
}

export async function recoverCompanionRead(
  result: InvokeResultPayload,
  handshake: AcceptedRemoteHandshake,
  currentHandshake: () => AcceptedRemoteHandshake | undefined,
  assertCurrent: () => void,
  reopen: () => Promise<unknown>,
  read: (check: () => void) => Promise<InvokeResultPayload>,
): Promise<InvokeResultPayload> {
  const detached = result.ok ? false
    : (result.error.code === 'LINK_NOT_OPEN' && result.error.message === COMPANION_LINK_NOT_OPEN_MESSAGE)
      || (result.error.code === 'ACCESS_REVOKED'
        && (result.error.message === COMPANION_CONTROLLER_CHANGED_MESSAGE
          || result.error.message === BRIDGED_COMPANION_CONTROLLER_CHANGED_MESSAGE));
  if (!detached
    || currentHandshake() !== handshake || performance.now() < (handshake.companionRetryAfter ?? 0)) return result;
  assertCurrent();
  try {
    await reopen();
  } catch (error) {
    handshake.companionRetryAfter = performance.now() + LINK_RECOVERY_COOLDOWN_MS;
    throw error;
  }
  assertCurrent();
  const renewed = currentHandshake();
  if (!renewed || renewed === handshake) return result;
  const check = () => {
    assertCurrent();
    if (currentHandshake() !== renewed) throw new DeviceLinkError('LINK_NOT_OPEN', 'companion link changed');
  };
  const fresh = await read(check);
  check();
  return fresh;
}

export async function recoverMemberInboundLink(
  result: InvokeResultPayload,
  handshake: AcceptedRemoteHandshake | undefined,
  assertCurrent: () => void,
  reopen: () => Promise<unknown>,
  now: () => number = () => performance.now(),
): Promise<InvokeResultPayload> {
  if (result.ok || result.error.code !== 'LINK_NOT_OPEN' || result.error.message !== MEMBER_LINK_NOT_OPEN_MESSAGE
    || !handshake || handshake.memberRecoveryAttempted
    || (handshake.memberRecoveryRetryAfter !== undefined && now() < handshake.memberRecoveryRetryAfter)) return result;
  assertCurrent();
  handshake.memberRecoveryAttempted = true;
  try {
    await reopen();
  } catch (error) {
    if (error instanceof DeviceLinkError && (
      (error.code === 'BACKPRESSURE' && error.inFlight !== true)
      || error.code === 'NOT_CONNECTED' || error.code === 'DEVICE_OFFLINE' || error.code === 'INVOKE_TIMEOUT'
    )) {
      handshake.memberRecoveryRetryAfter = now() + LINK_RECOVERY_COOLDOWN_MS;
      delete handshake.memberRecoveryAttempted;
    }
    throw error;
  }
  return result;
}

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
