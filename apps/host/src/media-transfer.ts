import { createMediaTransfer } from '../../desktop/src/main/device-link/mediaTransfer.js';
import { createOfficialDeviceLinkApiFetch } from '../../desktop/src/main/device-link/deviceLinkApi.js';
import { requireAppCapability } from '../../desktop/src/main/appCapabilities.js';
import { hostOutbound } from './outbound.mjs';

/**
 * The desktop's relay media client over the Host's own transport: presigning and
 * reclamation go to the signed-in account's Device Link endpoint through
 * serverApi (Bearer + 401 refresh), while object bytes move through the Host's
 * outbound proxy resolver.
 */
export function createHostMediaTransfer(deps: {
  serverApiFetch: Parameters<typeof createOfficialDeviceLinkApiFetch>[0]['serverApiFetch'];
  deviceLinkApiBaseUrl(): string;
}) {
  const officialDeviceLinkApiFetch = createOfficialDeviceLinkApiFetch({
    getClientEndpoint: () => {
      const base = deps.deviceLinkApiBaseUrl();
      if (!base) throw new Error('Device Link endpoint is unavailable');
      return base;
    },
    serverApiFetch: deps.serverApiFetch,
  });
  return createMediaTransfer({
    fetch: (url, init) => hostOutbound.outboundFetch(url, init),
    uploadFetch: (url, init) => hostOutbound.outboundFetch(url, init),
    deviceLinkApiFetch: officialDeviceLinkApiFetch,
    officialDeviceLinkApiFetch,
    requireAppCapability,
  });
}

export type HostMediaTransfer = ReturnType<typeof createHostMediaTransfer>;
