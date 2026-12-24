import {
  DeviceLinkError,
  isOrcaMemberWrite,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  parseFsWatchTopic,
  workerCatalogShareId,
  type InvokeResultPayload,
} from '@cindy/device-link';

export const MEMBER_LINK_NOT_OPEN_MESSAGE = 'Member request was not admitted: reopen the control link';
const MEMBER_LINK_RECOVERY_COOLDOWN_MS = 3_000;
const ORDINARY_DEVICE_REVOCATION_CATALOG_CHANNELS: ReadonlySet<string> = new Set([
  'maker:provider:list',
  'maker:get-capabilities',
  'maker:list-available-agents',
  'maker:list-plugin-engines',
  'maker:agent:status',
]);

export function isOrdinaryDeviceRevocationCatalogChannel(channel: string): boolean {
  return ORDINARY_DEVICE_REVOCATION_CATALOG_CHANNELS.has(channel);
}

export interface AcceptedRemoteHandshake {
  memberRecoveryAttempted?: true;
  memberRecoveryRetryAfter?: number;
}

export function isMemberLinkInvoke(channel: string, args: unknown[] | undefined): boolean {
  return isOrcaMemberWrite(channel) || channel === 'maker:worker:project-context'
    || (channel === ORCA_REMOTE_WORKER_MODELS_CHANNEL && !!workerCatalogShareId(args?.[0]));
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
      handshake.memberRecoveryRetryAfter = now() + MEMBER_LINK_RECOVERY_COOLDOWN_MS;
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
