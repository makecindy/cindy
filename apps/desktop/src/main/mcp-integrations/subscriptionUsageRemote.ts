import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import { isIpcError } from '../../shared/ipc-errors.js';
import { PROVIDER_ACCOUNT_USAGE_CHANNEL, SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../shared/subscriptionAccounts.js';
import { parseProviderAccountUsage } from '../../shared/providerAccountQuota.js';

export type SubscriptionUsageAction = 'usage' | 'provider-account-usage';

export interface SubscriptionUsageRemotePorts {
  local(providerId?: string): Promise<Record<string, unknown>>;
  remote?(
    deviceId: string,
    channel: typeof SUBSCRIPTION_ACCOUNTS_CHANNEL | typeof PROVIDER_ACCOUNT_USAGE_CHANNEL,
    payload: { action?: 'usage'; providerId?: string },
    preSend: () => void,
  ): Promise<InvokeResultPayload>;
}

function codedError(code: string, message: string): Error & { code: string } {
  const error = new Error(`[${code}] ${message}`) as Error & { code: string };
  error.code = code;
  return error;
}

function encodedIpcCode(message: string): string | null {
  return /(?:^|:\s*(?:Error:\s*)?)\[([A-Z0-9_]+)]/.exec(message)?.[1] ?? null;
}

function providerNotFound(): Error {
  return codedError('SUBSCRIPTION_PROVIDER_NOT_FOUND', 'Subscription provider does not exist');
}

function mapRemoteUsageError(code: string, message: string, channel: string): Error {
  const actual = code === 'IPC_ERROR' ? (encodedIpcCode(message) ?? code) : code;
  if (
    actual === 'CHANNEL_NOT_ALLOWED'
    || actual === 'VERSION_MISMATCH'
    || actual === 'UNSUPPORTED_CAPABILITY'
    || (actual === 'INVALID_PARAMS' && /Invalid (subscription provider|account command)/.test(message))
    || (actual === 'NOT_FOUND' && message.includes(`'${channel}'`))
  ) {
    return codedError('REMOTE_UNSUPPORTED', 'Destination computer does not support remote subscription usage reads');
  }
  if (actual === 'NOT_FOUND') return providerNotFound();
  if (actual === 'DEVICE_OFFLINE') {
    return codedError('REMOTE_DEVICE_OFFLINE', 'Destination computer is offline');
  }
  if (actual === 'ACCESS_REVOKED') {
    return codedError('REMOTE_ACCESS_REVOKED', 'Remote control access to destination computer was revoked');
  }
  if (actual === 'PERMISSION_DENIED' || actual === 'REMOTE_DISABLED' || actual === 'DEVICE_LINK_CONTROL_DISABLED') {
    return codedError('REMOTE_DISABLED', 'Remote control is not permitted on destination computer');
  }
  if (
    actual === 'LINK_NOT_OPEN'
    || actual === 'NOT_CONNECTED'
    || actual === 'BACKPRESSURE'
    || actual === 'DEVICE_LINK_NOT_CONNECTED'
    || actual === 'DEVICE_LINK_STANDBY'
    || actual === 'DEVICE_UNRESPONSIVE'
    || actual === 'TIMEOUT'
    || actual === 'DEVICE_LINK_TIMEOUT'
  ) {
    return codedError('REMOTE_UNAVAILABLE', 'Destination computer is currently unreachable');
  }
  return new Error('SUBSCRIPTION_USAGE_UNAVAILABLE');
}

export async function runSubscriptionUsageRequest(
  request: { action?: SubscriptionUsageAction; providerId?: string; device?: string },
  ports: SubscriptionUsageRemotePorts,
  assertCurrent: () => void | Promise<void>,
  assertCurrentSync?: () => void,
): Promise<Record<string, unknown>> {
  await assertCurrent();
  if (!request.device || request.device === 'local') {
    const result = await ports.local(request.providerId).catch((error: unknown) => {
      throw isIpcError(error) && error.code === 'NOT_FOUND' ? providerNotFound() : error;
    });
    await assertCurrent();
    return result;
  }
  if (!ports.remote) {
    throw codedError('REMOTE_UNSUPPORTED', 'Remote subscription usage is unavailable on this host');
  }
  const providerQuota = request.action === 'provider-account-usage';
  const channel = providerQuota ? PROVIDER_ACCOUNT_USAGE_CHANNEL : SUBSCRIPTION_ACCOUNTS_CHANNEL;
  const payload = {
    ...(providerQuota ? {} : { action: 'usage' as const }),
    ...(request.providerId !== undefined ? { providerId: request.providerId } : {}),
  };
  let response: InvokeResultPayload;
  try {
    response = await ports.remote(request.device, channel, payload, () => {
      assertCurrentSync?.();
    });
  } catch (error) {
    await assertCurrent();
    if (error instanceof DeviceLinkError) {
      throw mapRemoteUsageError(error.code, error.message, channel);
    }
    throw mapRemoteUsageError('IPC_ERROR', error instanceof Error ? error.message : '', channel);
  }
  await assertCurrent();
  if (!response.ok) {
    throw mapRemoteUsageError(response.error.code, response.error.message, channel);
  }
  if (providerQuota) {
    const usage = parseProviderAccountUsage(response.result, request.providerId);
    if (!usage) throw new Error('SUBSCRIPTION_USAGE_UNAVAILABLE');
    return { scope: 'remote', device: request.device, ...usage };
  }
  const result = response.result as { accounts?: unknown } | null;
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.accounts)) {
    throw new Error('SUBSCRIPTION_USAGE_UNAVAILABLE');
  }
  return {
    scope: 'remote',
    device: request.device,
    accounts: result.accounts,
  };
}
