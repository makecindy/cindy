import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '@/lib/ccAgent.types';
import type { ChatMessage } from '@/lib/makerChatStore';

const mocks = vi.hoisted(() => ({ list: vi.fn(), session: vi.fn() }));

vi.mock('@/lib/makerTransport', () => ({ listMessagesFor: mocks.list, getSessionFor: mocks.session }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: {} }));

import {
  buildClaudeUnsentDraft,
  findClaudeHistoryOrigin,
  findClaudeUnsentTurn,
} from '../claudeSessionOwnerRecovery';

const REFUSAL = "Nothing was sent: this session can't continue on your current sign-in. To continue it here, sign in again with the account or API key it began with.";

let clock = 0;
function row(role: string, content: unknown = 'text'): Message {
  clock += 1;
  return {
    id: `row-${clock}`, clientId: `row-${clock}`, sessionId: 'task', role, content,
    toolUseId: null, agentMeta: null, createdAt: new Date(clock * 1000).toISOString(),
  } as Message;
}

function moved(from: string | null, to: string | null, patch: Record<string, unknown> = {}): Message {
  return row('agent_switch', {
    fromAgentKind: 'cc', toAgentKind: 'cc', fromProviderId: `provider-of-${from}`, toProviderId: 'anthropic',
    fromAgentDeviceId: from, toAgentDeviceId: to, nativeHistory: 'restored', resumed: true, ...patch,
  });
}

function rebuilt(agentKind?: Message['agentKind']): Message {
  return {
    ...row('assistant', ''), ...(agentKind === undefined ? {} : { agentKind }),
    agentMeta: { contextRebuild: { reason: 'context-overflow', handoff: 'summary' } } as Message['agentMeta'],
  };
}

function serve(oldestFirst: Message[]): void {
  const newestFirst = [...oldestFirst].reverse();
  mocks.list.mockImplementation(async (_sessionId: string, opts: { limit: number; before?: string }) => {
    const start = opts.before ? newestFirst.findIndex((item) => item.id === opts.before) + 1 : 0;
    return newestFirst.slice(start, start + opts.limit);
  });
}

beforeEach(() => {
  clock = 0;
  mocks.list.mockReset();
  mocks.session.mockReset().mockResolvedValue({ sdkSessionId: null });
});

describe('findClaudeHistoryOrigin', () => {
  it('returns the computer where the Claude history began after several moves', async () => {
    serve([row('user'), row('assistant'), moved('mini', 'studio'), row('user'), row('assistant'), moved('studio', 'office'), row('user')]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toEqual({
      agentDeviceId: 'mini', providerId: 'provider-of-mini',
    });
  });

  it('keeps the default connection that the original computer used', async () => {
    serve([row('user'), row('assistant'), moved('mini', 'office', { fromProviderId: null, toProviderId: 'office-only' }), row('user')]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toEqual({ agentDeviceId: 'mini', providerId: null });
  });

  it('returns the computer that hosts the task when the history began there', async () => {
    serve([row('user'), row('assistant'), moved(null, 'office'), row('user')]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toMatchObject({ agentDeviceId: null });
  });

  it.each([
    ['a move that started a new Claude session', () => moved('laptop', 'studio', { nativeHistory: 'fallback', resumed: false })],
    ['an engine change that started a new Claude session', () => row('agent_switch', { fromAgentKind: 'codex', toAgentKind: 'cc', resumed: false, fromAgentDeviceId: 'studio' })],
  ])('starts over at %s', async (_name, restart) => {
    serve([row('user'), row('assistant'), moved('mini', 'studio'), restart(), row('user'), row('assistant'), moved('studio', 'office')]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toMatchObject({ agentDeviceId: 'studio' });
  });

  it.each([['cc' as const], [null], [undefined]])('starts over where Claude was rebuilt into a new session: %s', async (agentKind) => {
    serve([row('assistant'), moved('mini', 'studio'), row('user'), rebuilt(agentKind), row('assistant'), moved('studio', 'office'), row('user')]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toMatchObject({ agentDeviceId: 'studio' });
  });

  it('offers no computer when Claude was rebuilt on the computer in use', async () => {
    serve([row('assistant'), moved('mini', 'office'), row('user'), rebuilt('cc'), row('assistant')]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toBeNull();
  });

  it('keeps looking when another engine was rebuilt', async () => {
    serve([
      row('assistant'), moved('mini', 'office'), row('assistant'),
      row('agent_switch', { fromAgentKind: 'cc', toAgentKind: 'codex', fromAgentDeviceId: 'office' }),
      rebuilt('codex'),
      row('agent_switch', { fromAgentKind: 'codex', toAgentKind: 'cc', fromAgentDeviceId: 'office', resumed: true }),
    ]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toMatchObject({ agentDeviceId: 'mini' });
  });

  describe('with the Claude session that each move carried', () => {
    const first = () => moved('mini', 'studio', { fromSdkSessionId: 'on-mini', toSdkSessionId: 'on-studio' });
    const second = (fromSdkSessionId: string) =>
      moved('studio', 'office', { fromSdkSessionId, toSdkSessionId: 'on-office' });

    it('follows the same session through every move', async () => {
      mocks.session.mockResolvedValue({ sdkSessionId: 'on-office' });
      serve([row('assistant'), first(), row('user'), row('assistant'), second('on-studio'), row('user')]);
      await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toMatchObject({ agentDeviceId: 'mini' });
    });

    it('starts over where a new session replaced the moved one without a visible card', async () => {
      mocks.session.mockResolvedValue({ sdkSessionId: 'on-office' });
      serve([row('assistant'), first(), row('user'), row('assistant'), second('after-a-deleted-message'), row('user')]);
      await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toMatchObject({ agentDeviceId: 'studio' });
    });

    it('keeps the carried session across history pages', async () => {
      mocks.session.mockResolvedValue({ sdkSessionId: 'on-office' });
      serve([row('assistant'), first(), ...Array.from({ length: 150 }, () => row('assistant')), second('after-a-deleted-message')]);
      await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toMatchObject({ agentDeviceId: 'studio' });
    });

    it('offers no computer when a new session replaced it on the computer in use', async () => {
      mocks.session.mockResolvedValue({ sdkSessionId: 'after-a-deleted-message' });
      serve([row('assistant'), first(), row('user')]);
      await expect(findClaudeHistoryOrigin('task', 'studio')).resolves.toBeNull();
    });

    it('still finds the computer when the task cannot be read again', async () => {
      mocks.session.mockRejectedValue(new Error('offline'));
      serve([row('assistant'), first(), row('user')]);
      await expect(findClaudeHistoryOrigin('task', 'studio')).resolves.toMatchObject({ agentDeviceId: 'mini' });
    });
  });

  it('reads past model-only changes and a Claude session resumed after another engine', async () => {
    serve([
      row('assistant'), moved('mini', 'office'), row('assistant'),
      row('agent_switch', { fromAgentKind: 'cc', toAgentKind: 'cc', modelOnly: true }),
      row('agent_switch', { fromAgentKind: 'cc', toAgentKind: 'codex', fromAgentDeviceId: 'office' }),
      row('agent_switch', { fromAgentKind: 'codex', toAgentKind: 'cc', fromAgentDeviceId: 'office', resumed: true }),
    ]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toMatchObject({ agentDeviceId: 'mini' });
  });

  it('ignores moves copied from the task this one was forked from', async () => {
    const copied = [row('assistant'), moved('mini', 'office'), row('user'), row('assistant')];
    const startedAtMs = clock * 1000 + 1;
    serve([...copied, row('user')]);
    await expect(findClaudeHistoryOrigin('task', 'office', startedAtMs)).resolves.toBeNull();
  });

  it('finds an origin that is several pages back', async () => {
    serve([row('assistant'), moved('mini', 'office'), ...Array.from({ length: 250 }, () => row('assistant'))]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toMatchObject({ agentDeviceId: 'mini' });
    expect(mocks.list).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['the history never moved', [row('user'), row('assistant')]],
    ['the history already came back', [moved('office', 'mini'), moved('mini', 'office')]],
    ['an old record does not name the source computer', [moved('mini', 'office', { fromAgentDeviceId: undefined })]],
  ])('offers no computer when %s', async (_name, rows) => {
    serve(rows);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toBeNull();
  });

  it('offers no computer when the beginning of the history is out of reach', async () => {
    mocks.list.mockImplementation(async () => [moved('mini', 'office')]);
    await expect(findClaudeHistoryOrigin('task', 'office')).resolves.toBeNull();
  });
});

const chat = (clientId: string, role: ChatMessage['role'], content = clientId, patch: Partial<ChatMessage> = {}): ChatMessage =>
  ({ clientId, role, content, ...patch });
const refused = (clientId: string) => chat(clientId, 'error', REFUSAL);
const switched = (clientId: string, systemCardData: Record<string, unknown> = {}) =>
  chat(clientId, 'assistant', '', { systemCardType: 'agent-switch', systemCardData });

describe('findClaudeUnsentTurn', () => {
  it('collects every message refused since the last reply and starts the copy before the first one', () => {
    const turn = findClaudeUnsentTurn([
      chat('u1', 'user'), chat('a1', 'assistant'),
      chat('switch', 'assistant', '', { systemCardType: 'agent-switch' }),
      chat('u2', 'user'), refused('e2'),
      chat('auto', 'user', '', { isSyntheticTrigger: true }), refused('e3'),
      chat('u3', 'user'),
    ]);
    expect(turn?.messageClientId).toBe('u2');
    expect(turn?.unsent.map((message) => message.clientId)).toEqual(['u2', 'u3']);
  });

  it('copies from the last reply when only an automatic continuation was refused', () => {
    const turn = findClaudeUnsentTurn([
      chat('u1', 'user'), chat('a1', 'assistant'), chat('auto', 'user', '', { isSyntheticTrigger: true }), refused('e1'),
    ]);
    expect(turn).toEqual({ messageClientId: 'a1', unsent: [] });
  });

  it('starts the copy on the current computer when only an automatic continuation was refused after a move', () => {
    const turn = findClaudeUnsentTurn([
      chat('u1', 'user'), chat('a1', 'assistant'), switched('s1'),
      chat('auto', 'user', '', { isSyntheticTrigger: true, systemCardType: 'auto-resume' }), refused('e1'),
      chat('auto2', 'user', '', { isSyntheticTrigger: true }), refused('e2'),
    ]);
    expect(turn).toEqual({ messageClientId: 'auto', unsent: [] });
  });

  it('starts the copy on the current computer and keeps every unsent message after several moves', () => {
    const turn = findClaudeUnsentTurn([
      chat('a1', 'assistant'), switched('s1'), chat('u2', 'user'), refused('e2'),
      switched('s2'), chat('u3', 'user'), refused('e3'), chat('u4', 'user'), refused('e4'),
    ]);
    expect(turn?.messageClientId).toBe('u3');
    expect(turn?.unsent.map((message) => message.clientId)).toEqual(['u2', 'u3', 'u4']);
  });

  it('does not count a model change on the same computer as a move', () => {
    const turn = findClaudeUnsentTurn([
      chat('a1', 'assistant'), chat('u2', 'user'), refused('e2'),
      switched('model', { dispatchModelBoundary: true }), chat('u3', 'user'), refused('e3'),
    ]);
    expect(turn?.messageClientId).toBe('u2');
  });

  it('does not treat a message that failed for another reason as unsent', () => {
    const turn = findClaudeUnsentTurn([
      chat('a1', 'assistant'), chat('u1', 'user'), chat('e1', 'error', 'API Error: 500'), chat('u2', 'user'), refused('e2'),
    ]);
    expect(turn?.unsent.map((message) => message.clientId)).toEqual(['u2']);
  });

  it.each([
    ['no reply came before it', [chat('u1', 'user'), refused('e1')]],
    ['nothing was sent since the latest move', [chat('a1', 'assistant'), switched('s1'), chat('u1', 'user'), refused('e1'), switched('s2')]],
    ['it is still being saved', [chat('a1', 'assistant'), chat('u1', 'user', 'u1', { isPendingPersist: true })]],
  ])('offers no copy when %s', (_name, messages) => {
    expect(findClaudeUnsentTurn(messages)).toBeNull();
  });
});

describe('buildClaudeUnsentDraft', () => {
  it('keeps the text in order together with the attachments', () => {
    const draft = buildClaudeUnsentDraft([
      chat('u1', 'user', 'first\nline two'),
      chat('u2', 'user', 'second', { files: [{ name: 'notes.txt', path: '/work/notes.txt' }] }),
    ]);
    const text = JSON.stringify(draft.document);
    expect(text.indexOf('first')).toBeLessThan(text.indexOf('second'));
    expect(text).toContain('line two');
    expect(draft.attachments).toMatchObject([{ name: 'notes.txt', path: '/work/notes.txt' }]);
    expect(draft.attachments[0]).not.toHaveProperty('sourceDeviceId');
  });

  it('remembers which computer holds the attachments, except for a message that never left this one', () => {
    const files = [{ name: 'notes.txt', path: '/work/notes.txt' }];
    const { attachments } = buildClaudeUnsentDraft([
      chat('u1', 'user', 'sent', { files }),
      chat('u2', 'user', 'held back', { files, blockedByGhost: { ghostId: 'plugin' } as never }),
    ], () => 'computer-b');
    expect(attachments.map((file) => file.sourceDeviceId)).toEqual(['computer-b', undefined]);
  });

  it('restores quoted messages and pasted text from every unsent message', () => {
    const href = (id: string) => `cindy://session/source-task?message=${id}`;
    const quoting = (clientId: string, before: string, text: string) => chat(clientId, 'user', `${before}${href(clientId)} please`, {
      agentReferences: [{
        kind: 'message', start: before.length, end: before.length + href(clientId).length, href: href(clientId),
        sessionId: 'source-task', messageClientId: clientId, text,
      }],
    });
    const { document } = buildClaudeUnsentDraft([
      quoting('one', 'check ', 'first quoted reply'),
      quoting('two', 'and also ', 'second quoted reply'),
      chat('three', 'user', 'log: a\nb', { pastedTextRanges: [{ start: 5, end: 8, display: '[Pasted text]' }] }),
    ]);
    const nodes = document!.content!.flatMap((block) => block.content ?? []);
    expect(nodes.filter((node) => node.type === 'mentionChip').map((node) => node.attrs)).toEqual([
      expect.objectContaining({ kind: 'session', path: href('one'), agentText: 'first quoted reply' }),
      expect.objectContaining({ kind: 'session', path: href('two'), agentText: 'second quoted reply' }),
    ]);
    expect(nodes.filter((node) => node.type === 'text').map((node) => node.text)).toEqual(['check ', ' please', 'and also ', ' please', 'log: ']);
    expect(nodes.at(-1)).toEqual({ type: 'pastedTextChip', attrs: { text: 'a\nb', display: '[Pasted text]' } });
  });

  it('leaves the input box empty when nothing is waiting to be sent', () => {
    expect(buildClaudeUnsentDraft([])).toEqual({ document: null, attachments: [] });
  });
});
