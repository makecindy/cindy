import { getDeviceId } from '../authManager.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { agentNetSharingRoute, requestAgentNetSharing } from './agentNetSharing.js';
import { createAgentNetPoolPublisher, type AgentNetPoolPolicyEntry } from './agentNetPoolPublishCore.js';

export type { AgentNetPoolPolicyEntry };

const desktopAgentNetPoolPublisher = createAgentNetPoolPublisher({
  deviceId: () => getDeviceId(),
  route: shareId => agentNetSharingRoute('provider-share', shareId),
  request: (route, path, options) => requestAgentNetSharing(route, path, options),
  captureScope: () => captureProviderManagementScope(),
});

export const { ownedAgentNetPoolRoute, publishAgentNetPoolPolicy, disableAgentNetPoolPolicy } = desktopAgentNetPoolPublisher;
