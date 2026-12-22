import { beforeAll, describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';
import {
  buildMobileMessageControlItems,
  buildMobileMessageCopyText,
  copyMessageText,
  formatMessageAbsoluteTime,
  formatMessageRelativeTime,
  formatMessageTurnCost,
  formatMessageTurnTokens,
  mobileMessageShowsActionBar,
} from '@/session/messageActions';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import type { RemoteMoney, RemoteMoneyCurrency } from '@/session/remoteMoney';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

function money(
  amount: number,
  currency: RemoteMoneyCurrency = 'USD',
  estimate = false,
): RemoteMoney {
  return {
    amount,
    currency,
    approximate: estimate,
    kind: estimate ? 'value-estimate' : 'actual-cost',
  };
}

describe('messageActions', () => {
  it('builds completed-message controls in stable desktop-compatible order', () => {
    expect(buildMobileMessageControlItems({
      canCopy: true,
      canFork: true,
      canRewind: true,
      isStreaming: false,
    })).toEqual(['copy', 'rewind', 'fork']);

    expect(buildMobileMessageControlItems({
      canCopy: true,
      canFork: true,
      canRewind: true,
      isStreaming: true,
    })).toEqual([]);
  });

  it('hangs the completed action bar only on real turn-final utterances', () => {
    const base = {
      role: 'assistant' as const,
      hasSystemCard: false,
      isStreamingAssistant: false,
      isTurnFinalAssistant: false,
    };

    expect(mobileMessageShowsActionBar({ ...base, role: 'user', kind: 'user' })).toBe(true);
    expect(mobileMessageShowsActionBar({
      ...base,
      kind: 'assistant',
      isTurnFinalAssistant: true,
    })).toBe(true);

    expect(mobileMessageShowsActionBar({ ...base, kind: 'assistant' })).toBe(false);
    expect(mobileMessageShowsActionBar({
      ...base,
      kind: 'assistant',
      isStreamingAssistant: true,
      isTurnFinalAssistant: true,
    })).toBe(false);

    expect(mobileMessageShowsActionBar({ ...base, role: 'system', hasSystemCard: true, kind: 'system' })).toBe(false);
    expect(mobileMessageShowsActionBar({
      ...base,
      hasSystemCard: true,
      kind: 'assistant',
      isTurnFinalAssistant: true,
    })).toBe(false);
    expect(mobileMessageShowsActionBar({ ...base, role: 'user', hasSystemCard: true, kind: 'user' })).toBe(false);
  });

  it('omits completed-message actions on error notices, matching desktop', () => {
    expect(mobileMessageShowsActionBar({
      kind: 'system',
      role: 'error',
      hasSystemCard: false,
      isStreamingAssistant: false,
      isTurnFinalAssistant: false,
    })).toBe(false);
  });

  it('projects confirmed Pi runtime /skill: aliases when copying a user message', () => {
    expect(buildMobileMessageCopyText(normalizedMessage({
      body: '/skill:git follow-up review',
      slashCommandRanges: [{ start: 0, end: 10 }],
    }))).toBe('/git follow-up review');
    expect(buildMobileMessageCopyText(normalizedMessage({
      body: '/skill:git is just prose here',
    }))).toBe('/skill:git is just prose here');
    const quoted = [
      '> <!-- cindy-composer-quote -->',
      '> quoted',
      '',
      '/skill:git follow-up review',
    ].join('\n');
    expect(buildMobileMessageCopyText(normalizedMessage({
      body: quoted,
      quotesEncoded: true,
      slashCommandRanges: [
        { start: quoted.indexOf('/skill:git'), end: quoted.indexOf('/skill:git') + 10 },
      ],
    }))).toBe(['> quoted', '', '/git follow-up review'].join('\n'));
  });

  it('builds desktop-compatible copy text with attachment names', () => {
    expect(buildMobileMessageCopyText(normalizedMessage({
      body: 'Please inspect this.',
      attachments: [
        { kind: 'file', name: 'app.ts', path: '/repo/app.ts', previewable: false },
        { kind: 'image', name: 'screen.png', uri: 'file://screen.png', previewable: true },
      ],
    }))).toBe('Please inspect this.\n\n附件：app.ts, screen.png');
  });

  it('includes secondary body when copying structured messages', () => {
    expect(buildMobileMessageCopyText(normalizedMessage({
      body: 'Tool input',
      secondaryBody: 'Tool output',
    }))).toBe('Tool input\n\nTool output');
  });

  it('appends secondary text and attachment names outside the visible rich reply projection', async () => {
    const body = '  {"op":"append","id":"unknown","text":"截断但可见的文字\r\n';
    const message = normalizedMessage({
      role: 'assistant',
      kind: 'assistant',
      body: '```cindy-ui\r\n' + body,
      secondaryBody: '可见的补充内容',
      attachments: [{ kind: 'file', name: 'synthetic.txt', path: '/sample/synthetic.txt', previewable: false }],
    });
    expect(buildMobileMessageCopyText(message)).toBe(message.body + '\n\n可见的补充内容\n\n附件：synthetic.txt');
    let clipboard = '';
    const status = await copyMessageText(buildMobileMessageCopyText(message, body), async value => {
      clipboard = value;
    });
    expect(status).toBe('copied');
    expect(clipboard).toBe(body + '\n\n可见的补充内容\n\n附件：synthetic.txt');
  });

  it('copies the complete body before, inside and after a table', async () => {
    const body = ['Before', '', '| A | B |', '| --- | --- |', '| 1 | 2 |', '| 3 | 4 |', '', 'After'].join('\n');
    let clipboard = '';
    const status = await copyMessageText(buildMobileMessageCopyText(normalizedMessage({ body })), async value => {
      clipboard = value;
    });
    expect(status).toBe('copied');
    expect(clipboard).toBe(body);
  });

  it('keeps copied quote Markdown readable without exposing private marker lines', () => {
    expect(buildMobileMessageCopyText(normalizedMessage({
      body: [
        '> <!-- cindy-composer-quote -->',
        '> first quote',
        '',
        'first reply',
        '',
        '> <!-- cindy-composer-quote -->',
        '> second quote',
        '',
        'second reply',
      ].join('\n'),
      quotesEncoded: true,
    }))).toBe([
      '> first quote',
      '',
      'first reply',
      '',
      '> second quote',
      '',
      'second reply',
    ].join('\n'));

    const handwritten = '> <!-- cindy-composer-quote -->\n> handwritten';
    expect(buildMobileMessageCopyText(normalizedMessage({
      body: handwritten,
      quotesEncoded: false,
    }))).toBe(handwritten);
  });

  it('returns explicit copy statuses', async () => {
    await expect(copyMessageText('  ')).resolves.toBe('empty');
    await expect(copyMessageText('hello', async () => undefined)).resolves.toBe('copied');
    await expect(copyMessageText('hello', async () => {
      throw new Error('denied');
    })).resolves.toBe('failed');
  });

  it('formats relative and absolute message times', () => {
    const now = new Date('2026-06-16T12:00:00.000Z').getTime();
    expect(formatMessageRelativeTime('2026-06-16T11:59:31.000Z', now)).toBe('刚刚');
    expect(formatMessageRelativeTime('2026-06-16T11:42:00.000Z', now)).toBe('18 分钟前');
    expect(formatMessageRelativeTime('2026-06-16T09:00:00.000Z', now)).toBe('3 小时前');
    expect(formatMessageRelativeTime('2026-06-15T09:00:00.000Z', now)).toContain('06-15');
    expect(formatMessageAbsoluteTime('2026-06-16T09:00:05.000Z')).toContain('2026-06-16');
  });

  it('formats relative message times in English when the app language is English', async () => {
    const now = new Date('2026-06-16T12:00:00.000Z').getTime();
    await i18n.changeLanguage('en');
    try {
      expect(formatMessageRelativeTime('2026-06-16T11:59:31.000Z', now)).toBe('Just now');
      expect(formatMessageRelativeTime('2026-06-16T11:42:00.000Z', now)).toBe('18 min ago');
      expect(formatMessageRelativeTime('2026-06-16T09:00:00.000Z', now)).toBe('3 h ago');
    } finally {
      await i18n.changeLanguage('zh-CN');
    }
  });

  it('formats per-turn cost like the desktop action bar', () => {
    expect(formatMessageTurnCost(money(12.34))).toBe('$12');
    expect(formatMessageTurnCost(money(0.034))).toBe('$0.03');
    expect(formatMessageTurnCost(money(0.0034))).toBe('$0.003');
    expect(formatMessageTurnCost(money(0.0004))).toBe('<$0.001');
    expect(formatMessageTurnCost(money(0.034, 'USD', true))).toBe('价值 $0.03');
    expect(formatMessageTurnCost(money(0.034, 'CNY'))).toBe('¥0.03');
    expect(formatMessageTurnCost(money(0))).toBe('');
  });

  it('formats the per-turn token fallback like the desktop action bar', () => {
    expect(formatMessageTurnTokens(2_107_700)).toBe('2.1M tokens');
    expect(formatMessageTurnTokens(12_400)).toBe('12.4k tokens');
    expect(formatMessageTurnTokens(842)).toBe('842 tokens');
    expect(formatMessageTurnTokens(0)).toBe('');
    expect(formatMessageTurnTokens(-1)).toBe('');
    expect(formatMessageTurnTokens(undefined)).toBe('');
    expect(formatMessageTurnTokens(Number.NaN)).toBe('');
  });
});

function normalizedMessage(overrides: Partial<NormalizedRemoteMessage>): NormalizedRemoteMessage {
  return {
    key: 'm1',
    source: {
      id: 'm1',
      clientId: 'm1',
      sessionId: 's1',
      role: 'user',
      content: 'Please inspect this.',
      toolUseId: null,
      agentMeta: null,
      createdAt: '2026-06-16T12:00:00.000Z',
    },
    kind: 'user',
    role: 'user',
    label: 'user',
    body: 'Please inspect this.',
    align: 'user',
    createdAt: '2026-06-16T12:00:00.000Z',
    ...overrides,
  };
}
