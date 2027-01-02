import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IMHost } from '../../types.js';
import { TelegramApiError, type TelegramApiClient } from '../api.js';
import { TelegramIM } from '../index.js';

const BOT = { id: 999, is_bot: true, first_name: 'Cindy', username: 'my_cindy_bot' };

function createMockHost(tmpDir: string): IMHost {
  const secrets = new Map<string, string>([
    ['telegram-bot-token', '999:secret'],
    ['telegram-owner-user-id', '111'],
  ]);
  return {
    secrets: {
      isAvailable: () => true,
      read: (k) => secrets.get(k) ?? null,
      readResult: (k) =>
        secrets.has(k) ? { kind: 'value', value: secrets.get(k)! } : { kind: 'missing' },
      write: (k, v) => {
        secrets.set(k, v);
        return true;
      },
      remove: (k) => {
        secrets.delete(k);
      },
    },
    ipc: {
      throwIpcError: (_code, message) => {
        throw new Error(message);
      },
      handle: () => {},
      broadcast: () => {},
    },
    paths: {
      feishuMediaDir: tmpDir,
      telegramMediaDir: tmpDir,
    },
    httpPostForm: async () => ({ status: 200, body: {} }),
  };
}

function createFakeApi() {
  let seq = 200;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const failures = new Map<string, Error[]>();

  const api: TelegramApiClient = {
    fileUrl: (p) => `https://files.local/${p}`,
    async callForm(method) {
      calls.push({ method, params: {} });
      seq += 1;
      return { message_id: seq, chat: { id: -1001, type: 'supergroup' }, date: 1 } as never;
    },
    async call(method, params = {}, signal) {
      calls.push({ method, params });
      const queue = failures.get(method);
      if (queue && queue.length > 0) {
        throw queue.shift()!;
      }
      if (method === 'getMe') return BOT as never;
      if (method === 'getWebhookInfo') return { url: '' } as never;
      if (method === 'getUpdates') {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if (method === 'sendPoll') {
        seq += 1;
        return {
          message_id: seq,
          chat: { id: Number(params.chat_id), type: 'supergroup' },
          date: 1,
          poll: { id: `poll-${seq}` },
        } as never;
      }
      if (method === 'sendMessage' || method === 'sendRichMessage') {
        seq += 1;
        return {
          message_id: seq,
          chat: { id: Number(params.chat_id), type: Number(params.chat_id) < 0 ? 'supergroup' : 'private' },
          date: 1,
        } as never;
      }
      return true as never;
    },
  };

  return {
    api,
    calls,
    queueFailure(method: string, err: Error) {
      const list = failures.get(method) ?? [];
      list.push(err);
      failures.set(method, list);
    },
  };
}

describe('TelegramIM outbound v2', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  async function setup() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-out-v2-'));
    const fake = createFakeApi();
    const im = new TelegramIM(createMockHost(tmpDir), {
      ipc: false,
      apiFactory: () => fake.api,
    });
    cleanups.push(async () => {
      await im.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await im.init();
    return { im, fake };
  }

  it('stops a multi-part send when the caller is revoked', async () => {
    const { im, fake } = await setup();
    const sends = () => fake.calls.filter(call => call.method === 'sendMessage');
    await expect(im.sendOutboundMarkdown('g/-1001', 'a'.repeat(4097), {
      format: 'plain',
      assertCurrent: () => {
        if (sends().length) throw Object.assign(new Error('Task stopped'), { code: 'CALLER_CHANGED' });
      },
    })).rejects.toMatchObject({ code: 'CALLER_CHANGED' });
    expect(sends()).toHaveLength(1);
  });

  it('returns success when revoked after all parts are delivered, and reports DELIVERY_UNKNOWN if revoked before trailing image upload', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-out-v2-img-'));
    const imgPath = path.join(tmpDir, 'pic.png');
    fs.writeFileSync(imgPath, 'png-bytes');
    const fake = createFakeApi();
    const im = new TelegramIM(createMockHost(tmpDir), {
      ipc: false,
      apiFactory: () => fake.api,
      resolveImageUrl: (url) => (url === 'xdt-image://pic.png' ? imgPath : ''),
    });
    cleanups.push(async () => {
      await im.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await im.init();

    const textSends = () => fake.calls.filter((c) => c.method === 'sendMessage');
    const delivered = await im.sendOutboundMarkdown('g/-1001', 'done text', {
      format: 'plain',
      assertCurrent: () => {
        if (textSends().length > 0) throw Object.assign(new Error('Task stopped'), { code: 'CALLER_CHANGED' });
      },
    });
    expect(delivered.messageId).toBeTruthy();
    expect(textSends()).toHaveLength(1);
    expect(im.isKnownOwnMessage('-1001', delivered.messageId)).toBe(false);

    const pollSends = () => fake.calls.filter((c) => c.method === 'sendPoll');
    const poll = await im.sendOutboundPoll('g/-1001', {
      question: 'Ready?',
      options: ['Yes', 'No'],
      assertCurrent: () => {
        if (pollSends().length > 0) throw Object.assign(new Error('Task stopped'), { code: 'CALLER_CHANGED' });
      },
    });
    expect(poll.messageId).toBeTruthy();
    expect(pollSends()).toHaveLength(1);

    const textCountBeforeImage = textSends().length;
    await expect(
      im.sendOutboundMarkdown('g/-1001', 'caption text\n\n![pic](xdt-image://pic.png)', {
        assertCurrent: () => {
          if (textSends().length > textCountBeforeImage) {
            throw Object.assign(new Error('Task stopped'), { code: 'CALLER_CHANGED' });
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'DELIVERY_UNKNOWN' });
    expect(textSends()).toHaveLength(textCountBeforeImage + 1);
    expect(fake.calls.filter((c) => c.method === 'sendPhoto' || c.method === 'sendMediaGroup')).toHaveLength(0);
  });

  it.each([
    ['sendPoll', (im: TelegramIM, guard: () => void) => im.sendOutboundPoll('g/-1001', {
      question: 'Ready?', options: ['Yes', 'No'], assertCurrent: guard,
    })],
    ['editMessageText', (im: TelegramIM, guard: () => void) => im.editOutboundMessage('-1001', '201', 'Updated', { assertCurrent: guard })],
    ['deleteMessage', (im: TelegramIM, guard: () => void) => im.deleteOutboundMessage('-1001', '201', guard)],
    ['setMessageReaction', (im: TelegramIM, guard: () => void) => im.setOutboundReaction('-1001', '201', '👍', guard)],
    ['pinChatMessage', (im: TelegramIM, guard: () => void) => im.pinOutboundMessage('-1001', '201', false, false, guard)],
    ['unpinChatMessage', (im: TelegramIM, guard: () => void) => im.pinOutboundMessage('-1001', '201', true, false, guard)],
  ] as const)('never retries %s after caller revocation', async (method, send) => {
    const { im, fake } = await setup();
    vi.useFakeTimers();
    try {
      fake.queueFailure(method, new TelegramApiError(method, 429, 'Too Many Requests', 1));
      let revoked = false;
      const pending = send(im, () => {
        if (revoked) throw Object.assign(new Error('Task stopped'), { code: 'CALLER_CHANGED' });
      });
      const rejected = expect(pending).rejects.toMatchObject({ code: 'CALLER_CHANGED' });
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.calls.filter(call => call.method === method)).toHaveLength(1);
      revoked = true;
      await vi.advanceTimersByTimeAsync(1000);
      await rejected;
      expect(fake.calls.filter(call => call.method === method)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps indented code fences around split code in the HTML fallback', async () => {
    const { im, fake } = await setup();
    fake.queueFailure('sendRichMessage', new TelegramApiError('sendRichMessage', 404, 'Not Found'));
    const codeLines = Array.from(
      { length: 130 },
      (_, index) => `   const **value${index}** = "保持代码原样";`,
    );
    const markdown = [
      '1. 运行下面的脚本：',
      '',
      '   ```ts',
      ...codeLines,
      '   ```',
      '',
      '2. 完成后查看输出。',
    ].join('\n');

    await im.sendMarkdownText('111', markdown);

    const htmlMessages = fake.calls
      .filter((call) => call.method === 'sendMessage')
      .map((call) => String(call.params.text));
    expect(htmlMessages.length).toBeGreaterThan(1);
    for (const html of htmlMessages) {
      expect(html).not.toContain('<b>');
      if (html.includes('const **value')) expect(html).toContain('<pre><code');
    }
    const outsideCode = htmlMessages.join('\n').replace(/<pre>[\s\S]*?<\/pre>/g, '');
    expect(outsideCode).toContain('1. 运行下面的脚本：');
    expect(outsideCode).toContain('2. 完成后查看输出。');
  });

  it('prefers sendRichMessage for GFM tables, falls back to aligned HTML pre on 4xx, and latches on 404', async () => {
    const { im, fake } = await setup();
    const tableMd = '| Metric | Value |\n| --- | ---: |\n| Users | 42 |';

    const rich = await im.sendOutboundMarkdown('g/-1001', tableMd, {
      replyToMessageId: '-1001|55',
      disableNotification: true,
    });
    expect(rich.renderedMode).toBe('rich_markdown');
    expect(rich.messageIds).toHaveLength(1);
    expect(im.isKnownOwnMessage('-1001', rich.messageId)).toBe(true);
    expect(im.isKnownOwnMessage('-9999', rich.messageId)).toBe(false);

    const richCall = fake.calls.find((c) => c.method === 'sendRichMessage');
    expect(richCall?.params).toMatchObject({
      chat_id: '-1001',
      disable_notification: true,
      rich_message: { markdown: tableMd },
    });

    fake.queueFailure('sendRichMessage', new TelegramApiError('sendRichMessage', 404, 'Not Found'));
    const fallback = await im.sendOutboundMarkdown('g/-1001', tableMd);
    expect(fallback.renderedMode).toBe('html_fallback');
    const htmlCall = fake.calls.filter((c) => c.method === 'sendMessage').at(-1);
    expect(htmlCall?.params.parse_mode).toBe('HTML');
    expect(String(htmlCall?.params.text)).toContain('<pre>');

    const richCountBefore = fake.calls.filter((c) => c.method === 'sendRichMessage').length;
    const afterLatch = await im.sendOutboundMarkdown('111', '**hello**');
    expect(afterLatch.renderedMode).toBe('html_fallback');
    expect(fake.calls.filter((c) => c.method === 'sendRichMessage').length).toBe(richCountBefore);

    const rawPlain = `  \`\`\`ts\n| A | B |\n| --- | --- |\n| 1 | 2 |\n${'😀'.repeat(2049)}  `;
    const plain = await im.sendOutboundMarkdown('111', rawPlain, { format: 'plain' });
    expect(plain.renderedMode).toBe('plain_text');
    expect(plain.messageIds.length).toBeGreaterThan(1);
    const plainCalls = fake.calls.filter((c) => c.method === 'sendMessage').slice(-plain.messageIds.length);
    for (const c of plainCalls) {
      expect(c.params.parse_mode).toBeUndefined();
      expect(String(c.params.text).length).toBeLessThanOrEqual(4096);
    }
    expect(plainCalls.map((c) => String(c.params.text)).join('')).toBe(rawPlain);

    const callsBeforeOverflow = fake.calls.length;
    await expect(
      im.editOutboundMessage('-1001', '-1001|201', 'a'.repeat(4097), { format: 'plain' }),
    ).rejects.toMatchObject({ code: 'MESSAGE_TOO_LONG' });
    expect(fake.calls.length).toBe(callsBeforeOverflow);
  });

  it('supports edit, delete, reaction, pin/unpin, poll, and rejects cross-chat encoded IDs', async () => {
    const { im, fake } = await setup();

    const edited = await im.editOutboundMessage('-1001', '-1001|201', '| A | B |\n| --- | --- |\n| 1 | 2 |');
    expect(edited.renderedMode).toBe('html_fallback');
    expect(fake.calls.at(-1)).toMatchObject({
      method: 'editMessageText',
      params: { chat_id: '-1001', message_id: 201, parse_mode: 'HTML' },
    });

    await expect(im.editOutboundMessage('-1001', '-9999|201', 'wrong chat')).rejects.toThrow('INVALID_MESSAGE_ID');

    await im.deleteOutboundMessage('-1001', '-1001|201');
    expect(fake.calls.at(-1)).toMatchObject({
      method: 'deleteMessage',
      params: { chat_id: '-1001', message_id: 201 },
    });

    await im.setOutboundReaction('-1001', '201', '👍');
    expect(fake.calls.at(-1)).toMatchObject({
      method: 'setMessageReaction',
      params: { chat_id: '-1001', message_id: 201, reaction: [{ type: 'emoji', emoji: '👍' }] },
    });
    await im.setOutboundReaction('-1001', '201', null);
    expect(fake.calls.at(-1)).toMatchObject({
      method: 'setMessageReaction',
      params: { chat_id: '-1001', message_id: 201, reaction: [] },
    });

    await im.pinOutboundMessage('-1001', '201', false, true);
    expect(fake.calls.at(-1)).toMatchObject({
      method: 'pinChatMessage',
      params: { chat_id: '-1001', message_id: 201, disable_notification: true },
    });
    await im.pinOutboundMessage('-1001', '201', true);
    expect(fake.calls.at(-1)).toMatchObject({
      method: 'unpinChatMessage',
      params: { chat_id: '-1001', message_id: 201 },
    });

    const poll = await im.sendOutboundPoll('g/-1001', {
      question: 'Lunch?',
      options: ['Ramen', 'Sushi'],
      allowsMultipleAnswers: true,
      isAnonymous: false,
      disableNotification: true,
    });
    expect(poll.pollId).toMatch(/^poll-/);
    expect(im.isKnownOwnMessage('-1001', poll.messageId)).toBe(true);
  });
});
