import { decodeFeishuLaneUserId } from '@cindy/im';
import type { ScheduledFeishuChannel } from '../../hook-control/taskCards.js';
import type { FeishuToolTransport } from '../shared/channelToolScope.js';
import { applyCardKit } from './cardKit.js';
import type { CardRoute } from './taskCards.js';

export function personalScheduleChannel(im: FeishuToolTransport, route: CardRoute, assertCurrent: () => void): Pick<ScheduledFeishuChannel, 'route' | 'caller'> {
  const lane = decodeFeishuLaneUserId(route.conversation);
  const chatId = lane?.chatId ?? route.respondent;
  async function target(check: () => Promise<void>) {
    assertCurrent();
    if (!lane?.threadId) return { chatId };
    const replyTo = await im.resolveGroupTopicReplyAnchor?.(route.conversation, async () => {
      await check(); assertCurrent();
    });
    if (!replyTo) throw new Error('CARD_SCHEDULE_TOPIC_UNAVAILABLE');
    return { chatId, replyTo, thread: true };
  }
  return { route, caller: (requestId, check) => ({ route, requestId, assertCurrent,
    async apply(state, req, save) {
      if (lane) {
        await check(); assertCurrent();
        const response = await im.callApi({ method: 'GET', path: '/open-apis/im/v1/chats/' +
          encodeURIComponent(chatId) + '/members/is_in_chat' });
        if ((response.data as { is_in_chat?: boolean })?.is_in_chat !== true) throw new Error('BOUND_SCOPE_UNAVAILABLE');
      }
      await applyCardKit({ getCardSetupApp: () => im.getCardSetupApp?.(), callApi: async args => {
        await check(); assertCurrent(); return im.callApi(args);
      } }, req.op === 'create' ? await target(check) : { chatId }, state, req, save, assertCurrent,
        state.submissions.filter(s => s.once).map(s => s.action), state.sequence);
    },
  }) };
}
