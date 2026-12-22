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
import { captureAgentRequest, ownerChannelInputEvidence } from '../../../maker-ipc/forwardedRequest';
import { channelReplyRequestFor } from '../../../maker-ipc/channelTurnSignal';
import { createImUserMessagePersistence } from '../../messagePersistenceCore';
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
  it('keeps the Feishu input through delegation and a return receipt despite a newer desktop input', async () => {
    const source = { im: 'feishu', feishuDirectReply: { botContextId: 'cli_a', companionId: 'buddy', userId: 'ou_owner', bindingTag: 'private-tag' } };
    const persist = createImUserMessagePersistence({
      createMessage: async (_, row) => { mocks.input = { agentMeta: JSON.stringify(row.agentMeta) }; },
      patchMessageAgentMeta: vi.fn(), broadcastMessageAgentMetaUpdate: vi.fn(),
      enqueueDurableWrite: async (_session, _label, write) => write({}),
    });
    const saved = await persist({ sessionId: 'canonical', text: 'delegate', source, autoReviewOwnerTurn: true });
    expect(saved).not.toBeNull();
    const lane = { requesterIsOwner: true, inputClientId: saved!.clientId };
    const evidence = await ownerChannelInputEvidence(lane, async id => id === saved!.clientId ? 'delegate' : null);
    const latest = vi.fn(async () => []);
    const outbound = await captureAgentRequest('canonical', 'do work', evidence, latest, true, true, 'worker');
    const returned = await captureAgentRequest('worker', 'done', { clientId: 'worker-turn',
      delegatedRequest: outbound.autoReviewUserText.request }, latest, true, false, 'canonical');
    expect(JSON.stringify([outbound, returned])).not.toContain('private-tag');
    const request = channelReplyRequestFor(returned.autoReviewUserText);
    expect(request).toEqual({ sessionId: 'canonical', clientId: saved!.clientId });
    expect(latest).not.toHaveBeenCalled();
    expect(await readChannelReplyInput(request!.sessionId, request!.clientId)).toEqual(source);
    expect(mocks.where).toHaveBeenCalledWith(expect.arrayContaining([['inputSession', 'canonical'], ['inputClient', saved!.clientId],
      ['inputRole', 'user'], ['rewindAt', null]]));
    const local = await captureAgentRequest('canonical', 'local', { clientId: 'desktop', authoredText: 'local' }, latest, true, true, 'worker');
    expect(channelReplyRequestFor(local.autoReviewUserText)?.clientId).toBe('desktop');
  });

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
