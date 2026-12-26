import type { NotifyPayload, NotifySender } from '@cindy/device-link';

export type EncodedNotifyAvatar = NonNullable<NotifySender['avatar']> & { relayValue?: string };

export type NotifyRoute = 'agent-net' | 'device-link' | 'undetermined';

const APNS_PAYLOAD_MAX_BYTES = 4096;
const APNS_ENVELOPE_RESERVE_BYTES = 512;

export function notifyPayloadForRoute(payload: NotifyPayload, route: NotifyRoute): NotifyPayload {
  const avatar: EncodedNotifyAvatar | undefined = payload.sender?.avatar;
  if (!payload.sender || !avatar) return payload;
  const { kind, value, builtin, relayValue } = avatar;
  const compact: NotifyPayload = {
    ...payload,
    sender: { ...payload.sender, avatar: { kind, value, ...(route === 'agent-net' && builtin ? { builtin } : {}) } },
  };
  if (route !== 'device-link' || !relayValue) return compact;
  const sharp: NotifyPayload = { ...payload, sender: { ...payload.sender, avatar: { kind, value: relayValue } } };
  return Buffer.byteLength(JSON.stringify(sharp)) <= APNS_PAYLOAD_MAX_BYTES - APNS_ENVELOPE_RESERVE_BYTES ? sharp : compact;
}

export function notifyOutsideAgentNet(payload: NotifyPayload, sentOnAgentNet: boolean, covered: ReadonlySet<string>,
  phones: readonly string[], selfDeviceId: string | null): NotifyPayload[] {
  if (!sentOnAgentNet) return [payload];
  if (payload.targetDeviceId) return covered.has(payload.targetDeviceId) ? [] : [payload];
  if (covered.size === 0) return [payload];
  return phones.filter((id) => id !== selfDeviceId && !covered.has(id)).map((targetDeviceId) => ({ ...payload, targetDeviceId }));
}
