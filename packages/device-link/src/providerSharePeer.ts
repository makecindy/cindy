import { namedSharePeer } from './namedSharePeer.js';

export const {
  host: providerShareHostPeer,
  guest: providerShareGuestPeer,
  parse: parseProviderSharePeer,
  isPeer: isProviderSharePeer,
} = namedSharePeer('provider-share');
export type ProviderSharePeer = NonNullable<ReturnType<typeof parseProviderSharePeer>>;
