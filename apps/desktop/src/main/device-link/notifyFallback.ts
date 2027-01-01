import type { NotifyPayload } from '@cindy/device-link';

const APNS_PAYLOAD_MAX_BYTES = 4096;
const APNS_ENVELOPE_RESERVE_BYTES = 512;

export function withRelayAvatar(payload: NotifyPayload, relayValue: string | undefined): NotifyPayload {
  if (!relayValue || !payload.sender) return payload;
  const clear: NotifyPayload = { ...payload, sender: { ...payload.sender, avatar: { kind: 'jpeg', value: relayValue } } };
  return Buffer.byteLength(JSON.stringify(clear)) <= APNS_PAYLOAD_MAX_BYTES - APNS_ENVELOPE_RESERVE_BYTES ? clear : payload;
}

export function notifyOutsideAgentNet(input: NotifyPayload, sentOnAgentNet: boolean, covered: ReadonlySet<string>,
  phones: readonly string[], selfDeviceId: string | null): NotifyPayload[] {
  let payload = input;
  if (input.sender?.avatarKey !== undefined) {
    const { avatarKey: _, ...sender } = input.sender;
    payload = { ...input, sender };
  }
  if (!sentOnAgentNet) return [payload];
  if (payload.targetDeviceId) return covered.has(payload.targetDeviceId) ? [] : [payload];
  if (covered.size === 0) return [payload];
  return phones.filter((id) => id !== selfDeviceId && !covered.has(id)).map((targetDeviceId) => ({ ...payload, targetDeviceId }));
}
