import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DeviceLinkError,
  type LinkAcceptPayload,
} from '@cindy/device-link';

export class DeviceLinkReadinessError extends DeviceLinkError {
  constructor(error: DeviceLinkError) {
    super(error.code, error.message);
  }
}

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
  throw Object.assign(new Error('[UNSUPPORTED_CAPABILITY] remote device does not support background links'), {
    code: 'UNSUPPORTED_CAPABILITY',
  });
}
