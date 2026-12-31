import { focusWindowIfNeeded, sendWindowDeepLink } from './deepLink.js';
import {
  findSecondaryWindowForGroupChat,
  queueSecondaryWindowBootGroupNavigation,
} from './secondaryWindowRegistry.js';

export function routeGroupChatToSecondaryWindow(
  groupId: string,
  messageId: string,
  threadRootId?: string,
  conversationKind?: 'direct',
): boolean {
  const kind = conversationKind ?? 'group';
  const secondary = findSecondaryWindowForGroupChat({ groupId, conversationKind: kind });
  if (!secondary) return false;
  focusWindowIfNeeded(secondary.window);
  const payload = {
    type: 'chat-message' as const,
    groupId,
    messageId,
    ...(threadRootId ? { threadRootId } : {}),
    ...(conversationKind === 'direct' ? { conversationKind } : {}),
  };
  if (secondary.isBooting) {
    queueSecondaryWindowBootGroupNavigation(secondary.window, { groupId, conversationKind: kind }, (win) => {
      sendWindowDeepLink(win, payload);
    });
    return true;
  }
  return sendWindowDeepLink(secondary.window, payload);
}
