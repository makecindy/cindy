import type { NotifyPayload } from '@cindy/device-link';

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
