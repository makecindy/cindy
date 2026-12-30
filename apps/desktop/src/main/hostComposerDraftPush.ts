import { COMPOSER_DRAFT_CHANGED_CHANNEL } from '@cindy/device-link';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { deliverHostLiveOwnerPush, type HostPluginPushWindow } from './hostPluginPushDelivery.js';

export function isHostComposerDraftPush(channel: string) {
  return channel === COMPOSER_DRAFT_CHANGED_CHANNEL;
}

export function deliverHostComposerDraftPush<W extends HostPluginPushWindow>(
  payload: unknown, stamp: unknown, windows: readonly W[],
  trusted: (win: W) => boolean, current: () => HostIpcOwnerStamp | null,
): number {
  return deliverHostLiveOwnerPush(COMPOSER_DRAFT_CHANGED_CHANNEL, payload, stamp, windows, trusted, current);
}
