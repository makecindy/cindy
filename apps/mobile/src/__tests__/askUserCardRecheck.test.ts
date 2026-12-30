import { describe, expect, it, vi } from 'vitest';
import { HistoryViewController, HistoryViewHandoff, projectHistoryView } from '@cindy/maker-shared/message-window';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import { invalidateMobileAuthOwnerForSwitch } from '../auth/authOwnerGeneration';
import { recheckAskUserCards, uncertainAskUserCardClientIds } from '../session/askUserCardRecheck';
import { buildMobileSessionRenderWindow } from '../session/mobileHistoryRender';
import { remoteSessionStore } from '../session/remoteSessionStore';
import type { RemoteMessage } from '../session/types';

const sessionId = 's-cold-cache-card';
const at = (second: number) => new Date(Date.parse('2026-12-28T00:00:00Z') + second * 1000).toISOString();
const message = (clientId: string, role: RemoteMessage['role'], content: unknown, second: number): RemoteMessage => ({
  id: clientId, clientId, sessionId, role, content, toolUseId: null, createdAt: at(second), agentMeta: null,
});
const card = (index: number, status: 'pending' | 'answered') => message(`ask-cold-${index}`, 'ask_user', {
  requestId: `async-question:cold:${index}`, delivery: 'async',
  questions: [{ id: `q${index}`, question: `第 ${index} 题选哪个？`, options: [{ label: `选项${index}` }] }],
  status, answers: status === 'answered' ? { [`q${index}`]: `选项${index}` } : null,
}, 10 + index);
const answerReply = (index: number) => message(`${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}async-question:cold:${index}:d${index}`,
  'user', `> 第 ${index} 题选哪个？\n\n选项${index}`, 800 + index);

async function coldStartFromCache({ cards = [0], replies = [] as number[] } = {}) {
  const newest = [...replies.map(answerReply), message('a-late', 'assistant', '后续工作已完成', 900)];
  const view = new HistoryViewController<RemoteMessage>({
    refreshOnResume: false, publishLatestBeforeGap: true, maxGapPages: 4, fallbackOnGapError: true,
    page: async (before) => {
      if (before) return new Promise(() => {});
      return { version: 1, items: projectHistoryView(newest, false), hasMore: true, nextCursor: 'a-late' };
    },
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined,
  });
  await view.restoreCachedView(async () => ({ ...view.getSnapshot(), ready: true, readReceipt: undefined,
    items: projectHistoryView([message('u1', 'user', '帮我合并', 0), ...cards.map((index) => card(index, 'pending'))], false),
    hasMore: true, nextCursor: 'u1' }));
  remoteSessionStore.setPendingInteractions(sessionId, []);
  view.setActive(true);
  await view.refresh();
  const handoff = new HistoryViewHandoff<RemoteMessage>((row) => row.agentMeta?.isStreaming === true);
  const pendingQuestionIds = new Set<string>();
  const state = () => handoff.reconcile(view.getSnapshot(), remoteSessionStore.getMessages(sessionId));
  const askBodies = () => {
    const current = state();
    return buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages: current.messages, staleTail: current.tail,
        pendingHandoff: current.pending, pendingQuestionIds, streaming: false, sessionId },
      raw: { cacheKey: 'test', messages: current.messages, options: { sessionId, pendingQuestionIds } },
    }).items.filter((item) => item.type === 'message' && item.message.kind === 'ask_user')
      .map((item) => item.type === 'message' ? item.message.body : '');
  };
  const uncertain = () => uncertainAskUserCardClientIds(state().messages, pendingQuestionIds);
  return { view, askBodies, uncertain };
}

const merge = () => vi.fn((rows: RemoteMessage[]) => remoteSessionStore.mergeMessages(sessionId, rows));

describe('ask_user card recheck', () => {
  it('rereads a cached pending card after a cold start and shows the answer the desktop already saved', async () => {
    remoteSessionStore.clear();
    const { view, askBodies, uncertain } = await coldStartFromCache();
    try {
      expect(askBodies()).toEqual(['Q: 第 0 题选哪个？\nUnanswered']);
      const around = vi.fn(async () => [message('u1', 'user', '帮我合并', 0), card(0, 'answered')]);
      await recheckAskUserCards({ sessionId, clientIds: uncertain(), around, merge: merge() });
      expect(around).toHaveBeenCalledTimes(1);
      expect(around).toHaveBeenCalledWith(sessionId, 'ask-cold-0', { radius: 0 });
      expect(askBodies()).toEqual(['Q: 第 0 题选哪个？\nA: 选项0']);
      expect(uncertain()).toEqual([]);
      view.setActive(true);
      await view.refresh();
      expect(askBodies()).toEqual(['Q: 第 0 题选哪个？\nA: 选项0']);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });

  it.each([
    ['still pending on the desktop', async () => [card(0, 'pending')]],
    ['unreachable', async () => { throw new Error('[DEVICE_OFFLINE]'); }],
  ] as const)('keeps a card without an answer reply unanswered when the reread finds it %s', async (_label, read) => {
    remoteSessionStore.clear();
    const { view, askBodies, uncertain } = await coldStartFromCache();
    try {
      const write = merge();
      await recheckAskUserCards({ sessionId, clientIds: uncertain(), around: vi.fn(read), merge: write });
      expect(write).not.toHaveBeenCalled();
      expect(askBodies()).toEqual(['Q: 第 0 题选哪个？\nUnanswered']);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });

  it('never shows a card with a local answer reply as unanswered, before the reread, offline, or after it', async () => {
    remoteSessionStore.clear();
    const { view, askBodies, uncertain } = await coldStartFromCache({ replies: [0] });
    try {
      expect(askBodies()).toEqual([]);
      expect(uncertain()).toEqual(['ask-cold-0']);
      await recheckAskUserCards({ sessionId, clientIds: uncertain(),
        around: vi.fn(async () => { throw new Error('[DEVICE_OFFLINE]'); }), merge: merge() });
      expect(askBodies()).toEqual([]);
      await recheckAskUserCards({ sessionId, clientIds: uncertain(), around: vi.fn(async () => [card(0, 'answered')]), merge: merge() });
      expect(askBodies()).toEqual(['Q: 第 0 题选哪个？\nA: 选项0']);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });

  it('applies an answer reply only to its own question in a multi-question group', async () => {
    remoteSessionStore.clear();
    const { view, askBodies, uncertain } = await coldStartFromCache({ cards: [0, 1], replies: [0] });
    try {
      expect(askBodies()).toEqual(['Q: 第 1 题选哪个？\nUnanswered']);
      expect(uncertain()).toEqual(['ask-cold-0', 'ask-cold-1']);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });

  it('does not bring a card back when the conversation is cleared while its reread is in flight', async () => {
    remoteSessionStore.clear();
    const session = { id: sessionId, title: 'Cleared task', status: 'active', updatedAt: at(0) };
    remoteSessionStore.upsertDeviceSession('pc', 'PC', session as never);
    const write = vi.fn();
    try {
      await recheckAskUserCards({ sessionId, clientIds: ['ask-cold-0'], merge: write, around: vi.fn(async () => {
        remoteSessionStore.upsertDeviceSession('pc', 'PC', { ...session, clearedAt: at(500), updatedAt: at(500) } as never);
        return [card(0, 'answered')];
      }) });
      expect(write).not.toHaveBeenCalled();
      const afterClear = { ...card(0, 'answered'), createdAt: at(600) };
      await recheckAskUserCards({ sessionId, clientIds: ['ask-cold-0'], merge: write, around: vi.fn(async () => [afterClear]) });
      expect(write).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ clientId: 'ask-cold-0', createdAt: at(600) })]);
    } finally {
      remoteSessionStore.clear();
    }
  });

  it('drops a reread that returns after the account switched', async () => {
    remoteSessionStore.clear();
    const { view, askBodies } = await coldStartFromCache();
    try {
      const write = merge();
      await recheckAskUserCards({ sessionId, clientIds: ['ask-cold-0'], merge: write, around: vi.fn(async () => {
        invalidateMobileAuthOwnerForSwitch();
        return [card(0, 'answered')];
      }) });
      expect(write).not.toHaveBeenCalled();
      expect(askBodies()).toEqual(['Q: 第 0 题选哪个？\nUnanswered']);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });
});
