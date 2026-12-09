import { describe, expect, it } from 'vitest';

import {
  botListSubtitle,
  botListSubtitleText,
  botListTimestampAt,
  formatBotListTimestamp,
  formatBotUnreadBadge,
} from '../botListDisplay';

describe('Bots list timestamp', () => {
  const now = new Date(2026, 7, 17, 14, 5, 0).getTime();

  it('shows the same relative units as the task list', () => {
    expect(formatBotListTimestamp(now, now)).toBe('now');
    expect(formatBotListTimestamp(now - 5 * 60_000, now)).toBe('5m');
    expect(formatBotListTimestamp(new Date(2026, 7, 17, 9, 7, 0).getTime(), now)).toBe('4h');
    expect(formatBotListTimestamp(new Date(2026, 7, 17, 23, 59, 0).getTime(), now)).toBe('now');
    expect(formatBotListTimestamp(now - 2 * 86_400_000, now)).toBe('2d');
    expect(formatBotListTimestamp(now - 21 * 86_400_000, now)).toBe('3w');
    expect(formatBotListTimestamp(new Date(2025, 11, 3, 8, 0, 0).getTime(), now)).toBe('8mo');
  });

  it('renders nothing when the Bot has no message yet', () => {
    expect(formatBotListTimestamp(null, now)).toBe('');
    expect(formatBotListTimestamp(undefined, now)).toBe('');
    expect(formatBotListTimestamp(0, now)).toBe('');
    expect(formatBotListTimestamp(Number.NaN, now)).toBe('');
    expect(formatBotListTimestamp(Number.MAX_VALUE, now)).toBe('');
  });
});

describe('Bots list unread badge', () => {
  it('prints the exact count up to 99 and truncates above it', () => {
    expect(formatBotUnreadBadge(1)).toBe('1');
    expect(formatBotUnreadBadge(99)).toBe('99');
    expect(formatBotUnreadBadge(100)).toBe('99+');
  });
});

describe('Bots list subtitle fallback chain', () => {
  it('prefers the latest message, collapsed to one line', () => {
    expect(
      botListSubtitle({
        lastMessagePreview: '  帮我看看  \n 这个 PR ',
        description: 'PR steward',
      }),
    ).toEqual({ kind: 'message', text: '帮我看看 这个 PR' });
  });

  it('falls back to the description, then to the start-chat prompt', () => {
    expect(botListSubtitle({ lastMessagePreview: '', description: 'PR steward' })).toEqual({
      kind: 'description',
      text: 'PR steward',
    });
    expect(botListSubtitle({ lastMessagePreview: null, description: '   ' })).toEqual({
      kind: 'placeholder',
      text: '',
    });
    expect(botListSubtitle({})).toEqual({ kind: 'placeholder', text: '' });
  });
});

describe('Bots list subtitle sources across computers', () => {
  it('reads the remote roster preview and collapses it to one line', () => {
    expect(
      botListSubtitle({ preview: '  Remote\n reply  ', description: 'Remote steward' }),
    ).toEqual({ kind: 'message', text: 'Remote reply' });
  });

  it.each([
    ['blank preview', { preview: '   ', description: '' }],
    ['blank description', { preview: '', description: ' \n\t ' }],
    ['zero-width preview', { preview: '\u200B\u200B', description: 'PR steward' }],
    ['zero-width description', { preview: '', description: '\uFEFF' }],
    ['missing preview field', { description: '' }],
    ['nothing at all', {}],
  ])('never resolves a %s to a blank line', (_label, source) => {
    const text = botListSubtitleText(source as Parameters<typeof botListSubtitleText>[0], 'Start chat');
    expect(text).not.toMatch(/^[\s\u200B-\u200D\u2060\uFEFF]*$/);
  });

  it('descends the same chain: message, description, start-chat prompt', () => {
    expect(botListSubtitleText({ preview: ' Remote reply ' }, 'Start chat')).toBe('Remote reply');
    expect(botListSubtitleText({ description: 'Delivery steward' }, 'Start chat')).toBe('Delivery steward');
    expect(botListSubtitleText({ preview: '   ', description: '   ' }, 'Start chat')).toBe('Start chat');
    expect(botListSubtitleText({ lastMessagePreview: '\u200B', description: 'Delivery steward' }, 'Start chat'))
      .toBe('Delivery steward');
  });
});

describe('botListTimestampAt', () => {
  const NOW = new Date('2026-08-24T14:30:00').getTime();
  const TWENTY_MIN_AGO = NOW - 20 * 60 * 1000;

  it('正在干活时取此刻,不是上一条消息的时刻', () => {
    expect(botListTimestampAt({ lastMessageAt: TWENTY_MIN_AGO, working: true }, NOW)).toBe(NOW);
  });

  it('活干完就落回最后一条消息的时刻,不留痕', () => {
    expect(botListTimestampAt({ lastMessageAt: TWENTY_MIN_AGO, working: false }, NOW)).toBe(
      TWENTY_MIN_AGO,
    );
  });

  it('从没说过话但正在干活的伙伴也有时间可显示', () => {
    expect(botListTimestampAt({ lastMessageAt: null, working: true }, NOW)).toBe(NOW);
  });

  it('既没说过话也没在干活时不编造时间', () => {
    expect(botListTimestampAt({ lastMessageAt: null, working: false }, NOW)).toBeNull();
    expect(botListTimestampAt({}, NOW)).toBeNull();
  });
});
