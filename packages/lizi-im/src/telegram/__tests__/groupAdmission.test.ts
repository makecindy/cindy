import { describe, expect, it, vi } from 'vitest';

import { TelegramGroupAdmission } from '../groupAdmission';

function secrets() {
  const store = new Map<string, string>();
  return {
    read: (key: string) => store.get(key) ?? null,
    write: (key: string, value: string) => { store.set(key, value); return true; },
    remove: (key: string) => { store.delete(key); },
  } as never;
}

describe('TelegramGroupAdmission.setApproval', () => {
  it('勾上即批准、取消即拒绝; 私聊里还没点的旧批准卡随之失效', async () => {
    const admission = new TelegramGroupAdmission(secrets(), 'k', 'bot:owner', '42');
    const api = { call: vi.fn(async () => ({})) };
    await admission.request({ id: -100, type: 'group', title: '项目群' } as never, api as never, () => true, new AbortController().signal);
    const card = (api.call.mock.calls[0] as unknown[])[1] as { reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> } };
    const approve = card.reply_markup.inline_keyboard[0]![0]!.callback_data;
    expect(admission.allows(-100)).toBe(false);

    expect(admission.setApproval('-100', true)).toBe(true);
    expect(admission.allows(-100)).toBe(true);
    expect(admission.statusOf('-100')).toBe('approved');

    api.call.mockClear();
    await admission.handleCallback(
      { id: 'q', data: approve, from: { id: 42 }, message: { message_id: 1, chat: { id: 42, type: 'private' } } } as never,
      api as never,
      () => true,
      new AbortController().signal,
    );
    expect(api.call).toHaveBeenCalledWith(
      'answerCallbackQuery',
      expect.objectContaining({ text: '此请求已失效。This request has expired.' }),
      expect.anything(),
    );

    expect(admission.setApproval('-100', false)).toBe(true);
    expect(admission.allows(-100)).toBe(false);
    expect(new TelegramGroupAdmission(secrets(), 'k', 'bot:', '').setApproval('-100', true)).toBe(false);
    expect(admission.setApproval('42', true)).toBe(false);
  });
});
