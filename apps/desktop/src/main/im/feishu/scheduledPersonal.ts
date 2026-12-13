import { decodeFeishuLaneUserId, FeishuApiError } from '@cindy/im';
import { ScheduledFeishuGroupPermissionError } from '@cindy/maker-shared/feishu-card-setup';
import type { ScheduledFeishuChannel } from '../../hook-control/taskCards.js';
import type { FeishuToolTransport } from '../shared/channelToolScope.js';
import { applyCardKit } from './cardKit.js';
import type { CardRoute } from './taskCards.js';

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
        await check(); assertCurrent();
        const app = im.getCardSetupApp?.();
        const response = await im.callApi({
          method: 'GET',
          path: '/open-apis/im/v1/chats/' + encodeURIComponent(chatId) + '/members/is_in_chat',
        }).catch((error: unknown) => {
          if (!(error instanceof FeishuApiError) || error.code !== 99991672) throw error;
          const current = im.getCardSetupApp?.();
          if (app && app.appId === route.scopeId && current?.appId === app.appId && current.service === app.service) {
            throw new ScheduledFeishuGroupPermissionError(app.service, app.appId, error.missingPermissions);
          }
          throw new ScheduledFeishuGroupPermissionError(undefined, undefined, error.missingPermissions);
        });
        if ((response.data as { is_in_chat?: boolean })?.is_in_chat !== true) throw new Error('BOUND_SCOPE_UNAVAILABLE');
      }
      await applyCardKit({ getCardSetupApp: () => im.getCardSetupApp?.(), callApi: async args => {
        await check(); assertCurrent(); return im.callApi(args);
      } }, req.op === 'create' ? await target() : { chatId }, state, req, save, assertCurrent,
        state.submissions.filter(s => s.once).map(s => s.action), state.sequence);
    },
  }) };
}
