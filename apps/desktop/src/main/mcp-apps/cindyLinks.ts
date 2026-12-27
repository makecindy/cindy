import { openMainWindowSession, openMainWindowChatMessage, openMainWindowSettingsNavigation } from '../deepLink.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { parseMcpAppCindyLink } from './cindyLinkParse.js';

export { parseMcpAppCindyLink };

export function openMcpAppCindyLink(link: NonNullable<ReturnType<typeof parseMcpAppCindyLink>>, executionDeviceId?: string): void {
  const { target } = link;
  if (target.type === 'settings-navigation') openMainWindowSettingsNavigation(target.target, captureDataOwnerBroadcastScope());
  else if (target.type === 'chat-message') openMainWindowChatMessage(target.groupId, target.messageId, target.threadRootId);
  else openMainWindowSession(target.id, { deviceId: target.deviceId ?? executionDeviceId, messageClientId: target.messageClientId });
}
