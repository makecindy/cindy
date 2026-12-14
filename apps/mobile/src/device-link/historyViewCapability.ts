import { DeviceLinkError, DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, type LinkAcceptPayload } from '@cindy/device-link';

const HISTORY_VIEW_CHANNELS = new Set([
  'local-db:messages:view',
  'local-db:messages:work-details',
  'local-db:messages:view-intent',
]);

export async function invokeWithHistoryViewCapability<T>(
  channel: string,
  openLink: () => Promise<LinkAcceptPayload>,
  invoke: () => Promise<T>,
  legacyHistoryConfirmation?: true,
): Promise<T> {
  if (HISTORY_VIEW_CHANNELS.has(channel) && !(legacyHistoryConfirmation && channel === 'local-db:messages:view')) {
    const accepted = await openLink();
    if (!accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1)) {
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', '[CHANNEL_NOT_ALLOWED] History view is unavailable');
    }
  }
  return invoke();
}
