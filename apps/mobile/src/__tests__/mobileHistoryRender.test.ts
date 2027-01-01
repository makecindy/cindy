import { describe, expect, it, vi } from 'vitest';
import { HistoryViewController, historyAfter, historyWorkSummaries, projectHistoryView, type HistoryWorkReference } from '@cindy/maker-shared/message-window';
import { buildMobileHistoryRenderItems, buildMobileSessionRenderWindow, mobileSessionHistoryBoundary } from '../session/mobileHistoryRender';
import { matchMobileTerminalError } from '../session/errorDiagnosisPrompt';
import { buildMobileMessageRenderItems, type MobileMessageRenderItem } from '../session/messageRenderModel';
import type { RemoteMessage } from '../session/types';
import { reconcileMobileMessageRenderItems } from '../session/messageRenderReconcile';
import { buildMobileStreamingRenderWindow } from '../session/messageRenderStreamingCache';
import {
  CONTINUE_AFTER_ERROR_PROMPT,
  INPUT_HANDOFF_ENDED_PREFIX,
  INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX,
  REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX,
  UI_ACTION_TRIGGER_PREFIX,
} from '@cindy/maker-shared/synthetic-trigger';
import { shouldRestoreMobileReadingPosition } from '../session/messageReadingPosition';
import { attachCompanionStartedTasks, companionConversationItems, companionProcessItems } from '../session/companionConversationPresentation';
import { insertMobileTurnChanges, type MobileTurnChanges } from '../session/mobileTurnChanges';

function row(index: number, role: RemoteMessage['role'], content: unknown, toolUseId: string | null = null): RemoteMessage {
  return { id: `id-${index}`, clientId: `client-${index}`, sessionId: 'session', role, content, toolUseId,
    createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(), agentMeta: null };
}
const call = (index: number, name = 'Read', id = `tool-${index}`) => row(index, 'tool_use', { toolUseId: id, toolName: name, input: {} }, id);
const thought = (index: number) => row(index, 'thinking', { text: 'reasoning', durationMs: 500 });
const outline = (items: MobileMessageRenderItem[]): unknown[] => items.map((item) => item.type === 'work_group'
  ? { key: item.key, type: item.type, children: outline(item.children.filter((child) => child.type === 'work_group' || child.type === 'message')) }
  : { key: item.key, type: item.type });

function harness(rows: RemoteMessage[], streaming = false, lazyDetails = false,
  beforeDetailPage?: (after: string) => Promise<void>) {
  const details = vi.fn(async (summary: HistoryWorkReference, after?: string) => {
    if (after && beforeDetailPage) await beforeDetailPage(after);
    const start = rows.findIndex((item) => item.id === (after ?? summary.firstMessageId)) + (after ? 1 : 0);
    const end = rows.findIndex((item) => item.id === summary.lastMessageId) + 1;
    const messages = rows.slice(start, Math.min(start + 2, end));
    return { version: 1 as const, messages, hasMore: start + 2 < end, nextCursor: messages.at(-1)?.id ?? null };
  });
  const expanded = vi.fn(async (_refs: readonly HistoryWorkReference[]) => undefined);
  const view = new HistoryViewController<RemoteMessage>({
    page: async () => ({ version: 1, items: projectHistoryView(rows, streaming, lazyDetails), hasMore: false, nextCursor: null }),
    details, expanded,
  });
  const render = () => buildMobileHistoryRenderItems({ view, snapshot: view.getSnapshot(), messages: [], streaming, sessionId: 'session' });
  return { view, details, expanded, render };
}

it('keeps a hidden wake-up as a timing boundary in live and reloaded companion history', async () => {
  const commentary = { assistantPhase: 'commentary' as const };
  const rows = [
    row(0, 'user', 'Start check'),
    { ...row(5, 'assistant', 'Checking'), agentMeta: commentary },
    row(300, 'user', '[UI_ACTION_TRIGGER] Wake up'),
    { ...row(305, 'assistant', 'Checking again'), agentMeta: commentary },
    { ...row(310, 'assistant', 'Done'), agentMeta: { turnCompleted: true } },
  ];
  const { view } = harness(rows);
  const render = (messages: RemoteMessage[]) => {
    const window = buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages, streaming: false, sessionId: 'session' },
      raw: { cacheKey: 'test', messages, options: { sessionId: 'session', keepHiddenTurnBoundaries: true } },
    });
    return companionProcessItems(window.items, false).map(item => item.type === 'work_group'
      ? [item.startedAtMs, item.durationMs] : item.key);
  };
  const expected = ['message-client-0', [Date.parse(rows[0]!.createdAt), 5_000],
    [Date.parse(rows[2]!.createdAt), 10_000], 'message-client-310'];
  try {
    expect(render(rows)).toEqual(expected);
    await view.refresh();
    expect(render([])).toEqual(expected);
  } finally {
    view.setActive(false);
  }
});

it('shows already read history above a gap row and replaces it once the pages in between arrive', async () => {
  const rows = [row(0, 'user', 'First question'), row(1, 'assistant', 'First answer'),
    row(10, 'user', 'Second question'), row(11, 'assistant', 'Second answer'),
    row(20, 'user', 'Third question'), row(21, 'assistant', 'Third answer')];
  let latest = 2;
  let release: (() => void) | undefined;
  const slice = (start: number, end: number) => ({ version: 1 as const,
    items: projectHistoryView(rows.slice(start, end), false), hasMore: start > 0, nextCursor: rows[start]!.id });
  const view = new HistoryViewController<RemoteMessage>({
    refreshOnResume: false, publishLatestBeforeGap: true, maxGapPages: 4, fallbackOnGapError: true,
    page: async (before) => {
      if (!before) return slice(latest - 2, latest);
      await new Promise<void>((resolve) => { release = resolve; });
      return slice(1, rows.findIndex((item) => item.id === before));
    },
    details: vi.fn(), expanded: vi.fn(async () => undefined),
  });
  const live = { ...rows[1]!, content: 'First answer, finished' };
  const render = () => buildMobileSessionRenderWindow({
    history: { view, snapshot: view.getSnapshot(), messages: [live], streaming: true, sessionId: 'session',
      staleTail: new Set([live.clientId]) },
    raw: { cacheKey: 'test', messages: [live], options: { sessionId: 'session' } },
  });
  try {
    await view.refresh();
    const before = render();
    latest = 6;
    await view.refresh();
    const during = render();
    expect(during.items.map((item) => item.type === 'message' ? item.message.source.clientId : item.type)).toEqual([
      'client-0', 'client-1', 'history_gap', 'client-20', 'client-21']);
    expect(during.items[2]).toMatchObject({ loading: true });
    expect(during.items[1]).toMatchObject({ message: { body: 'First answer, finished' } });
    expect(shouldRestoreMobileReadingPosition(
      { atEnd: false, anchor: { key: 'message-client-0', viewportOffset: 0 }, readingTail: before.readingTail },
      during.readingTail)).toBe(false);
    release!();
    await vi.waitFor(() => expect(view.getSnapshot().earlier).toBeUndefined());
    expect(render().items.map((item) => item.type === 'message' ? item.message.source.clientId : item.type)).toEqual([
      'client-0', 'client-1', 'client-10', 'client-11', 'client-20', 'client-21']);
  } finally {
    view.setActive(false);
  }
});

describe('a question whose turn is only partly loaded', () => {
  const question = row(0, 'user', 'Long task');
  const work = Array.from({ length: 60 }, (_, step) => [row(step * 3 + 1, 'assistant', `Progress ${step}`),
    call(step * 3 + 2), row(step * 3 + 3, 'tool_result', 'ok', `tool-${step * 3 + 2}`)]).flat();
  const all = [question, ...work];
  function paged(pageItems: number) {
    const items = projectHistoryView(all, true);
    const view = new HistoryViewController<RemoteMessage>({
      page: async (before) => {
        const end = before ? items.findIndex((item) => (item.type === 'work' ? item.summary.firstMessageId : item.messages[0]!.id) === before) : items.length;
        const start = Math.max(0, end - pageItems);
        const first = items[start]!;
        return { version: 1, items: items.slice(start, end), hasMore: start > 0,
          nextCursor: first.type === 'work' ? first.summary.firstMessageId : first.messages[0]!.id };
      },
      details: vi.fn(), expanded: vi.fn(async () => undefined),
    });
    const render = (options: { staleTail?: ReadonlySet<string>; localUserClientIds?: ReadonlySet<string> }) => buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages: all, streaming: true, sessionId: 'session', ...options },
      raw: { cacheKey: 'test', messages: all, options: { sessionId: 'session' } },
    }).items;
    return { view, render };
  }

  it.each(['staleTail', 'localUserClientIds'] as const)('marks what is still unloaded below it and drops the mark once loaded (%s)', async (kept) => {
    const { view, render } = paged(40);
    const options = { [kept]: new Set([question.clientId]) };
    try {
      await view.refresh();
      const before = render(options);
      expect(before.map((item) => item.type)).toEqual(['message', 'history_gap', 'work_group']);
      expect(before[1]).toMatchObject({ key: 'history-gap-message-client-0', loading: false });
      const older = view.loadOlder();
      expect(render(options)[1]).toMatchObject({ type: 'history_gap', loading: true });
      await older;
      expect(render(options)[1]).toMatchObject({ key: before[1]!.key, loading: false });
      while (view.getSnapshot().hasMore) await view.loadOlder();
      expect(render(options).map((item) => item.type)).toEqual(['message', 'work_group']);
    } finally {
      view.setActive(false);
    }
  });

  it('adds no mark when the page starts at the question or nothing is pinned above it', async () => {
    const whole = paged(500);
    const partial = paged(40);
    try {
      await whole.view.refresh();
      expect(whole.render({ staleTail: new Set([question.clientId]) }).map((item) => item.type)).toEqual(['message', 'work_group']);
      await partial.view.refresh();
      expect(partial.render({}).map((item) => item.type)).toEqual(['work_group']);
    } finally {
      whole.view.setActive(false);
      partial.view.setActive(false);
    }
  });
});

describe('remote history preserves original folding', () => {
  it.each([false, true])('keeps the file summary after the whole dispatch (history=%s)', async (ready) => {
    const queued = (index: number, head: number, kind: 'orca' | 'session') => ({
      ...row(index, 'user', kind === 'orca' ? { orcaSource: 'worker', content: `Report ${index}` } : `Task ${index}`),
      agentMeta: { origin: { kind, senderSessionId: kind === 'orca' ? `worker-${index}` : 'same-task' },
        delivery: 'turn', queuedBatchHeadClientId: `client-${head}` },
    });
    const rows = [
      queued(0, 0, 'orca'), queued(1, 0, 'orca'), row(2, 'assistant', 'Reports processed'),
      queued(3, 3, 'session'), queued(4, 3, 'session'), row(5, 'assistant', 'Tasks processed'),
      row(6, 'user', 'Next question'), row(7, 'assistant', 'Next answer'),
    ];
    const { view } = harness(rows);
    try {
      if (ready) await view.refresh();
      const { items } = buildMobileSessionRenderWindow({
        history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session' },
        raw: { cacheKey: 'en', messages: rows, options: { sessionId: 'session' } },
      });
      const summaries = [0, 3].map(index => ({
        id: String(index), anchorClientId: `client-${index}`, fileCount: 1,
        additions: 1, deletions: 0, files: [{ name: 'file.ts', additions: 1, deletions: 0 }], partial: false,
      }));
      expect(insertMobileTurnChanges(items, summaries).map(item => item.key)).toEqual([
        'message-client-0', 'message-client-1', 'message-client-2', 'turnchanges-0',
        'message-client-3', 'message-client-4', 'message-client-5', 'turnchanges-3',
        'message-client-6', 'message-client-7',
      ]);
    } finally {
      view.setActive(false);
    }
  });

  it('keeps separate turns, steering and a mid-answer question at their original boundaries', () => {
    const turn = (index: number) => ({ ...row(index, 'user', 'Question'), agentMeta: { delivery: 'turn' } });
    const items = buildMobileMessageRenderItems([
      turn(0), row(1, 'assistant', 'First'),
      turn(2), { ...row(3, 'user', 'Also'), agentMeta: { delivery: 'steer' } }, row(4, 'assistant', 'Second'),
      turn(5), turn(6), row(7, 'assistant', 'Follow-up'),
    ]);
    const summaries = [0, 2, 5].map(index => ({
      id: String(index), anchorClientId: `client-${index}`, fileCount: 1,
      additions: 1, deletions: 0, files: [{ name: 'file.ts', additions: 1, deletions: 0 }], partial: false,
    }));
    expect(insertMobileTurnChanges(items, summaries).map(item => item.key)).toEqual([
      'message-client-0', 'message-client-1', 'turnchanges-0',
      'message-client-2', 'message-client-3', 'message-client-4', 'turnchanges-2',
      'message-client-5', 'turnchanges-5', 'message-client-6', 'message-client-7',
    ]);
  });

  it.each([false, true])('places file summaries after their own recovery attempts (history=%s)', async (ready) => {
    const answer = (index: number) => ({
      ...row(index, 'assistant', `Answer ${index}`),
      agentMeta: { turnCompleted: true, assistantPhase: 'final_answer' as const },
    });
    const rows = [row(0, 'user', 'First task'), answer(1),
      { ...row(2, 'user', CONTINUE_AFTER_ERROR_PROMPT), agentMeta: { autoResume: true } },
      answer(3), row(4, 'user', CONTINUE_AFTER_ERROR_PROMPT), answer(5),
      row(6, 'user', 'Next task'), answer(7)];
    const { view } = harness(rows);
    if (ready) await view.refresh();
    const { items } = buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session', retainSyntheticTriggers: true },
      raw: { cacheKey: 'en', messages: rows, options: { retainSyntheticTriggers: true } },
    });
    const summary = (index: number): MobileTurnChanges => ({
      id: String(index), anchorClientId: `client-${index}`, fileCount: 1,
      additions: 1, deletions: 0, files: [{ name: `${index}.txt`, additions: 1, deletions: 0 }], partial: false,
    });
    const result = insertMobileTurnChanges(items, [summary(0), summary(2), summary(4), summary(99)]);
    expect(result.map((item) => item.key)).toEqual([
      'message-client-0', 'work-summary-client-1', 'turnchanges-0',
      'message-client-2', 'work-summary-client-3', 'turnchanges-2',
      'message-client-5', 'turnchanges-4', 'message-client-6', 'message-client-7',
    ]);
    expect(insertMobileTurnChanges(items, [summary(0)]).map((item) => item.key)).toEqual([
      'message-client-0', 'work-summary-client-1', 'turnchanges-0',
      'message-client-2', 'work-summary-client-3', 'message-client-5',
      'message-client-6', 'message-client-7',
    ]);
    view.setActive(false);
  });

  it.each([false, true])('flushes pending file summaries at independent hidden wake-up boundaries (history=%s)', async (ready) => {
    const wake = (index: number, delivery?: 'turn' | 'steer'): RemoteMessage => ({
      ...row(index, 'user', `${UI_ACTION_TRIGGER_PREFIX} Background job ${index} finished`),
      clientId: `${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}job-${index}`,
      agentMeta: delivery ? { delivery } : null,
    });
    const summary = (id: string, anchorClientId: string): MobileTurnChanges => ({
      id, anchorClientId, fileCount: 1, additions: 1, deletions: 0, files: [{ name: `${id}.ts`, additions: 1, deletions: 0 }], partial: false,
    });
    const render = async (rows: RemoteMessage[], summaries: MobileTurnChanges[]) => {
      const { view } = harness(rows);
      try {
        if (ready) await view.refresh();
        const { items } = buildMobileSessionRenderWindow({
          history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session', retainSyntheticTriggers: true },
          raw: { cacheKey: 'en', messages: rows, options: { sessionId: 'session', retainSyntheticTriggers: true } },
        });
        return insertMobileTurnChanges(items, summaries).map((item) => item.key);
      } finally {
        view.setActive(false);
      }
    };

    const wake1 = wake(2, 'turn');
    const wake2 = wake(4);
    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), wake1, row(3, 'assistant', 'Wake reply')],
      [summary('1', 'client-0')],
    )).toEqual(['message-client-0', 'message-client-1', 'turnchanges-1', 'message-client-3']);

    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), wake2, row(5, 'assistant', 'Wake reply')],
      [summary('1', 'client-0')],
    )).toEqual(['message-client-0', 'message-client-1', 'turnchanges-1', 'message-client-5']);

    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), wake1, row(3, 'assistant', 'Wake 1'), wake2, row(5, 'assistant', 'Wake 2')],
      [summary('1', 'client-0')],
    )).toEqual(['message-client-0', 'message-client-1', 'turnchanges-1', 'message-client-3', 'message-client-5']);

    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), wake1, wake2, row(5, 'assistant', 'Wake 2')],
      [summary('1', 'client-0')],
    )).toEqual(['message-client-0', 'message-client-1', 'turnchanges-1', 'message-client-5']);

    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), wake1, row(3, 'assistant', 'Wake 1 edited'), wake2, row(5, 'assistant', 'Wake 2')],
      [summary('1', 'client-0'), summary('2', wake1.clientId)],
    )).toEqual(['message-client-0', 'message-client-1', 'turnchanges-1', 'message-client-3', 'turnchanges-2', 'message-client-5']);

    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), wake(2, 'steer'), row(3, 'assistant', 'Steered reply')],
      [summary('1', 'client-0')],
    )).toEqual(['message-client-0', 'work-summary-client-1', 'message-client-3', 'turnchanges-1']);
  });

  it.each([false, true])('flushes pending file summaries before visible input-handoff turn boundaries (history=%s)', async (ready) => {
    const handoff = (index: number, delivery?: 'turn' | 'steer'): RemoteMessage => ({
      ...row(index, 'user', `${UI_ACTION_TRIGGER_PREFIX}${INPUT_HANDOFF_ENDED_PREFIX} status=succeeded steps=1 answered_on=phone. Continue.`),
      clientId: `${INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX}req-${index}`,
      agentMeta: delivery ? { delivery } : null,
    });
    const summary = (id: string, anchorClientId: string): MobileTurnChanges => ({
      id, anchorClientId, fileCount: 1, additions: 1, deletions: 0, files: [{ name: `${id}.ts`, additions: 1, deletions: 0 }], partial: false,
    });
    const render = async (rows: RemoteMessage[], summaries: MobileTurnChanges[]) => {
      const { view } = harness(rows);
      try {
        if (ready) await view.refresh();
        const { items } = buildMobileSessionRenderWindow({
          history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session', retainSyntheticTriggers: true },
          raw: { cacheKey: 'en', messages: rows, options: { sessionId: 'session', retainSyntheticTriggers: true } },
        });
        return insertMobileTurnChanges(items, summaries).map((item) => item.key);
      } finally {
        view.setActive(false);
      }
    };

    const h1 = handoff(2);
    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), h1, row(3, 'assistant', 'Continued after handoff')],
      [summary('1', 'client-0')],
    )).toEqual(['message-client-0', 'message-client-1', 'turnchanges-1', `message-${h1.clientId}`, 'message-client-3']);

    const hTurn = handoff(2, 'turn');
    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), hTurn, row(3, 'assistant', 'Continued after handoff')],
      [summary('1', 'client-0')],
    )).toEqual(['message-client-0', 'message-client-1', 'turnchanges-1', `message-${hTurn.clientId}`, 'message-client-3']);

    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), h1, row(3, 'assistant', 'Handoff edited too')],
      [summary('1', 'client-0'), summary('2', h1.clientId)],
    )).toEqual(['message-client-0', 'message-client-1', 'turnchanges-1', `message-${h1.clientId}`, 'message-client-3', 'turnchanges-2']);

    const hSteer = handoff(2, 'steer');
    expect(await render(
      [row(0, 'user', 'Edit file'), row(1, 'assistant', 'Done'), hSteer, row(3, 'assistant', 'Steered handoff reply')],
      [summary('1', 'client-0')],
    )).toEqual(['message-client-0', 'work-summary-client-1', `message-${hSteer.clientId}`, 'message-client-3', 'turnchanges-1']);
  });

  it.each(['live work start', 'nonadjacent reply', 'prior folded work'] as const)(
    'proves cold history advancement from a %s', async (start) => {
      const question = row(0, 'user', 'Work');
      const first = start === 'nonadjacent reply' ? row(2, 'assistant', 'First reply') : thought(2);
      const live = { ...first, id: `history-live:${first.clientId}` };
      const rows = start === 'prior folded work' ? [question, thought(1), live] : [question, live];
      const { view, details } = harness(rows, false, true);
      const window = (messages: RemoteMessage[]) => buildMobileSessionRenderWindow({
        history: { view, snapshot: view.getSnapshot(), messages, streaming: false, sessionId: 'session' },
        raw: { cacheKey: 'test', messages, options: { sessionId: 'session' } },
      });
      try {
        await view.refresh();
        const saved = { atEnd: false, anchor: { key: 'message-client-0', viewportOffset: 0 },
          readingTail: window([question]).readingTail };
        expect(saved.readingTail?.clientId).toBe(first.clientId);
        rows[rows.length - 1] = first;
        await view.refresh();
        expect(shouldRestoreMobileReadingPosition(saved, window([question]).readingTail)).toBe(true);

        if (start !== 'live work start') rows.push(row(3, 'assistant', 'Another reply'));
        rows.push(call(4));
        await view.refresh();
        const current = window([question]).readingTail;
        expect(current?.storedId).toBe(rows.at(-1)?.id);
        expect(shouldRestoreMobileReadingPosition(saved, current)).toBe(false);
        expect(details).not.toHaveBeenCalled();
      } finally {
        view.setActive(false);
      }
    },
  );

  it('updates the open dispatch card and reply when its receipt arrives without reloading', () => {
    const request = row(1, 'tool_use', {
      toolName: 'mcp:cindy_orca:send_to_worker', toolUseId: 'dispatch', input: { message: 'Run tests' },
    }, 'dispatch');
    const receipt = row(2, 'tool_result', { ok: true, target_session_id: 'worker', target_title: 'tester' }, 'dispatch');
    const answer = row(3, 'assistant', 'I assigned the tests.');
    const before = [row(0, 'user', 'Delegate'), request, answer];
    const { view } = harness(before, true);
    const render = (messages: RemoteMessage[], previous?: ReturnType<typeof buildMobileSessionRenderWindow>) =>
      buildMobileSessionRenderWindow({
        history: { view, snapshot: view.getSnapshot(), messages, streaming: true, sessionId: 'session' },
        raw: { cacheKey: 'dispatch', messages, options: { sessionId: 'session', isSessionStreaming: true } },
        previousRenderState: previous && { sessionId: 'session', items: previous.items, prefix: previous.prefix },
      });
    const first = render(before);
    const next = render([before[0]!, request, receipt, answer], first);
    expect(first.items.find(item => item.type === 'message' && item.message.orcaCard)).toMatchObject({
      message: { orcaDispatchEvidence: undefined },
    });
    expect(next.items.find(item => item.type === 'message' && item.message.orcaCard)).toMatchObject({
      message: { orcaDispatchEvidence: { tasks: [{ sessionId: 'worker', title: 'tester' }] } },
    });
    expect(attachCompanionStartedTasks(next.items).find(item => item.type === 'message' && item.message.kind === 'assistant')).toMatchObject({
      message: { botStartedTasks: [{ sessionId: 'worker', title: 'tester' }] },
    });
  });

  it('uses the last host message before a local card as the reading tail', async () => {
    const question = row(0, 'user', 'Work');
    const answer = row(1, 'assistant', 'First reply');
    const card = { ...row(2, 'system', ''), id: 'mobile-system-context-1', clientId: 'mobile-system-context-1' };
    const rows = [question, answer];
    const { view, details } = harness(rows, false, true);
    const window = () => buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages: [question, answer, card],
        streaming: false, sessionId: 'session' },
      raw: { cacheKey: 'test', messages: [question, answer, card], options: { sessionId: 'session' } },
    });
    try {
      const saved = { atEnd: false, anchor: { key: 'message-client-0', viewportOffset: 0 },
        readingTail: window().readingTail };
      expect(saved.readingTail?.clientId).toBe(answer.clientId);
      await view.refresh();
      expect(shouldRestoreMobileReadingPosition(saved, window().readingTail)).toBe(true);
      rows.push(thought(3));
      await view.refresh();
      expect(shouldRestoreMobileReadingPosition(saved, window().readingTail)).toBe(false);
      expect(details).not.toHaveBeenCalled();
    } finally {
      view.setActive(false);
    }
  });

  it('keeps the bookmark when the displayed local user message is confirmed', async () => {
    const question = row(0, 'user', 'Work');
    const thinking = thought(1);
    const sent = row(2, 'user', 'Follow up');
    const pending = { ...sent, id: sent.clientId, createdAt: question.createdAt };
    const rows = [question, thinking];
    const { view, details } = harness(rows, false, true);
    const window = (messages: RemoteMessage[], localUserClientIds?: ReadonlySet<string>) =>
      buildMobileSessionRenderWindow({
        history: { view, snapshot: view.getSnapshot(), messages, localUserClientIds,
          streaming: false, sessionId: 'session' },
        raw: { cacheKey: 'test', messages, options: { sessionId: 'session' } },
      });
    try {
      await view.refresh();
      const folded = window([question]).readingTail;
      const optimistic = window([question, pending], new Set([pending.clientId]));
      expect(optimistic.items.at(-1)).toMatchObject({ type: 'message', message: { source: { clientId: sent.clientId } } });
      expect(optimistic.readingTail?.clientId).toBe(sent.clientId);
      const saved = { atEnd: false, anchor: { key: 'message-client-0', viewportOffset: 0 }, readingTail: optimistic.readingTail };
      expect(shouldRestoreMobileReadingPosition(saved, folded)).toBe(true);

      rows.push(sent);
      await view.refresh();
      expect(shouldRestoreMobileReadingPosition(saved, window([question, sent]).readingTail)).toBe(true);
      rows.push(row(3, 'assistant', 'New reply'));
      await view.refresh();
      expect(shouldRestoreMobileReadingPosition(saved, window([question, sent]).readingTail)).toBe(false);
      expect(details).not.toHaveBeenCalled();
    } finally {
      view.setActive(false);
    }
  });

  it('uses folded source order rather than display times for reading bookmarks', async () => {
    const question = row(0, 'user', 'Work');
    const finishedAt = Date.parse(question.createdAt) + 10_000;
    const thinking = { ...thought(1), content: { text: 'reasoning', finishedAt } };
    const answer = row(2, 'assistant', 'Finished');
    const rows = [question, thinking];
    const { view, details } = harness(rows, false, true);
    const window = (messages: RemoteMessage[]) => buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages, streaming: false, sessionId: 'session' },
      raw: { cacheKey: 'test', messages, options: { sessionId: 'session' } },
    });
    try {
      await view.refresh();
      expect(historyWorkSummaries(view.getSnapshot().items).at(-1)?.endedAtMs).toBe(finishedAt);
      const saved = { atEnd: false, anchor: { key: 'message-client-0', viewportOffset: 0 },
        readingTail: window([question]).readingTail };
      rows.push(answer);
      await view.refresh();
      const advanced = window([question]).readingTail;
      expect(shouldRestoreMobileReadingPosition(saved, advanced)).toBe(false);
      rows.pop();
      await view.refresh();
      const stray = { ...row(3, 'assistant', 'Unordered'), createdAt: new Date(finishedAt + 1000).toISOString() };
      const earlier = window([question, stray]).readingTail;
      expect(earlier?.storedId).toBe(thinking.id);
      expect(shouldRestoreMobileReadingPosition({ ...saved, readingTail: advanced }, earlier)).toBe(true);
      expect(details).not.toHaveBeenCalled();
    } finally {
      view.setActive(false);
    }
  });

  it('preserves a reading bookmark across deferred work detail load and eviction', async () => {
    const rows = [row(0, 'user', 'Work'), thought(1), call(2), call(3)];
    let nextPageStarted!: () => void;
    let releasePage!: () => void;
    const nextPage = new Promise<void>(resolve => { nextPageStarted = resolve; });
    const paused = new Promise<void>(resolve => { releasePage = resolve; });
    const { view } = harness(rows, false, true, () => { nextPageStarted(); return paused; });
    const cold = harness(rows, false, true);
    let detailRead: Promise<void> | undefined;
    const window = (owner: typeof view, messages = rows, staleTail?: ReadonlySet<string>,
      pendingHandoff?: ReadonlySet<string>) => buildMobileSessionRenderWindow({
      history: { view: owner, snapshot: owner.getSnapshot(), messages, streaming: false, sessionId: 'session', staleTail, pendingHandoff },
      raw: { cacheKey: 'test', messages, options: { sessionId: 'session' } },
    });
    try {
      const rawTail = window(view).readingTail;
      await view.refresh();
      const summary = historyWorkSummaries(view.getSnapshot().items).at(-1)!;
      detailRead = view.loadDetails(summary, { allowCollapsed: true });
      await Promise.race([nextPage, detailRead]);
      expect(view.getSnapshot().details.get(summary.key)?.complete).toBe(false);
      const warm = window(view);
      const end = warm.items.at(-1);
      expect(end?.type === 'work_group' && end.children.length).toBeGreaterThan(0);
      expect(warm.readingTail?.storedId).toBe(rawTail?.storedId);
      const saved = {
        atEnd: false, anchor: { key: 'message-client-0', viewportOffset: 0 },
        readingTail: warm.readingTail,
      };

      await cold.view.refresh();
      const reopened = window(cold.view);
      expect(reopened.items.at(-1)).toMatchObject({ type: 'work_group', children: [] });
      expect(shouldRestoreMobileReadingPosition(saved, reopened.readingTail)).toBe(true);

      const newTool = call(4);
      const live = window(cold.view, [...rows, newTool], new Set([newTool.clientId]));
      expect(shouldRestoreMobileReadingPosition(saved, live.readingTail)).toBe(false);
      rows.push(newTool);
      await cold.view.refresh();
      const storedWork = window(cold.view).readingTail;
      expect(storedWork?.storedId).toBe(live.readingTail?.storedId);
      const lastStored = { ...saved, readingTail: storedWork };
      const liveReply = { ...row(5, 'assistant', 'Latest reply'), id: 'client-5', agentMeta: { isStreaming: true } };
      expect(shouldRestoreMobileReadingPosition(lastStored, window(cold.view, [...rows, liveReply]).readingTail)).toBe(false);
      const clampedReply = { ...liveReply, createdAt: newTool.createdAt };
      const clampedTail = window(cold.view, [...rows, clampedReply]).readingTail;
      expect(clampedTail?.clientId).toBe(clampedReply.clientId);
      expect(shouldRestoreMobileReadingPosition(lastStored, clampedTail)).toBe(false);
      const echoedReply = { ...clampedReply, id: 'id-5', agentMeta: null };
      const echoed = harness([...rows, echoedReply], false, true);
      try {
        await echoed.view.refresh();
        expect(shouldRestoreMobileReadingPosition({ ...saved, readingTail: clampedTail },
          window(echoed.view, [...rows, echoedReply]).readingTail)).toBe(true);
      } finally {
        echoed.view.setActive(false);
      }
      const earlyReply = { ...liveReply, createdAt: rows[0].createdAt };
      const sparse = window(cold.view, [rows[0], earlyReply], undefined, new Set([earlyReply.clientId]));
      expect(sparse.items.at(-1)).toMatchObject({ type: 'message', message: { source: { clientId: earlyReply.clientId } } });
      expect(sparse.readingTail?.clientId).toBe(earlyReply.clientId);
      const persisted = { ...earlyReply, id: 'id-5', agentMeta: null };
      const persistedView = harness([...rows, persisted], false, true);
      try {
        await persistedView.view.refresh();
        expect(shouldRestoreMobileReadingPosition({ ...saved, readingTail: sparse.readingTail },
          window(persistedView.view, [rows[0], persisted]).readingTail)).toBe(true);
      } finally {
        persistedView.view.setActive(false);
      }
      const rawFallback = harness(rows, false, true);
      expect(shouldRestoreMobileReadingPosition(lastStored, window(rawFallback.view, [...rows, liveReply]).readingTail)).toBe(false);

      const liveThought = { ...thought(5), id: 'history-live:client-5' };
      rows.push(liveThought);
      await cold.view.refresh();
      const liveWork = window(cold.view, rows.slice(0, -1)).readingTail;
      expect(liveWork?.clientId).toBe(liveThought.clientId);
      expect(shouldRestoreMobileReadingPosition(lastStored, liveWork)).toBe(false);
      rows[rows.length - 1] = { ...liveThought, id: 'id-5' };
      await cold.view.refresh();
      expect(shouldRestoreMobileReadingPosition({ ...saved, readingTail: liveWork }, window(cold.view).readingTail)).toBe(true);
      expect(shouldRestoreMobileReadingPosition({ ...saved, readingTail: liveWork }, window(cold.view, rows.slice(0, 1)).readingTail)).toBe(true);
      rows.push(call(6));
      await cold.view.refresh();
      expect(shouldRestoreMobileReadingPosition({ ...saved, readingTail: liveWork }, window(cold.view, rows.slice(0, 1)).readingTail)).toBe(false);
      expect(shouldRestoreMobileReadingPosition({ ...saved, readingTail: liveWork }, window(cold.view).readingTail)).toBe(false);
    } finally {
      view.setActive(false);
      cold.view.setActive(false);
      releasePage();
      await detailRead;
    }
  });

  it.each(['plain reply', 'folded work'] as const)(
    'keeps the live bookmark on persistence, but skips it after new %s', async (nextKind) => {
      const question = row(0, 'user', 'Work');
      const stored = row(1, 'assistant', 'Answer');
      const live = { ...stored, id: stored.clientId, agentMeta: { isStreaming: true } };
      const rows = [question, stored];
      const { view } = harness(rows, false, true);
      const window = (messages: RemoteMessage[]) => buildMobileSessionRenderWindow({
        history: { view, snapshot: view.getSnapshot(), messages, streaming: false, sessionId: 'session' },
        raw: { cacheKey: 'test', messages, options: { sessionId: 'session' } },
      });
      try {
        const saved = {
          atEnd: false, anchor: { key: 'message-client-0', viewportOffset: 0 },
          readingTail: window([question, live]).readingTail,
        };
        await view.refresh();
        expect(shouldRestoreMobileReadingPosition(saved, window(rows).readingTail)).toBe(true);
        rows.push(nextKind === 'folded work' ? call(2) : row(2, 'assistant', 'New answer'));
        await view.refresh();
        const nextTail = window(rows).readingTail;
        if (nextKind === 'folded work') {
          expect(nextTail?.clientId).toBe(rows.at(-1)?.clientId);
          expect(nextTail?.storedId).toBe(rows.at(-1)?.id);
        }
        expect(shouldRestoreMobileReadingPosition(saved, nextTail)).toBe(false);
      } finally {
        view.setActive(false);
      }
    },
  );

  it('does not mistake a completed thinking range for a newly appended message', async () => {
    const question = row(0, 'user', 'Work');
    const stored = { ...thought(1), content: { text: 'reasoning', finishedAt: 1_700_000_004_000 } };
    const live = { ...stored, id: stored.clientId, agentMeta: { isStreaming: true } };
    const { view } = harness([question, stored], false, true);
    const window = (messages: RemoteMessage[]) => buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages, streaming: false, sessionId: 'session' },
      raw: { cacheKey: 'test', messages, options: { sessionId: 'session' } },
    });
    try {
      const saved = {
        atEnd: false, anchor: { key: 'message-client-0', viewportOffset: 0 },
        readingTail: window([question, live]).readingTail,
      };
      await view.refresh();
      const current = window([question, stored]).readingTail;
      expect(current?.storedId).toBe(stored.id);
      expect(current?.clientId).toBe(saved.readingTail?.clientId);
      expect(shouldRestoreMobileReadingPosition(saved, current)).toBe(true);
    } finally {
      view.setActive(false);
    }
  });

  it('matches shifted rows by key when earlier messages appear during a reply', () => {
    const question = row(2, 'user', 'Next question');
    const live = { ...row(3, 'assistant', 'First token'), agentMeta: { isStreaming: true } };
    const previous = buildMobileMessageRenderItems([question, live], { isSessionStreaming: true });
    const next = buildMobileMessageRenderItems([
      row(0, 'user', 'Earlier question'), row(1, 'assistant', 'Earlier answer'),
      question, { ...live, content: 'First token and second token' },
    ], { isSessionStreaming: true });
    const items = reconcileMobileMessageRenderItems(previous, next);
    expect(items[2]).toBe(previous[0]);
    expect(items[3]).toMatchObject({ type: 'message', message: { body: 'First token and second token' } });
  });

  it('reuses ready-history bodies across deltas and rebuilds edited or localized history', async () => {
    let reads = 0;
    const old = row(0, 'user', 'Earlier question');
    Object.defineProperty(old, 'content', { get: () => { reads++; return 'Earlier question'; }, enumerable: true });
    const rows = [old, row(1, 'assistant', 'Earlier answer'), row(2, 'user', 'Next question')];
    const { view } = harness(rows, true);
    await view.refresh();
    const live = { ...row(3, 'assistant', 'First token'), agentMeta: { isStreaming: true } };
    const prefixCache = { current: null };
    let previous: ReturnType<typeof buildMobileSessionRenderWindow> | null = null;
    const render = (message: RemoteMessage, locale = 'en') => {
      const result = buildMobileSessionRenderWindow({
        history: { view, snapshot: view.getSnapshot(), messages: [message], streaming: true, sessionId: 'session' },
        raw: { cacheKey: locale, messages: [message], options: { isSessionStreaming: true, sessionId: 'session' }, prefixCache },
        previousRenderState: previous && { ...previous, sessionId: 'session' },
      });
      previous = result;
      return result;
    };
    const first = render(live);
    const historyKey = first.items[0]!.key;
    const readHistoryKey = vi.fn(() => historyKey);
    Object.defineProperty(first.items[0]!, 'key', { get: readHistoryKey, enumerable: true });
    reads = 0;
    const next = render({ ...live, content: 'First token and second token' });
    expect(reads).toBe(0);
    expect(readHistoryKey).not.toHaveBeenCalled();
    expect(next.items[0]).toBe(first.items[0]);
    expect(next.items.at(-1)).toMatchObject({ type: 'message', message: { body: 'First token and second token' } });
    render(live, 'zh-CN');
    expect(reads).toBeGreaterThan(0);
    rows[0] = row(0, 'user', 'Edited earlier question');
    await view.refresh();
    expect(render(live).items[0]).toMatchObject({ type: 'message', message: { body: 'Edited earlier question' } });
    expect(prefixCache.current).toBeNull();
    view.setActive(false);
  });
  it.each([false, true])('folds adjacent companion commentary after history takeover (lazy=%s)', async (lazy) => {
    const rows = [row(0, 'user', 'Work'),
      { ...row(1, 'assistant', 'Checking'), agentMeta: { assistantPhase: 'commentary' } },
      { ...row(2, 'assistant', 'Done'), agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }];
    const { view, render } = harness(rows, false, lazy);
    await view.refresh();
    const loaded = companionConversationItems(render());
    expect(loaded.filter(item => item.type === 'message').map(item => item.message.body)).toEqual(['Work', 'Done']);
    expect(outline(loaded)).toEqual(outline(companionConversationItems(buildMobileMessageRenderItems(rows))));
    expect(JSON.stringify(loaded.find(item => item.type === 'work_group'))).toContain('Checking');
    view.setActive(false);
  });
  it.each([false, true])('hides inherited work and messages in a side chat (lazy=%s)', async (lazy) => {
    const rows = [row(0, 'user', 'parent prompt'), thought(1), row(2, 'assistant', 'parent answer'),
      row(3, 'user', 'child question'), thought(4), row(5, 'assistant', 'child answer')];
    const { view } = harness(rows, false, lazy);
    await view.refresh();
    const result = buildMobileHistoryRenderItems({ view,
      snapshot: historyAfter(view.getSnapshot(), mobileSessionHistoryBoundary({ source: 'side-chat', createdAt: rows[3].createdAt }))!,
      messages: [], streaming: false, sessionId: 'session', sessionSource: 'side-chat' });
    expect(result.map(item => item.key)).toEqual(['message-client-3', 'work-client-4', 'message-client-5']);
    expect(view.getSnapshot().items.length).toBeGreaterThan(3);
    view.setActive(false);
  });
  it.each([true, undefined] as const)('renders desktop-source history through paging and refresh (promoted=%s)', async (sideChatPromoted) => {
    const parent = row(0, 'user', 'Parent context');
    const question = row(1, 'user', 'First follow-up message');
    const answer = row(2, 'assistant', 'Reply');
    const session = { source: 'desktop', sideChatPromoted, createdAt: question.createdAt };
    const view = new HistoryViewController<RemoteMessage>({
      page: async before => ({
        version: 1,
        items: projectHistoryView(before ? [parent, question] : [answer], false),
        hasMore: !before,
        nextCursor: before ? null : answer.id,
      }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => {},
    });
    const displayed = () => buildMobileHistoryRenderItems({
      view, snapshot: historyAfter(view.getSnapshot(), mobileSessionHistoryBoundary(session))!,
      messages: [], streaming: false, sessionId: 'session', sessionSource: session.source,
    }).map(item => item.key);
    const expected = sideChatPromoted
      ? ['message-client-1', 'message-client-2']
      : ['message-client-0', 'message-client-1', 'message-client-2'];
    try {
      await view.refresh();
      expect(displayed()).toEqual(['message-client-2']);
      await view.refresh(true);
      const paged = displayed();
      await view.refresh();
      expect([paged, displayed()]).toEqual([expected, expected]);
    } finally {
      view.setActive(false);
    }
  });
  it.each(['final_answer', 'commentary'])('preserves companion %s and lazy work through history takeover and expansion', async (assistantPhase) => {
    const rows = [row(0, 'user', 'Work'),
      { ...row(1, 'assistant', 'First reply'), agentMeta: { assistantPhase } },
      thought(2), call(3), row(4, 'tool_result', 'Read result', 'tool-3')];
    const { view, render, details } = harness(rows, true, true);
    const raw = companionConversationItems(buildMobileMessageRenderItems(rows, { isSessionStreaming: true }));
    await view.refresh();
    const loaded = companionConversationItems(render());
    expect(loaded.map(item => item.key)).toEqual(raw.map(item => item.key));
    const work = loaded.find(item => item.type === 'work_group');
    if (work?.type !== 'work_group') throw new Error('Missing companion work');
    expect(details).not.toHaveBeenCalled();
    work.deferred!.setVisible!(true, false);
    await vi.waitFor(() => expect([...view.getSnapshot().details.values()].some(state => state.complete)).toBe(true));
    expect(JSON.stringify(companionConversationItems(render()))).toContain('reasoning');
    expect(companionConversationItems(render()).filter(item => item.type === 'message').map(item => item.message.body))
      .toEqual(['Work', 'First reply']);
    view.setActive(false);
  });
  it.each([false, true])('keeps the earlier answer when recovery follows an unloaded gap (streaming=%s)', async (streaming) => {
    const rows = [row(0, 'user', 'Work'), thought(1), row(2, 'assistant', 'Earlier answer'),
      row(4000, 'user', JSON.stringify({ text: CONTINUE_AFTER_ERROR_PROMPT })),
      row(4001, 'assistant', 'Continuing')];
    const { view, render } = harness(rows, streaming);
    await view.refresh();
    expect(render().map(item => item.key)).toEqual([
      'message-client-0', 'work-client-1', 'message-client-2', 'message-client-4001',
    ]);
    expect(outline(render())).toEqual(outline(buildMobileMessageRenderItems(rows, { isSessionStreaming: streaming })));
    view.setActive(false);
  });

  it.each([true, false])('times only the latest work across questions and steering, live and reopened (streaming=%s)', async (streaming) => {
    const steer = (index: number) => ({ ...row(index, 'user', 'Also check this'), agentMeta: { delivery: 'steer' } });
    const rows = [
      row(0, 'user', 'Work'), thought(1),
      row(2, 'ask_user', { requestId: 'q', status: 'answered', questions: [{ question: 'Continue?' }], answers: { 'Continue?': 'Yes' } }),
      thought(3), steer(4), steer(5), thought(6), steer(7),
    ];
    const { view, render } = harness(rows, streaming, true);
    try {
      await view.refresh();
      const expected = [false, false, streaming];
      expect(view.getSnapshot().items.filter(item => item.type === 'work').map(item => item.summary.isStreaming)).toEqual(expected);
      for (const items of [buildMobileMessageRenderItems(rows, { isSessionStreaming: streaming }), render()]) {
        expect(items.map(item => item.key)).toEqual([
          'message-client-0', 'work-client-1', 'message-client-2', 'work-client-3',
          'message-client-4', 'message-client-5', 'work-client-6', 'message-client-7',
        ]);
        expect(items.filter(item => item.type === 'work_group').map(group => group.isStreaming)).toEqual(expected);
      }
    } finally {
      view.setActive(false);
    }
  });

  it('keeps a background tool visible when steering moves the timer to later work', async () => {
    const rows = [row(0, 'user', 'Work'), call(1, 'Bash'),
      { ...row(2, 'user', 'Check this too'), agentMeta: { delivery: 'steer' } }, thought(3)];
    const { view, render } = harness(rows, true, true);
    try {
      await view.refresh();
      for (const items of [buildMobileMessageRenderItems(rows, { isSessionStreaming: true }), render()]) {
        expect(items[1]).toMatchObject({ type: 'work_group', isStreaming: false, hasRunningTools: true });
        expect(items[3]).toMatchObject({ type: 'work_group', isStreaming: true });
      }
    } finally {
      view.setActive(false);
    }
  });

  it.each([false, true])('keeps steering visible while recovering work on both sides (streaming=%s)', async (streaming) => {
    const rows = [row(0, 'user', 'Work'), row(1, 'assistant', 'Before steer'), thought(2),
      { ...row(3, 'user', 'Check this too'), agentMeta: { delivery: 'steer' } },
      row(4, 'assistant', 'After steer'), thought(5),
      row(6, 'user', JSON.stringify({ text: CONTINUE_AFTER_ERROR_PROMPT })),
      row(7, 'assistant', 'Continuing')];
    const { view, render } = harness(rows, streaming);
    await view.refresh();
    expect(render().map(item => item.key)).toEqual([
      'message-client-0', 'work-summary-client-2', 'message-client-3',
      'work-summary-client-5', 'message-client-7',
    ]);
    expect(outline(render())).toEqual(outline(buildMobileMessageRenderItems(rows, { isSessionStreaming: streaming })));
    view.setActive(false);
  });

  it.each([CONTINUE_AFTER_ERROR_PROMPT, { text: CONTINUE_AFTER_ERROR_PROMPT },
    JSON.stringify({ text: CONTINUE_AFTER_ERROR_PROMPT, images: [], files: [] }),
  ])('keeps recovered work folded after reopening and restores details on expansion: %j', async (content) => {
    const rows = [row(0, 'user', 'Work'), row(1, 'assistant', 'Checking'), thought(2),
      row(3, 'error', { message: 'Usage limit reached' }),
      row(4, 'user', content),
      row(5, 'assistant', 'Resuming'), thought(6),
      { ...row(7, 'assistant', 'Done'), agentMeta: { turnCompleted: true } }];
    const { view, render } = harness(rows);
    await view.refresh();
    const output = render();
    expect(output.map((item) => item.key)).toEqual([
      'message-client-0', 'work-summary-client-2', 'message-client-3',
      'work-summary-client-6', 'message-client-7',
    ]);
    const work = output[1];
    if (work.type !== 'work_group') throw new Error('Missing recovered work');
    expect(work.children[0]).toMatchObject({ type: 'message', message: { body: 'Checking' } });
    const actions = work.children.find((item) => item.type === 'work_group');
    if (actions?.type !== 'work_group') throw new Error('Missing action details');
    expect(actions.deferred?.timelineBoundaries?.map(({ lastMessageId }) => lastMessageId)).toEqual([rows[2].id]);
    actions.deferred!.setVisible!(true, false);
    await vi.waitFor(() => expect([...view.getSnapshot().details.values()].some((state) => state.complete)).toBe(true));
    expect(outline(render())).toEqual(outline(buildMobileMessageRenderItems(rows)));
    view.setActive(false);
  });

  it.each([0, 2_000_000_000_000])('keeps a local send before an early reply with phone time %s', async (phoneTime) => {
    const rows = [row(0, 'user', 'Earlier'), row(1, 'assistant', 'Done')];
    const { view } = harness(rows);
    await view.refresh();
    const sent = { ...row(2, 'user', 'Continue'), createdAt: new Date(phoneTime).toISOString() };
    const reply = { ...row(3, 'assistant', 'Reply'), agentMeta: { isStreaming: true } };
    const render = (user: RemoteMessage) => buildMobileHistoryRenderItems({
      view, snapshot: view.getSnapshot(), messages: [...rows.slice(0, 2), user, reply],
      streaming: true, sessionId: 'session', localUserClientIds: new Set([sent.clientId]),
    });
    const expected = ['message-client-0', 'message-client-1', 'message-client-2', 'message-client-3'];
    expect(render(sent).map((item) => item.key)).toEqual(expected);
    const echo = row(2, 'user', 'Confirmed');
    expect(render(echo).map((item) => item.key)).toEqual(expected);
    rows.push(echo, row(3, 'assistant', 'Reply'));
    await view.refresh();
    expect(render(echo).map((item) => item.key)).toEqual(expected);
    view.setActive(false);
  });

  it('clips retained detail bodies when a visible media tool splits the old range', async () => {
    const rows = [row(0, 'user', 'Work'), call(1), row(2, 'tool_result', 'ok', 'tool-1'), thought(3),
      call(4), row(5, 'tool_result', 'pending', 'tool-4'), thought(6), call(7), row(8, 'tool_result', 'ok', 'tool-7'), row(9, 'assistant', 'Done')];
    const { view, render } = harness(rows);
    await view.refresh();
    const work = render()[1];
    if (work.type !== 'work_group') throw new Error('Missing work');
    work.deferred!.setVisible!(true, false);
    await vi.waitFor(() => expect([...view.getSnapshot().details.values()].every((state) => state.complete)).toBe(true));
    const current = rows.map((item) => item.id === 'id-5' ? { ...item, content: JSON.stringify({ xdt_image_url: 'cindy-media://blobs/image.png' }) } : item);
    const snapshot = { ...view.getSnapshot(), items: projectHistoryView(current, false) };
    const output = buildMobileHistoryRenderItems({ view, snapshot, messages: [], streaming: false, sessionId: 'session' });
    const tools = (items: MobileMessageRenderItem[]): string[] => items.flatMap((item): string[] => item.type === 'work_group' ? tools(item.children)
      : item.type === 'tool_group' || item.type === 'tool_media' ? item.tools.map((tool) => tool.source.clientId) : []);
    expect(tools(output)).toContain('client-1');
    expect(tools(output).filter((id) => id === 'client-1')).toHaveLength(1);
    expect(tools(output)).not.toContain('client-7');
    expect(outline(output)).toEqual(outline(buildMobileMessageRenderItems(current)));
    view.setActive(false);
  });

  it('uses current visible source rows when an old detail range becomes a media result', async () => {
    const rows = [row(0, 'user', 'Work'), thought(1), call(2), row(3, 'tool_result', 'pending', 'tool-2'), row(4, 'assistant', 'Done')];
    const { view, render } = harness(rows);
    await view.refresh();
    const work = render()[1];
    if (work.type !== 'work_group') throw new Error('Missing work');
    work.deferred!.setVisible!(true, false);
    await vi.waitFor(() => expect([...view.getSnapshot().details.values()].every((state) => state.complete)).toBe(true));
    const current = rows.map((item) => item.id === 'id-3' ? { ...item, content: JSON.stringify({ xdt_image_url: 'cindy-media://blobs/image.png' }) } : item);
    const snapshot = { ...view.getSnapshot(), items: projectHistoryView(current, false) };
    const output = buildMobileHistoryRenderItems({ view, snapshot, messages: [], streaming: false, sessionId: 'session' });
    expect(outline(output)).toEqual(outline(buildMobileMessageRenderItems(current)));
    view.setActive(false);
  });

  it('keeps true child-agent ownership and untagged paired results intact', async () => {
    const rows = [row(0, 'user', 'Work'), call(1, 'Agent', 'agent'),
      { ...call(2, 'Read', 'child-tool'), agentMeta: { parentUuid: 'agent' } },
      row(3, 'tool_result', 'child result', 'child-tool'),
      { ...row(4, 'assistant', 'child answer'), agentMeta: { parentUuid: 'agent' } },
      row(5, 'tool_result', 'agent done', 'agent'), row(6, 'assistant', 'Done')];
    const { view, render } = harness(rows);
    await view.refresh();
    expect(render().find((item) => item.type === 'subagent_group'))
      .toEqual(buildMobileMessageRenderItems(rows).find((item) => item.type === 'subagent_group'));
    view.setActive(false);
  });

  it.each([
    ['media inside a contiguous tool segment', [row(0, 'user', 'Work'), call(1), row(2, 'tool_result', 'ok', 'tool-1'),
      call(3), row(4, 'tool_result', JSON.stringify({ xdt_image_url: 'cindy-media://blobs/image.png' }), 'tool-3'),
      call(5), row(6, 'tool_result', 'ok', 'tool-5'), row(7, 'assistant', 'Done')]],
    ['progress and source-code markers', [row(0, 'user', 'Work'), row(1, 'assistant', 'Checking'), call(2),
      row(3, 'tool_result', 'source contains <tool_use_error> and cindy-media:', 'tool-2'), thought(4),
      row(5, 'assistant', 'Next'), call(6), row(7, 'tool_result', 'ok', 'tool-6'), row(8, 'assistant', 'Done')]],
    ['pure actions', [row(0, 'user', 'Work'), thought(1), call(2), row(3, 'tool_result', 'ok', 'tool-2'), row(4, 'assistant', 'Done')]],
    ['omitted thinking', [row(0, 'user', 'Work'), row(1, 'thinking', { text: '', durationMs: 0 }), row(2, 'assistant', 'Done')]],
    ['omitted thinking before action', [row(0, 'user', 'Work'), row(1, 'thinking', { text: '', durationMs: 0 }), call(2), row(3, 'assistant', 'Done')]],
    ['late result after progress', [row(0, 'user', 'Work'), call(1), row(2, 'assistant', 'Checking'), row(3, 'tool_result', 'ok', 'tool-1'), row(4, 'assistant', 'Done')]],
    ['Workflow and delivery prose', [row(0, 'user', 'Work'), thought(1), call(2, 'Workflow'), row(3, 'tool_result', 'done', 'tool-2'),
      row(4, 'assistant', '# Deliverable\nKeep this visible'), thought(5), row(6, 'assistant', 'Done')]],
    ['explicit user boundary', [row(0, 'user', 'First'), thought(1), row(2, 'assistant', 'Done'), row(3, 'user', 'Second'), thought(4), row(5, 'assistant', 'Done')]],
  ] as const)('keeps the same group identities and nesting: %s', async (_name, fixture) => {
    const rows = [...fixture];
    for (const lazyDetails of [false, true]) {
    const { view, render, details } = harness(rows, false, lazyDetails);
    await view.refresh();
    expect(outline(render())).toEqual(outline(buildMobileMessageRenderItems(rows, { isSessionStreaming: false })));
    expect(details).not.toHaveBeenCalled();
    view.setActive(false);
    }
  });

  it('opens only the chosen inner group, reads all pages, and retains the outer hierarchy', async () => {
    const rows = [row(0, 'user', 'Work'), row(1, 'assistant', 'Checking'), thought(2), call(3),
      row(4, 'tool_result', 'ok', 'tool-3'), thought(5), row(6, 'assistant', 'Next'), thought(7), row(8, 'assistant', 'Done')];
    const { view, render, details } = harness(rows);
    await view.refresh();
    const outer = render()[1];
    expect(outer.type).toBe('work_group');
    if (outer.type !== 'work_group') throw new Error('Missing outer group');
    expect(outer.deferred).toBeUndefined();
    const inner = outer.children.find((item) => item.type === 'work_group');
    if (inner?.type !== 'work_group') throw new Error('Missing inner group');
    const release = inner.deferred!.setVisible!(true, false);
    await vi.waitFor(() => expect([...view.getSnapshot().details.values()].every((state) => state.complete)).toBe(true));
    expect(details).toHaveBeenCalledTimes(2);
    expect(view.getSnapshot().expanded.size).toBe(1);
    expect(outline(render())).toEqual(outline(buildMobileMessageRenderItems(rows, { isSessionStreaming: false })));
    const loaded = render()[1];
    if (loaded.type !== 'work_group') throw new Error('Missing loaded group');
    const loadedInner = loaded.children.find((item) => item.type === 'work_group');
    if (loadedInner?.type !== 'work_group') throw new Error('Missing loaded inner group');
    expect(loadedInner.children.length).toBeGreaterThan(0);
    release();
    await view.refresh();
    expect(details).toHaveBeenCalledTimes(2);
    expect(view.getSnapshot().expanded.size).toBe(0);
    view.setActive(false);
  });

  it('uses the same bounded detail reader for desktop preview without opening the full range', async () => {
    const rows = [row(0, 'user', 'Work'), ...Array.from({ length: 12 }, (_, index) => thought(index + 1))];
    const { view, render, details } = harness(rows, true);
    await view.refresh();
    const group = render()[1];
    if (group.type !== 'work_group') throw new Error('Missing active group');
    group.deferred!.setVisible!(false, false);
    expect(details).not.toHaveBeenCalled();
    group.deferred!.setVisible!(false, true);
    await vi.waitFor(() => expect(details).toHaveBeenCalledTimes(3));
    const state = [...view.getSnapshot().details.values()][0];
    expect(state.messages.map((item) => item.id)).toEqual(rows.slice(-5).map((item) => item.id));
    expect([...view.getSnapshot().expanded]).toEqual([`preview-work-client-1`]);
    group.deferred!.setVisible!(false, false);
    view.setActive(false);
  });
});


it.each([true, false])('loads a folded subagent only on expansion while retaining the visible turn (running=%s)', async (streaming) => {
  const agent = { ...call(1, 'Agent', 'a'), content: { toolName: 'Agent', toolUseId: 'a', input: { description: 'Inspect' } } };
  const children = Array.from({ length: 40 }, (_, i) => ({ ...thought(i + 2), agentMeta: { parentUuid: 'a' } }));
  const rows = [row(0, 'user', 'Investigate'), agent, ...children, row(42, 'assistant', 'Visible response')];
  const { view, details, render } = harness(rows, streaming, true);
  await view.refresh();
  expect(details).not.toHaveBeenCalled();
  const first = render();
  expect(first.some((item) => item.type === 'message' && item.message.body === 'Visible response')).toBe(true);
  const card = first.find((item) => item.type === 'subagent_group');
  if (card?.type !== 'subagent_group') throw new Error('missing card');
  expect(card.childItems).toEqual([]);
  expect(card.status).toBe(streaming ? 'running' : 'completed');
  expect(card.deferred).toBeDefined();
  card.deferred!.toggle();
  await vi.waitFor(() => expect(view.getSnapshot().details.get(card.deferred!.key!)?.complete).toBe(true));
  expect(details).toHaveBeenCalledTimes(20);
  const expanded = render().find((item) => item.type === 'subagent_group');
  expect(expanded?.type === 'subagent_group' && expanded.childItems.length).toBeGreaterThan(0);
  expect(expanded?.type === 'subagent_group' && expanded.deferred?.loading).toBe(false);
  if (expanded?.type === 'subagent_group' && expanded.deferred) {
    const pending = { ...expanded, deferred: { ...expanded.deferred, loading: true } };
    const reconciled = reconcileMobileMessageRenderItems([pending], [expanded]);
    expect(reconciled[0]).toBe(expanded);
  }
  view.setActive(false);
});

it.each([false, true])('selects visible rows without reading unused raw bodies (ready=%s)', async ready => {
  const { view } = harness([row(10, 'assistant', 'Cached answer')]);
  if (ready) await view.refresh();
  const prefixCache = { current: null as ReturnType<typeof buildMobileStreamingRenderWindow>['prefix'] };
  const warmed = [row(0, 'user', 'First'), row(1, 'assistant', 'Done'), row(2, 'user', 'Next'),
    { ...row(3, 'assistant', 'Streaming'), agentMeta: { isStreaming: true } }];
  buildMobileStreamingRenderWindow({ cacheKey: 'en', messages: warmed,
    options: { sessionId: 'session', isSessionStreaming: true }, prefixCache });
  expect(prefixCache.current).not.toBeNull();
  const readRawBody = vi.fn(() => 'Raw answer');
  const raw = row(4, 'assistant', '');
  Object.defineProperty(raw, 'content', { get: readRawBody });
  const result = buildMobileSessionRenderWindow({
    raw: { cacheKey: 'en', messages: [raw], options: { sessionId: 'session' }, prefixCache },
    history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session' },
  });
  expect(result.items).toMatchObject([{ type: 'message', message: { body: ready ? 'Cached answer' : 'Raw answer' } }]);
  expect(result.diffCount).toBe(0);
  expect(result.prefix).toBeNull();
  expect(result.stablePrefixItemCount).toBe(0);
  if (ready) {
    expect(readRawBody).not.toHaveBeenCalled();
    expect(prefixCache.current).toBeNull();
  } else {
    expect(readRawBody).toHaveBeenCalled();
  }
  view.setActive(false);
});

it('matches a live error by instance before persistence and rejects a conflicting receipt with the same summary', () => {
  const error = '400: image rejected';
  const live = { message: error, errorInstanceId: 'current', clientId: null, errorDetails: '400 {"request_id":"req_live"}' };
  const saved = { ...live, clientId: 'row' };
  const projection = { error, errorInstanceId: 'current' };
  expect(matchMobileTerminalError(projection, live)).toBe(live);
  expect(matchMobileTerminalError({ ...projection, errorInstanceId: 'next' }, saved)).toBeNull();
  expect(matchMobileTerminalError({ ...projection, errorPersistId: 'other' }, saved)).toBeNull();
  expect(matchMobileTerminalError(projection, { ...saved, errorInstanceId: undefined })).toBeNull();
  expect(matchMobileTerminalError({ error, errorPersistId: 'row' }, saved)).toBe(saved);
  expect(matchMobileTerminalError({ error: null }, saved)).toBeNull();
});

it.each([false, true])('binds Pi SDK details to the hidden active error row (history=%s)', async ready => {
  const message = '400: image rejected';
  const sdkError = '400 {"error":{"message":"image rejected"},"request_id":"req_current"}';
  const rows = [row(0, 'error', { message, sdkError: sdkError.replace('current', 'old') }),
    row(1, 'user', 'Next'), row(2, 'error', { message, sdkError })];
  const { view } = harness(rows);
  if (ready) await view.refresh();
  const render = (clientId?: string, errorInstanceId?: string) => buildMobileSessionRenderWindow({
    history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session' },
    raw: { cacheKey: 'en', messages: rows, options: { sessionId: 'session' } },
    activeError: { message, clientId, errorInstanceId },
  });
  try {
    expect(render('client-2').activeErrorDetails).toBe(sdkError);
    expect(render('other').activeErrorDetails).toBeUndefined();
    expect(render().activeErrorDetails).toBe(sdkError);
    expect(render(undefined, 'new-instance').activeErrorDetails).toBeUndefined();
    expect(render('client-2', 'current-instance').activeErrorDetails).toBe(sdkError);
  } finally { view.setActive(false); }
});

it('deduplicates a cold history tail against the live projection without a terminal event', async () => {
  const error = { message: 'Third-party quota reached.', reason: 'acp-usage-limit' };
  const rows = [row(0, 'user', 'Earlier'), row(1, 'error', error), row(2, 'user', 'Next'),
    { ...row(3, 'assistant', ''), agentMeta: { modelChange: { modelOnly: true, fromModel: 'a', toModel: 'b' } } },
    { ...row(4, 'error', error), agentMeta: { replyToClientId: 'client-2' } }];
  const { view } = harness(rows);
  await view.refresh();
  const render = (activeError?: { message: string; reason?: string; clientId?: string; targetClientId?: string }) =>
    buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session' },
      raw: { cacheKey: 'en', messages: [], options: { sessionId: 'session' } },
      activeError,
    }).items.flatMap(item => item.type === 'message' && item.message.role === 'error' ? [item.message.source.clientId] : []);
  try {
    expect(render(error)).toEqual(['client-1']);
    expect(render({ ...error, clientId: 'client-4' })).toEqual(['client-1']);
    expect(render({ ...error, clientId: 'new-error' })).toEqual(['client-1', 'client-4']);
    expect(render({ ...error, targetClientId: 'client-5' })).toEqual(['client-1', 'client-4']);
    expect(render({ ...error, reason: 'other' })).toEqual(['client-1', 'client-4']);
    expect(render({ message: 'Another error' })).toEqual(['client-1', 'client-4']);
    expect(render()).toEqual(['client-1', 'client-4']);
  } finally { view.setActive(false); }
});

it.each([false, true])('hides only the live error identity and restores history when cleared (history=%s)', async ready => {
  const rows = [row(0, 'user', 'Earlier request'),
    row(1, 'error', { message: 'No capacity' }),
    row(2, 'user', 'Current request'),
    row(3, 'error', { message: 'No capacity' }),
    row(4, 'user', CONTINUE_AFTER_ERROR_PROMPT)];
  const { view } = harness(rows);
  if (ready) await view.refresh();
  const render = (activeErrorClientId: string | null) => buildMobileSessionRenderWindow({
    history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session' },
    raw: { cacheKey: 'en', messages: rows, options: { sessionId: 'session' } },
    activeError: activeErrorClientId ? { message: 'No capacity', clientId: activeErrorClientId } : null,
  }).items.filter(item => item.type === 'message' && item.message.role === 'error')
    .map(item => item.type === 'message' ? item.message.source.clientId : '');
  try {
    expect(render('client-3')).toEqual(['client-1']);
    expect(render(null)).toEqual(['client-1', 'client-3']);
  } finally { view.setActive(false); }
});

it.each([
  { ready: true, delivery: 'steer' as const },
  { ready: true, delivery: 'enqueue' as const },
  { ready: false, delivery: 'steer' as const },
  { ready: false, delivery: 'enqueue' as const },
])('places answered async mid-work Q/A at answer slot and excludes human wait from work durations (history=$ready, delivery=$delivery)', async ({ ready, delivery }) => {
  const base = Date.parse('2026-09-08T00:00:00Z');
  const at = (sec: number) => new Date(base + sec * 1000).toISOString();
  const make = (id: string, role: RemoteMessage['role'], content: unknown, sec: number, agentMeta: Record<string, unknown> | null = null): RemoteMessage => ({
    id, clientId: id, sessionId: 'session', role, content, toolUseId: null, createdAt: at(sec), agentMeta,
  });
  const reqId = 'async-question:mid-1';
  const rows: RemoteMessage[] = [
    make('u1', 'user', '帮我完成改造', 0),
    make('th1', 'thinking', { text: '初步调研', durationMs: 10_000, finishedAt: base + 15_000 }, 5),
    make('ask1', 'ask_user', {
      requestId: reqId,
      questions: [{ id: reqId, question: '是否照此开工？' }],
      status: 'answered',
      answers: { [reqId]: '照此开工' },
    }, 16, { autoReviewUserText: { text: 'Clarifications:\n- 照此开工', acceptedAt: base + 300_000 } }),
    make('th2', 'thinking', { text: '继续准备', durationMs: 100_000, finishedAt: base + 120_000 }, 20),
    make(`question-reply:answered:${reqId}:deadbeef`, 'user', '> 是否照此开工？\n\n照此开工', 300, delivery === 'steer' ? { delivery: 'steer' } : null),
    make('th3', 'thinking', { text: '按确认方案实现', durationMs: 25_000, finishedAt: base + 330_000 }, 305),
    make('a1', 'assistant', '已按确认方案完成改造。', 340, { turnCompleted: true }),
  ];
  const { view } = harness(rows, false, true);
  if (ready) await view.refresh();
  try {
    const result = buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session' },
      raw: { cacheKey: 'zh-CN', messages: rows, options: { sessionId: 'session' } },
    });
    const summary = result.items.map((item) => item.type === 'work_group'
      ? { type: 'work_group', durationMs: item.durationMs }
      : item.type === 'message'
        ? { type: 'message', kind: item.message.kind, clientId: item.message.source.clientId }
        : { type: item.type });
    expect(summary.map((item) => item.type === 'message' ? `${item.kind}:${item.clientId}` : item.type))
      .toEqual(['user:u1', 'work_group', 'ask_user:ask1', 'work_group', 'assistant:a1']);
    const workGroups = result.items.filter((item) => item.type === 'work_group');
    expect(workGroups[0]?.type === 'work_group' ? workGroups[0].durationMs : undefined).toBe(120_000);
    expect(workGroups[1]?.type === 'work_group' ? workGroups[1].durationMs : undefined).toBe(40_000);
  } finally {
    view.setActive(false);
  }
});

it.each([true, false])('excludes human wait from post-answer work after sync ask_user (history=%s)', async (ready) => {
  const base = Date.parse('2026-09-08T00:00:00Z');
  const at = (sec: number) => new Date(base + sec * 1000).toISOString();
  const make = (id: string, role: RemoteMessage['role'], content: unknown, sec: number, agentMeta: Record<string, unknown> | null = null): RemoteMessage => ({
    id, clientId: id, sessionId: 'session', role, content, toolUseId: null, createdAt: at(sec), agentMeta,
  });
  const rows: RemoteMessage[] = [
    make('u1', 'user', '修复问题', 0),
    make('th1', 'thinking', { text: '排查中', durationMs: 110_000, finishedAt: base + 120_000 }, 10),
    make('ask1', 'ask_user', {
      requestId: 'sync-1',
      questions: [{ id: 'sync-1', question: '确认方案？' }],
      status: 'answered',
      answers: { 'sync-1': '照此开工' },
    }, 120, { autoReviewUserText: { text: 'Clarifications:\n- 照此开工', acceptedAt: base + 360_000 } }),
    make('th2', 'thinking', { text: '实施修复', durationMs: 25_000, finishedAt: base + 386_000 }, 361),
    make('a1', 'assistant', '修复完成。', 390, { turnCompleted: true }),
  ];
  const { view } = harness(rows, false, true);
  if (ready) await view.refresh();
  try {
    const result = buildMobileSessionRenderWindow({
      history: { view, snapshot: view.getSnapshot(), messages: [], streaming: false, sessionId: 'session' },
      raw: { cacheKey: 'zh-CN', messages: rows, options: { sessionId: 'session' } },
    });
    const workGroups = result.items.filter((item) => item.type === 'work_group');
    expect(result.items.map((item) => item.type === 'message' ? `${item.message.kind}:${item.message.source.clientId}` : item.type))
      .toEqual(['user:u1', 'work_group', 'ask_user:ask1', 'work_group', 'assistant:a1']);
    expect(workGroups[0]?.type === 'work_group' ? workGroups[0].durationMs : undefined).toBe(120_000);
    expect(workGroups[1]?.type === 'work_group' ? workGroups[1].durationMs : undefined).toBe(30_000);
  } finally {
    view.setActive(false);
  }
});

it('relocates an async ask_user when streaming prefix cache spans its reply', () => {
  const base = Date.parse('2026-09-08T00:00:00Z');
  const at = (sec: number) => new Date(base + sec * 1000).toISOString();
  const make = (id: string, role: RemoteMessage['role'], content: unknown, sec: number, agentMeta: Record<string, unknown> | null = null): RemoteMessage => ({
    id, clientId: id, sessionId: 'session', role, content, toolUseId: null, createdAt: at(sec), agentMeta,
  });
  const reqId = 'async-question:stream-1';
  const prefixCache = { current: null as ReturnType<typeof buildMobileStreamingRenderWindow>['prefix'] };
  const rows: RemoteMessage[] = [
    make('u0', 'user', '第一轮', 0),
    make('a0', 'assistant', '第一轮回复', 5, { turnCompleted: true }),
    make('u1', 'user', '第二轮', 10),
    make('ask1', 'ask_user', {
      requestId: reqId,
      questions: [{ id: reqId, question: '继续吗？' }],
      status: 'answered',
      answers: { [reqId]: '照此开工' },
    }, 15),
    make('proposal', 'assistant', '这是提案正文', 20, { turnCompleted: true }),
    make(`question-reply:answered:${reqId}:abc`, 'user', '> 继续吗？\n\n照此开工', 60),
    make('stream', 'assistant', '正在开工…', 65, { isStreaming: true }),
  ];
  const window = buildMobileStreamingRenderWindow({
    cacheKey: 'zh-CN',
    messages: rows,
    options: { sessionId: 'session', isSessionStreaming: true },
    prefixCache,
  });
  const ids = window.items
    .filter((item) => item.type === 'message')
    .map((item) => item.type === 'message' ? `${item.message.kind}:${item.message.source.clientId}` : '');
  expect(ids).toEqual(['user:u0', 'assistant:a0', 'user:u1', 'assistant:proposal', 'ask_user:ask1', 'assistant:stream']);

  const token = {};
  const cachedBeforeReply: RemoteMessage[] = [
    make('u0', 'user', '第一轮', 0),
    make('ask1', 'ask_user', {
      requestId: reqId,
      questions: [{ id: reqId, question: '继续吗？' }],
      status: 'answered',
      answers: { [reqId]: '照此开工' },
    }, 15),
    make('a0', 'assistant', '第一轮回复', 20, { turnCompleted: true }),
    make('u1', 'user', '第二轮', 30),
    make('stream', 'assistant', '正在开工…', 35, { isStreaming: true }),
  ];
  const cachedPrefix = buildMobileStreamingRenderWindow({
    cacheKey: 'zh-CN',
    messages: cachedBeforeReply,
    messageStructureToken: token,
    messageStructureChangedIndexes: new Set([4]),
    options: { sessionId: 'session', isSessionStreaming: true },
  });
  expect(cachedPrefix.prefix?.mode).toBe('history');
  const withTailReply = [
    ...cachedBeforeReply.slice(0, 4),
    make(`question-reply:answered:${reqId}:abc`, 'user', '> 继续吗？\n\n照此开工', 60),
    make('stream', 'assistant', '正在开工…', 65, { isStreaming: true }),
  ];
  const afterReply = buildMobileStreamingRenderWindow({
    cacheKey: 'zh-CN',
    messages: withTailReply,
    messageStructureToken: token,
    messageStructureChangedIndexes: new Set([4, 5]),
    options: { sessionId: 'session', isSessionStreaming: true },
    previousPrefix: cachedPrefix.prefix,
  });
  const afterIds = afterReply.items
    .filter((item) => item.type === 'message')
    .map((item) => item.type === 'message' ? `${item.message.kind}:${item.message.source.clientId}` : '');
  expect(afterIds).toEqual(['user:u0', 'assistant:a0', 'user:u1', 'ask_user:ask1', 'assistant:stream']);
});


it('does not close a running root turn when expanding subagent user details', async () => {
  const report = { ...row(1, 'assistant', '## Summary\n\n- First result\n- Second result'), agentMeta: { turnCompleted: true } };
  const agent = { ...call(2, 'Agent', 'agent-1'), content: { toolName: 'Agent', toolUseId: 'agent-1', input: { description: 'Inspect' } } };
  const rows = [
    row(0, 'user', 'Investigate'),
    report,
    agent,
    { ...row(3, 'user', 'Child request'), agentMeta: { parentUuid: 'agent-1' } },
    { ...row(4, 'assistant', 'Child progress'), agentMeta: { parentUuid: 'agent-1', isStreaming: true } },
  ];
  const { view, details, render } = harness(rows, true, true);
  const finalKeys = (items: readonly MobileMessageRenderItem[]): string[] => items.flatMap(item => {
    if (item.type === 'message') return item.message.isTurnFinalAssistant ? [item.message.key] : [];
    if (item.type === 'work_group') return finalKeys(item.children);
    if (item.type === 'subagent_group') return finalKeys(item.childItems);
    return [];
  });
  try {
    await view.refresh();
    const collapsed = render();
    expect(finalKeys(collapsed)).toEqual([]);
    expect(details).not.toHaveBeenCalled();
    const card = collapsed.find(item => item.type === 'subagent_group');
    if (card?.type !== 'subagent_group' || !card.deferred) throw new Error('Missing deferred subagent');
    card.deferred.toggle();
    await vi.waitFor(() => expect(view.getSnapshot().details.get(card.deferred!.key!)?.complete).toBe(true));
    expect(finalKeys(buildMobileMessageRenderItems(rows, { isSessionStreaming: true }))).toEqual([]);
    expect(finalKeys(render())).toEqual([]);
  } finally {
    view.setActive(false);
  }
});

it('propagates hasRunningTools and host workLines onto reopened folded work groups before details load', async () => {
  const bgTool = {
    ...row(1, 'tool_use', { toolUseId: 'bg-1', toolName: 'Bash', input: { command: 'grep -rn timeout .' } }),
    toolUseId: 'bg-1',
  };
  const answer = row(2, 'assistant', '我已经先给出结论。');
  const rows: RemoteMessage[] = [row(0, 'user', 'check'), bgTool, answer];
  const projected = projectHistoryView(rows, true);
  const work = projected[1];
  if (work?.type !== 'work') throw new Error('Expected work item');
  work.summary.lines = [{
    kind: 'tool',
    key: 'm1',
    toolName: 'Bash',
    descriptor: { kind: 'command', toolName: 'Bash', command: 'grep -rn timeout .' },
    status: 'running',
  }];

  const details = vi.fn(async () => ({ version: 1 as const, messages: [], nextCursor: null, hasMore: false }));
  const view = new HistoryViewController<RemoteMessage>({
    page: async () => ({ version: 1, items: projected, nextCursor: null, hasMore: false }),
    details,
    expanded: async () => {},
  });
  view.setActive(true);
  try {
    await view.refresh();
    const items = buildMobileHistoryRenderItems({
      view,
      snapshot: view.getSnapshot(),
      messages: [],
      streaming: true,
      sessionId: 's1',
    });
    const group = items[1];
    expect(group?.type).toBe('work_group');
    if (group?.type !== 'work_group') throw new Error('Expected work_group');
    expect(group.isStreaming).toBe(false);
    expect(group.hasRunningTools).toBe(true);
    expect(group.deferred?.hasRunningTools).toBe(true);
    expect(group.deferred?.lines?.map((line) => line.key)).toEqual(['m1']);
    expect(details).not.toHaveBeenCalled();
  } finally {
    view.setActive(false);
  }
});
