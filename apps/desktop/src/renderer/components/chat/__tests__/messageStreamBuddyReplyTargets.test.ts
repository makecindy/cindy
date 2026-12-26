import { expect, it } from 'vitest';
import {
  HistoryViewHandoff,
  projectHistoryView,
  type HistoryViewSnapshot,
  type HistoryViewController,
} from '@cindy/maker-shared/message-window';
import type { ChatMessage, HistoryChatMessage } from '@/lib/makerChatStore';
import { buildMessageStreamRenderProjection, resolveBuddyReplyTargets, type RenderItem } from '../MessageStream';

const historyRow = (id: string, role: HistoryChatMessage['role'], extra: Partial<HistoryChatMessage> = {}): HistoryChatMessage =>
  ({ id, clientId: id, role, content: id, ...extra }) as HistoryChatMessage;

it.each([
  ['channel fallback', 'CHANNEL_NOT_ALLOWED'],
  ['empty history', null],
])('keeps buddy reply targets on the raw history fallback (%s)', (_label, error) => {
  const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
  const letter = historyRow('letter', 'user', {
    createdAt: '2026-12-25T10:00:00.000Z', automationOrigin: sender,
  });
  const answer = historyRow('answer', 'assistant', {
    createdAt: '2026-12-25T10:00:10.000Z', replyToClientId: 'letter', turnCompleted: true,
  });
  const live = [letter, answer];
  const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
    items: projectHistoryView([], false),
    details: new Map(),
    expanded: new Set(),
    nextCursor: null,
    hasMore: false,
    loading: false,
    ready: false,
    error,
  };
  const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
  const state = handoff.reconcile(snapshot, live);
  expect(state.pending.size).toBe(0);
  expect(state.tail.size).toBe(0);
  expect([...resolveBuddyReplyTargets(live, snapshot, state).keys()]).toEqual(['answer']);
  const rawItems: RenderItem[] = live.map((row) => ({
    type: 'message', key: `msg-${row.clientId}`, message: row as ChatMessage,
  }));
  const projection = buildMessageStreamRenderProjection({
    historyView: {} as HistoryViewController<HistoryChatMessage>,
    historySnapshot: snapshot,
    historyLiveMessages: [],
    isSessionStreaming: false,
    handoff: state,
    generatedFilesItemCache: new Map(),
    buildRaw: () => ({ items: rawItems, singleResultMap: new Map() }),
  });
  expect(projection.items.map((item) => item.key)).toEqual(['msg-letter', 'msg-answer']);
});

it('keeps cloud-only prompts when resolving buddy reply targets', () => {
  const sender = { kind: 'session' as const, senderSessionId: 'sender-1', senderSessionTitle: 'Sender task' };
  const oldLetter = historyRow('old-letter', 'user', {
    createdAt: '2026-12-25T10:00:00.000Z',
    automationOrigin: sender,
    files: [{ name: 'old.pdf', path: '/old.pdf' }],
  });
  const cloudPrompt = {
    id: 'cloud:prompt',
    clientId: 'cloud-history:prompt',
    role: 'user' as const,
    content: 'Please stop',
    createdAt: '2026-12-25T10:00:01.000Z',
  };
  const steeredLetter = historyRow('steered-letter', 'user', {
    createdAt: '2026-12-25T10:00:02.000Z',
    delivery: 'steer',
    automationOrigin: sender,
    files: [{ name: 'steer.pdf', path: '/steer.pdf' }],
  });
  const answer = historyRow('answer', 'assistant', {
    createdAt: '2026-12-25T10:00:03.000Z',
    replyToClientId: 'steered-letter',
    turnCompleted: true,
    files: [{ name: 'answer.pdf', path: '/answer.pdf' }],
  });
  const snapshotRows = [oldLetter, steeredLetter, answer];
  const live = [oldLetter, cloudPrompt, steeredLetter, answer] as HistoryChatMessage[];
  const snapshot: HistoryViewSnapshot<HistoryChatMessage> = {
    items: projectHistoryView(snapshotRows, false),
    details: new Map(),
    expanded: new Set(),
    nextCursor: null,
    hasMore: false,
    loading: false,
    ready: true,
    error: null,
  };
  const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => row.isStreaming === true);
  const state = handoff.reconcile(snapshot, live);
  expect(resolveBuddyReplyTargets(live, snapshot, state).size).toBe(0);
  const projection = buildMessageStreamRenderProjection({
    historyView: {} as HistoryViewController<HistoryChatMessage>,
    historySnapshot: snapshot,
    historyLiveMessages: live,
    isSessionStreaming: false,
    handoff: state,
    renderOptions: { botSessionId: 'bot-1', markdownImageTargetCache: new Map() },
    generatedFilesItemCache: new Map(),
    buildRaw: () => ({ items: [], singleResultMap: new Map() }),
  });
  expect(projection.items.flatMap((item) => item.type === 'message' ? [item.message.clientId] : []))
    .toEqual(['old-letter', 'cloud-history:prompt', 'steered-letter', 'answer']);
});
