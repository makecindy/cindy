import { DeviceLinkError, DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2, type LinkAcceptPayload } from '@cindy/device-link';

const HISTORY_VIEW_CHANNELS = new Set([
  'local-db:messages:view',
  'local-db:messages:work-details',
  'local-db:messages:view-intent',
]);

const historyViewUnavailable = () =>
  new DeviceLinkError('CHANNEL_NOT_ALLOWED', '[CHANNEL_NOT_ALLOWED] History view is unavailable');

function hostPredatesHistoryView(capabilities: LinkAcceptPayload['capabilities']): boolean {
  return !capabilities
    || (capabilities.length > 0 && !capabilities.includes(DEVICE_LINK_CAPABILITY_TRANSPORT_ACK_V2));
}

export async function invokeWithHistoryViewCapability<T>(
  channel: string,
  openLink: () => Promise<LinkAcceptPayload>,
  invoke: () => Promise<T>,
  legacyHistoryConfirmation?: true,
): Promise<T> {
  if (HISTORY_VIEW_CHANNELS.has(channel) && !(legacyHistoryConfirmation && channel === 'local-db:messages:view')) {
    const { capabilities } = await openLink();
    if (!capabilities?.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1)) {
      if (hostPredatesHistoryView(capabilities)) throw historyViewUnavailable();
      try {
        return await invoke();
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'CHANNEL_NOT_ALLOWED') throw historyViewUnavailable();
        throw error;
      }
    }
  }
  return invoke();
}
