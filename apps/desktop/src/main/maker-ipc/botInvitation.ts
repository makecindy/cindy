import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { t } from '../i18n.desktop.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { prepareBotInvitationAvatar, finishBotInvitationAvatar } from './botInvitationAvatar.js';
import { buildStaticBotGreeting as buildGreeting, queueBotInvitation as enqueue, type BotInvitationCallbacks } from './botInvitationCore.js';

export { setBotInvitationRuntimeReady } from './botInvitationCore.js';

export function buildStaticBotGreeting(input: Parameters<typeof buildGreeting>[0]): string {
  return buildGreeting(input, t);
}

export function queueBotInvitation(botId: string, callbacks: BotInvitationCallbacks, retry = false): void {
  enqueue(botId, callbacks, retry, {
    translate: t,
    prepareAvatar: prepareBotInvitationAvatar,
    finishAvatar: finishBotInvitationAvatar,
    insertOpening: (_client, sessionId, body) => createMessage(sessionId, body, {
      broadcastOwnerScope: captureDataOwnerBroadcastScope(), requireNoUserMessage: true,
    }),
  });
}
