import { currentOfficialAgentNetClient } from '../device-link/agentNetOfficial.js';
import { officialDeviceLinkApiBase } from '../device-link/deviceLinkApi.desktop.js';
import { getAccessToken, getCurrentUserId, getDeviceId } from '../authManager.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { createDesktopTurnProvisionerCore } from './desktopTurnCore.js';

export function createDesktopTurnProvisioner(profile: string) {
  return createDesktopTurnProvisionerCore(profile, {
    client: () => currentOfficialAgentNetClient(),
    account: () => {
      const token = getAccessToken();
      const subject = getCurrentUserId();
      return token && subject ? { token, subject, deviceId: getDeviceId() } : null;
    },
    apiBase: () => officialDeviceLinkApiBase(),
    request: (path, options) => serverApiFetch(path, options),
    fetch: outboundFetch,
  });
}
