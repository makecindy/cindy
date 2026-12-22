import { buildSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { parsePluginChatMessageLink } from '../../shared/pluginChatMessageLink.js';
import {
  buildSessionDeepLink, buildSessionMessageDeepLink, openMainWindowChatMessage, openMainWindowSession,
  openMainWindowSettingsNavigation, parseDeepLink,
} from '../deepLink.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';

export function parseMcpAppCindyLink(url: string) {
  if (url.length > 8192 || /[\s\x00-\x1f]/.test(url)) return null;
  const message = parsePluginChatMessageLink(url);
  if (message) return { target: message, url };
  if (!/^cindy:\/\/(?:settings-link\/|session\/[^/?#]+(?:\?[^#]+)?$)/.test(url)) return null;
  const target = parseDeepLink(url);
  if (target?.type === 'settings-navigation') return { target, url: buildSettingsNavigationUrl(target.target) };
  if (target?.type !== 'session' || /[\x00-\x1f]/.test(target.id)) return null;
  try {
    const device = { deviceId: target.deviceId };
    const canonical = target.messageClientId
      ? buildSessionMessageDeepLink(target.id, target.messageClientId, device)
      : buildSessionDeepLink(target.id, device);
    return canonical.length <= 8192 ? { target, url: canonical } : null;
  } catch {
    return null;
  }
}

export function openMcpAppCindyLink(link: NonNullable<ReturnType<typeof parseMcpAppCindyLink>>, executionDeviceId?: string): void {
  const { target } = link;
  if (target.type === 'chat-message') openMainWindowChatMessage(target.groupId, target.messageId, target.threadRootId);
  else if (target.type === 'settings-navigation') openMainWindowSettingsNavigation(target.target, captureDataOwnerBroadcastScope());
  else openMainWindowSession(target.id, { deviceId: target.deviceId ?? executionDeviceId, messageClientId: target.messageClientId });
}
