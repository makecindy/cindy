import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import {
  MODEL_GROUPS_IPC,
  modelGroupResolveResultFromRemote,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
} from '../../../shared/modelGroups';
import {
  SUBSCRIPTION_ACCOUNTS_CHANGED,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  type SubscriptionPoolView,
} from '../../../shared/subscriptionAccounts';

export async function resolveOnDevice(deviceId: string, request: ModelGroupResolveRequest): Promise<ModelGroupResolveResult> {
  const result = await window.electronAPI.deviceLink.invoke(deviceId, MODEL_GROUPS_IPC.RESOLVE, [request]);
  return modelGroupResolveResultFromRemote(result as ModelGroupResolveResult);
}

export async function readSubscriptionPoolOnDevice(deviceId: string, providerId: string): Promise<SubscriptionPoolView> {
  const view = (await window.electronAPI.deviceLink.invoke(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [
    { action: 'read', providerId },
  ])) as SubscriptionPoolView | null;
  if (!view || view.providerId !== providerId || !Array.isArray(view.accounts))
    throw new Error('[UNAVAILABLE] accounts were not read');
  return view;
}

export function onSubscriptionAccountsChangedOnDevice(
  deviceId: string,
  listener: (event: { providerId: string }) => void,
): (() => void) | undefined {
  return window.electronAPI.deviceLink.onRemotePush?.((push, stamp) => {
    const payload = push.payload as { providerId?: unknown } | null | undefined;
    if (push.deviceId !== deviceId || push.channel !== SUBSCRIPTION_ACCOUNTS_CHANGED) return;
    if (typeof payload?.providerId !== 'string' || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
    listener({ providerId: payload.providerId });
  });
}
