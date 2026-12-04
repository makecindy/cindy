import { describe, expect, it, vi } from 'vitest';
import { HistoryViewController, historyAfter, historyWorkSummaries, projectHistoryView, type HistoryWorkReference } from '@cindy/maker-shared/message-window';
import { buildMobileHistoryRenderItems, buildMobileSessionRenderWindow, mobileSessionHistoryBoundary } from '../session/mobileHistoryRender';
import { buildMobileMessageRenderItems, type MobileMessageRenderItem } from '../session/messageRenderModel';
import type { RemoteMessage } from '../session/types';
import { reconcileMobileMessageRenderItems } from '../session/messageRenderReconcile';
import { buildMobileStreamingRenderWindow } from '../session/messageRenderStreamingCache';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { shouldRestoreMobileReadingPosition } from '../session/messageReadingPosition';
import { companionConversationItems } from '../session/companionConversationPresentation';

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

describe('remote history preserves original folding', () => {
  // Unit #14561: cold projection can prove advancement across identity domains
  // without keeping or loading activity details, even beyond the previous leaf.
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

  // Unit #14561: /context is visible in the raw list, but cannot become
  // the identity a later confirmed work summary is compared with.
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

  // Unit #14561: the cold outline lacks the raw work row, but a displayed
  // optimistic user message is still the same reading tail after persistence.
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

  // #14561: stored replies can start before a preceding thinking range
  // finishes. Only the source order is evidence of reading-tail movement.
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
      // A future-dated raw row not in the history order must not win, and
      // removing the reply returns to a known predecessor, not a new tail.
      const stray = { ...row(3, 'assistant', 'Unordered'), createdAt: new Date(finishedAt + 1000).toISOString() };
      const earlier = window([question, stray]).readingTail;
      expect(earlier?.storedId).toBe(thinking.id);
      expect(shouldRestoreMobileReadingPosition({ ...saved, readingTail: advanced }, earlier)).toBe(true);
      expect(details).not.toHaveBeenCalled();
    } finally {
      view.setActive(false);
    }
  });

  // Unit regression for #14561: the same host history must restore a bookmark
  // after its lazy details are dropped, while a new source row in that same
  // group must still take the reader to the latest message.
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
      // Live clock clamping can give a new reply the same time as the folded tail.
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
      // The mirror lacks the folded body. Handoff renders the clamped reply
      // after the work even though the previous raw row is the old question.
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
      // The confirmed raw fallback also contains the original row before the live overlay.
      const rawFallback = harness(rows, false, true);
      expect(shouldRestoreMobileReadingPosition(lastStored, window(rawFallback.view, [...rows, liveReply]).readingTail)).toBe(false);

      // A fresh collapsed host outline can see live work before the local
      // mirror does. Compare both directions across the stored/live boundary.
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

  // Unit regression #14561: a persistence echo assigns a host ID but must
  // not invalidate the reading position saved while the same reply was live.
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

  // A range end can move when thinking finishes, with no new source row.
  // Unit: hydrate that same live thought as a single folded source.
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

  // Unit: ready history previously normalized old message bodies on every delta.
  // Exercise the screen entry; stale/changed history must still invalidate reuse.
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
    reads = 0;
    const next = render({ ...live, content: 'First token and second token' });
    expect(reads).toBe(0);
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
  // #7081: the host outline must agree with raw grouping when progress directly precedes the final.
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
  // Unit: a child inherits the transcript for the model but only its new turns
  // belong on screen. Exercise real rendering with both eager and lazy work.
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
  // Unit: the ordinary-list projection lost the follow-up cutoff. Read and
  // render real history pages with the host's promoted metadata and an ordinary
  // task control. The older page crosses the cutoff exactly at the first turn.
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
  // Regression: mobile's companion projection used to flatten away deferred
  // work after history takeover. Verify the production controller's expansion
  // still reads the original thinking/tool rows and never hides a provider final.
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
    // Durable push before the history refresh must replace the local body, not
    // drop the row or append it after its response.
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

// Unit: existing history rendering tests bypassed the screen's source selection.
// Minimal regression: distinct cached/raw answers with a previously warmed prefix.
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

// Unit regression: the screen's real history/raw renderer must not duplicate a
// live failure when a hidden continuation row follows its persisted record.
// Existing tail-only tests did not cover this non-tail identity.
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
    activeErrorClientId,
  }).items.filter(item => item.type === 'message' && item.message.role === 'error')
    .map(item => item.type === 'message' ? item.message.source.clientId : '');
  try {
    expect(render('client-3')).toEqual(['client-1']);
    expect(render(null)).toEqual(['client-1', 'client-3']);
  } finally { view.setActive(false); }
});

// Unit regression (mid-work async & sync ask_user timeline placement and work duration):
// Root cause: async ask_user stayed at T_ask before concurrent work while its reply row was
// hidden, placeholder.createdAt used endedAtMs (doubling fallback duration), and boundaryTimestamp
// used T_ask (counting human wait time into post-answer work). Existing tests did not exercise
// ask_user across history-view-v1, raw fallback, and streaming prefix cache.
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
    // Pre-answer work ends at 120s (not stretched across 180s human wait to 300s, and never doubled).
    expect(workGroups[0]?.type === 'work_group' ? workGroups[0].durationMs : undefined).toBe(120_000);
    // Post-answer work starts at answer time (300s) and ends at final assistant (340s) = 40s.
    expect(workGroups[1]?.type === 'work_group' ? workGroups[1].durationMs : undefined).toBe(40_000);
  } finally {
    view.setActive(false);
  }
});

// Unit regression: sync mid-work question keeps two work folds around Q/A and excludes human wait
// time from the post-answer work group, and streaming prefix cache does not split async pairs.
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
    // 4-minute human wait (120s..360s) must not inflate the 30s post-answer work group.
    expect(workGroups[1]?.type === 'work_group' ? workGroups[1].durationMs : undefined).toBe(30_000);
  } finally {
    view.setActive(false);
  }
});

// Unit regression: streaming prefix cache must not split an answered async ask_user in the prefix
// from its question-reply:answered: row in the active streaming tail.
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

  // Also verify trusted-prefix invalidation when a cached history prefix holds an unpaired
  // answered async ask_user and its question-reply:answered: arrives later in the streaming tail.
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
