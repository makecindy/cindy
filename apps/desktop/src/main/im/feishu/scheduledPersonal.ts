import { createHash } from 'node:crypto';
import { decodeFeishuLaneUserId } from '@cindy/im';
import type { ScheduledFeishuChannel } from '../../hook-control/taskCards.js';
import type { FeishuToolTransport } from '../shared/channelToolScope.js';
import { applyCardKit } from './cardKit.js';
import type { CardRoute } from './taskCards.js';

/** Thread IDs (omt_) cannot be used as message reply anchors. Find an actual message in that exact thread. */
export function personalScheduleChannel(im: FeishuToolTransport, route: CardRoute, assertCurrent: () => void): ScheduledFeishuChannel {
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
  }), async sendText(text, key, check) {
    const dest = await target();
    let part = 0;
    for (const [chunk] of text.matchAll(/[\s\S]{1,3000}/gu)) {
      await check(); assertCurrent();
      const body = { msg_type: 'text', content: JSON.stringify({ text: chunk }),
        uuid: createHash('sha256').update(key + '/' + part++).digest('hex').slice(0, 32) };
      await im.callApi(dest.replyTo ? { method: 'POST', path: '/open-apis/im/v1/messages/' + encodeURIComponent(dest.replyTo) + '/reply',
        data: { ...body, reply_in_thread: true } } : { method: 'POST', path: '/open-apis/im/v1/messages',
        params: { receive_id_type: lane ? 'chat_id' : 'open_id' }, data: { ...body, receive_id: chatId } });
    }
  } };
}
