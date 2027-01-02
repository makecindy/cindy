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

export class HistorySessionOffers {
  private readonly offers = new WeakMap<object, Map<string, {
    accepted: LinkAcceptPayload; closeEpoch: number; revocation: object | undefined;
  }>>();

  record(client: object, peer: string, accepted: LinkAcceptPayload, closeEpoch: number, revocation: object | undefined): void {
    if (!accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1)) {
      this.offers.get(client)?.delete(peer);
      return;
    }
    if (!this.offers.has(client)) this.offers.set(client, new Map());
    this.offers.get(client)!.set(peer, { accepted, closeEpoch, revocation });
  }

  read(client: object, peer: string, closeEpoch: number, revocation: object | undefined): LinkAcceptPayload | undefined {
    const stored = this.offers.get(client)?.get(peer);
    return stored && stored.closeEpoch === closeEpoch && stored.revocation === revocation ? stored.accepted : undefined;
  }
}
