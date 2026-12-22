import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  type LinkAcceptPayload,
} from '@cindy/device-link';

export function linkOpenCapabilities(
  base: readonly string[],
  hasOutboundSubscriptions: boolean,
): string[] {
  return hasOutboundSubscriptions
    ? [...base]
    : [...base, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1];
}

export function assertBackgroundLinkAccepted(
  accepted: Pick<LinkAcceptPayload, 'capabilities'>,
  deps: { hasOutboundSubscriptions(): boolean; closeLink(): void },
): void {
  if (accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1)) return;
  if (!deps.hasOutboundSubscriptions()) deps.closeLink();
  throw new Error('[UNSUPPORTED_CAPABILITY] remote device does not support background links');
}
