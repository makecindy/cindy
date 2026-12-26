import type { NotifyPayload } from '@cindy/device-link';

export function withoutBuiltinAvatar(payload: NotifyPayload): NotifyPayload {
  if (!payload.sender?.avatar?.builtin) return payload;
  const { kind, value } = payload.sender.avatar;
  return { ...payload, sender: { ...payload.sender, avatar: { kind, value } } };
}

export function notifyOutsideAgentNet(payload: NotifyPayload, sentOnAgentNet: boolean, covered: ReadonlySet<string>,
  phones: readonly string[], selfDeviceId: string | null): NotifyPayload[] {
  payload = withoutBuiltinAvatar(payload);
  if (!sentOnAgentNet) return [payload];
  if (payload.targetDeviceId) return covered.has(payload.targetDeviceId) ? [] : [payload];
  if (covered.size === 0) return [payload];
  return phones.filter((id) => id !== selfDeviceId && !covered.has(id)).map((targetDeviceId) => ({ ...payload, targetDeviceId }));
}
