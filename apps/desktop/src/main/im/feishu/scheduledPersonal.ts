import { decodeFeishuLaneUserId } from '@cindy/im';
import type { ScheduledFeishuChannel } from '../../hook-control/taskCards.js';
import type { FeishuToolTransport } from '../shared/channelToolScope.js';
import { applyCardKit } from './cardKit.js';
import type { CardRoute } from './taskCards.js';

/** Thread IDs (omt_) cannot be used as message reply anchors. Find an actual message in that exact thread. */
export function personalScheduleChannel(im: FeishuToolTransport, route: CardRoute, assertCurrent: () => void): Pick<ScheduledFeishuChannel, 'route' | 'caller'> {
  const lane = decodeFeishuLaneUserId(route.conversation);
  const chatId = lane?.chatId ?? route.respondent;
  async function target() {
    assertCurrent();
    if (!lane?.threadId) return { chatId };
    const result = await im.callApi({ method: 'GET', path: '/open-apis/im/v1/messages',
      params: { container_id_type: 'thread', container_id: lane.threadId, page_size: 1 } });
    const message = (result.data as { items?: { message_id?: string; chat_id?: string; thread_id?: string }[] })?.items?.[0];
    if (!message?.message_id || message.chat_id !== chatId || message.thread_id !== lane.threadId)
      throw new Error('BOUND_SCOPE_UNAVAILABLE');
    assertCurrent();
    return { chatId, replyTo: message.message_id, thread: true };
  }
  return { route, caller: (requestId, check) => ({ route, requestId, assertCurrent,
    async apply(state, req, save) {
      if (lane) {
        // CardKit updates address the entity directly; IM does not check chat membership on that write.
        await check(); assertCurrent();
        const response = await im.callApi({ method: 'GET', path: '/open-apis/im/v1/chats/' +
          encodeURIComponent(chatId) + '/members/is_in_chat' });
        if ((response.data as { is_in_chat?: boolean })?.is_in_chat !== true) throw new Error('BOUND_SCOPE_UNAVAILABLE');
      }
      await applyCardKit({ callApi: async args => {
        await check(); assertCurrent(); return im.callApi(args);
      } }, req.op === 'create' ? await target() : { chatId }, state, req, save, assertCurrent,
        state.submissions.filter(s => s.once).map(s => s.action), state.sequence);
    },
  }) };
}
