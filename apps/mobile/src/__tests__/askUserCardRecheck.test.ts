import { describe, expect, it, vi } from 'vitest';
import { HistoryViewController, HistoryViewHandoff, projectHistoryView } from '@cindy/maker-shared/message-window';
import { recheckAskUserCards, uncertainAskUserCardClientIds } from '../session/askUserCardRecheck';
import { buildMobileSessionRenderWindow } from '../session/mobileHistoryRender';
import { remoteSessionStore } from '../session/remoteSessionStore';
import type { RemoteMessage } from '../session/types';

const sessionId = 's-cold-cache-card';
const requestId = 'async-question:cold:0';
const persistId = 'ask-cold-card';
const questions = [{ id: 'q1', question: '合并到哪个分支？', options: [{ label: 'main' }] }];
const at = (second: number) => new Date(Date.parse('2026-12-28T00:00:00Z') + second * 1000).toISOString();
const message = (clientId: string, role: RemoteMessage['role'], content: unknown, second: number): RemoteMessage => ({
  id: clientId, clientId, sessionId, role, content, toolUseId: null, createdAt: at(second), agentMeta: null,
});
const card = (status: 'pending' | 'answered') => message(persistId, 'ask_user', {
  requestId, delivery: 'async', questions, status, answers: status === 'answered' ? { q1: 'main' } : null,
}, 10);

async function coldStartFromCache() {
  const view = new HistoryViewController<RemoteMessage>({
    refreshOnResume: false, publishLatestBeforeGap: true, maxGapPages: 4, fallbackOnGapError: true,
    page: async (before) => {
      if (before) return new Promise(() => {});
      return { version: 1, items: projectHistoryView([message('a-late', 'assistant', '后续工作已完成', 900)], false), hasMore: true, nextCursor: 'a-late' };
    },
    details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined,
  });
  await view.restoreCachedView(async () => ({ ...view.getSnapshot(), ready: true, readReceipt: undefined,
    items: projectHistoryView([message('u1', 'user', '帮我合并', 0), card('pending')], false), hasMore: true, nextCursor: 'u1' }));
  remoteSessionStore.setPendingInteractions(sessionId, []);
  view.setActive(true);
  await view.refresh();
  const handoff = new HistoryViewHandoff<RemoteMessage>((row) => row.agentMeta?.isStreaming === true);
  const render = () => {
    const snapshot = view.getSnapshot();
    const state = handoff.reconcile(snapshot, remoteSessionStore.getMessages(sessionId));
    const pendingQuestionIds = new Set<string>();
    return buildMobileSessionRenderWindow({
      history: { view, snapshot, messages: state.messages, staleTail: state.tail, pendingHandoff: state.pending,
        pendingQuestionIds, streaming: false, sessionId },
      raw: { cacheKey: 'test', messages: state.messages, options: { sessionId, pendingQuestionIds } },
    }).items;
  };
  const askBodies = () => render().filter((item) => item.type === 'message' && item.message.kind === 'ask_user')
    .map((item) => item.type === 'message' ? item.message.body : '');
  return { view, render, askBodies };
}

describe('ask_user card recheck', () => {
  it('rereads a cached pending card after a cold start and shows the answer the desktop already saved', async () => {
    remoteSessionStore.clear();
    const { view, render, askBodies } = await coldStartFromCache();
    try {
      expect(askBodies()).toEqual(['Q: 合并到哪个分支？\nUnanswered']);
      const around = vi.fn(async () => [message('u1', 'user', '帮我合并', 0), card('answered')]);
      await recheckAskUserCards({ sessionId, clientIds: uncertainAskUserCardClientIds(render()), around,
        merge: (rows) => remoteSessionStore.mergeMessages(sessionId, rows) });
      expect(around).toHaveBeenCalledTimes(1);
      expect(around).toHaveBeenCalledWith(sessionId, persistId, { radius: 0 });
      expect(askBodies()).toEqual(['Q: 合并到哪个分支？\nA: main']);
      expect(uncertainAskUserCardClientIds(render())).toEqual([]);
      view.setActive(true);
      await view.refresh();
      expect(askBodies()).toEqual(['Q: 合并到哪个分支？\nA: main']);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });

  it.each([
    ['still pending on the desktop', async () => [card('pending')]],
    ['unreachable', async () => { throw new Error('[DEVICE_OFFLINE]'); }],
  ] as const)('keeps a card unanswered when the reread finds it %s', async (_label, read) => {
    remoteSessionStore.clear();
    const { view, render, askBodies } = await coldStartFromCache();
    try {
      const merge = vi.fn((rows: RemoteMessage[]) => remoteSessionStore.mergeMessages(sessionId, rows));
      await recheckAskUserCards({ sessionId, clientIds: uncertainAskUserCardClientIds(render()), around: vi.fn(read), merge });
      expect(merge).not.toHaveBeenCalled();
      expect(askBodies()).toEqual(['Q: 合并到哪个分支？\nUnanswered']);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });
});
