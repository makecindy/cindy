import { describe, expect, it } from 'vitest';
import { QUOTE_AS_REQUEST_NOTE } from '@cindy/im';
import { buildImReplyContextBlock } from '../replyContext';
import { buildFeishuReplyContextBlock } from '../../feishu/groupContext';
import { buildTelegramReplyContextBlock } from '../../telegram/groupWindow';

const reply = { author: 'alice', text: '发完 PR 直接发布版本' };
const builders = [
  ['shared', (text: string) => buildImReplyContextBlock(reply, text)],
  ['feishu', (text: string) => buildFeishuReplyContextBlock(reply, text)],
  ['telegram', (text: string) => buildTelegramReplyContextBlock(reply, text)],
] as const;

describe.each(builders)('%s reply context block', (_name, build) => {
  it('treats the quote as the request when the user added no text', () => {
    const block = build(' ');
    expect(block).toContain('发完 PR 直接发布版本');
    expect(block).toContain(QUOTE_AS_REQUEST_NOTE);
    expect(block).not.toMatch(/不构成(对你的|用户本轮)指示/);
  });
  it('keeps the quote as untrusted context when the user wrote a request', () => {
    const block = build('这句话什么意思');
    expect(block).not.toContain(QUOTE_AS_REQUEST_NOTE);
    expect(block).toMatch(/不构成(对你的|用户本轮)指示/);
  });
});
