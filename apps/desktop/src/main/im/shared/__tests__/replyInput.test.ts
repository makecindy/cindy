import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ input: null as null | { agentMeta: string | null }, where: vi.fn() }));
vi.mock('drizzle-orm', () => ({
  eq: (column: unknown, value: unknown) => [column, value],
  and: (...conditions: unknown[]) => conditions,
  isNull: (column: unknown) => [column, null],
}));
vi.mock('../../../localDb/schema', () => ({
  messages: { sessionId: 'inputSession', clientId: 'inputClient', role: 'inputRole', rewindAt: 'rewindAt', agentMeta: 'agentMeta' },
}));
vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => ({ drizzle: { select: () => ({ from: () => ({ where: (condition: unknown) => {
    mocks.where(condition);
    return { limit: async () => (mocks.input ? [mocks.input] : []) };
  } }) }) } }),
}));
import { activateImAccountBoundary, deactivateImAccountBoundary, ImAccountScopeClosedError } from '../../accountBoundary';
import { readChannelReplyInput, verifiedReplyInput } from '../replyInput';

beforeEach(() => {
  vi.clearAllMocks();
  activateImAccountBoundary();
  mocks.input = null;
});

describe('verified reply input', () => {
  it('keeps a request whose message still carries a channel source', async () => {
    const request = { sessionId: 'task', clientId: 'feishu-input' };
    mocks.input = { agentMeta: JSON.stringify({ imSource: { im: 'feishu' } }) };
    expect(await verifiedReplyInput(request)).toBe(request);
    expect(mocks.where).toHaveBeenCalledWith([['inputSession', 'task'], ['inputClient', 'feishu-input'],
      ['inputRole', 'user'], ['rewindAt', null]]);
    mocks.input = { agentMeta: JSON.stringify({ imSource: { im: 'wecom' } }) };
    expect(await verifiedReplyInput(request)).toBe(request);
    mocks.input = { agentMeta: JSON.stringify({ imSource: { im: 'telegram' } }) };
    expect(await verifiedReplyInput(request)).toBe(request);
  });

  it('drops requests that never came from a channel', async () => {
    const request = { sessionId: 'task', clientId: 'question-reply:answered:x' };
    mocks.input = { agentMeta: JSON.stringify({ sourceDevice: { platform: 'mobile' } }) };
    expect(await verifiedReplyInput(request)).toBeUndefined();
    mocks.input = { agentMeta: null };
    expect(await verifiedReplyInput(request)).toBeUndefined();
    expect(await verifiedReplyInput(undefined)).toBeUndefined();
  });

  it('drops an input that disappeared instead of failing the caller', async () => {
    expect(await verifiedReplyInput({ sessionId: 'task', clientId: 'rewound' })).toBeUndefined();
  });

  it('does not mask a closed account scope', async () => {
    deactivateImAccountBoundary();
    await expect(verifiedReplyInput({ sessionId: 'task', clientId: 'input' }))
      .rejects.toThrow(ImAccountScopeClosedError);
  });
});

describe('readChannelReplyInput', () => {
  it('returns stored telegram, wecom, feishu, and lark sources and ignores unsupported channels', async () => {
    const telegramSource = {
      im: 'telegram',
      telegramDirectReply: { botContextId: 'tg-bot-1', companionId: 'bot-mimi', userId: '4242' },
    };
    mocks.input = { agentMeta: JSON.stringify({ imSource: telegramSource }) };
    expect(await readChannelReplyInput('task', 'tg-input')).toEqual(telegramSource);

    for (const im of ['wecom', 'feishu', 'lark'] as const) {
      mocks.input = { agentMeta: JSON.stringify({ imSource: { im } }) };
      expect(await readChannelReplyInput('task', `${im}-input`)).toEqual({ im });
    }

    for (const agentMeta of [null, '', '{}', JSON.stringify({ imSource: { im: 'discord' } })]) {
      mocks.input = { agentMeta };
      expect(await readChannelReplyInput('task', 'other-input')).toBeNull();
    }
  });

  it('rejects missing or rewound inputs and closed account scopes', async () => {
    mocks.input = null;
    await expect(readChannelReplyInput('task', 'rewound')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    deactivateImAccountBoundary();
    await expect(readChannelReplyInput('task', 'input')).rejects.toThrow(ImAccountScopeClosedError);
  });
});
