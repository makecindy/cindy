import { getClientEndpoint } from '../clientEndpointsService.js';
import { getDeviceId } from '../authManager.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { createOfficialDeviceLinkApiFetch } from './deviceLinkApi.js';
import { createPluginAutomationAccounts } from './pluginAutomationHostCore.js';

export type { AutomationHostChoice } from './pluginAutomationHostCore.js';

export const pluginAutomationAccount = createPluginAutomationAccounts({
  fetch: createOfficialDeviceLinkApiFetch({
    getClientEndpoint: key => getClientEndpoint(key),
    serverApiFetch: (...args) => serverApiFetch(...args),
  }),
  deviceId: () => getDeviceId(),
});
