import { describe, expect, it, vi } from 'vitest';
import { HistoryViewController, HistoryViewHandoff, projectHistoryView, nextHistoryCacheReceipt } from '@cindy/maker-shared/message-window';
import { buildMobileHistoryRenderItems } from '../session/mobileHistoryRender';
import { remoteSessionStore } from '../session/remoteSessionStore';
import type { PendingInteraction, RemoteMessage } from '../session/types';

const row = (id: string, streaming = false): RemoteMessage => ({
  id, clientId: id, sessionId: 's', role: id === 'user' ? 'user' : 'assistant',
  content: id === 'user' ? 'question' : 'visible answer', toolUseId: null,
  createdAt: id === 'user' ? '2026-09-08T00:00:00Z' : '2026-09-08T00:00:01Z',
  agentMeta: streaming ? { isStreaming: true } : null,
});

const createHandoff = () => new HistoryViewHandoff<RemoteMessage>((row) => row.agentMeta?.isStreaming === true);

describe('mobile history handoff', () => {
  // A later authoritative read can omit a removed row entirely. Its list receipt
  // must retire even if a separate raw-store deletion push has not arrived yet.
  it.each([false, true])('retires a received body after a newer empty page, including reentry (streamed=%s)', async (streamed) => {
    const readReceipt = nextHistoryCacheReceipt();
    let received = { ...row('answer', streamed), cacheReceipt: nextHistoryCacheReceipt() };
    let hasMore = true;
    const view = new HistoryViewController<RemoteMessage>({
      refreshOnResume: false,
      page: async () => ({ version: 1,
        items: hasMore ? projectHistoryView([{ ...row('user'), createdAt: '2026-09-08T00:00:03Z' }], false) : [],
        hasMore, nextCursor: hasMore ? 'older' : null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined,
    });
    view.setActive(false);
    await view.restoreCachedView(async () => ({ ...view.getSnapshot(), ready: true, readReceipt }));
    const handoff = createHandoff();
    const render = () => {
      const snapshot = view.getSnapshot();
      const state = handoff.reconcile(snapshot, [received]);
      return { state, items: buildMobileHistoryRenderItems({ view, snapshot, messages: state.messages,
        staleTail: state.tail, pendingHandoff: state.pending, streaming: true, sessionId: 's' }) };
    };
    expect(render().state.tail.has('answer')).toBe(true);
    // The raw store finalizes before the authoritative empty read, while its
    // deletion push lags. Both pending and tail must yield to that read.
    received = { ...received, agentMeta: null };
    view.setActive(true);
    await view.refresh();
    // A latest-page window cannot prove an absent older row was deleted.
    expect(render().items.filter(item => item.type === 'message')
      .some(item => item.message.body === 'visible answer')).toBe(true);
    hasMore = false;
    await view.refresh();
    for (const active of [true, false, true]) {
      view.setActive(active);
      const result = render();
      expect(result.state.tail.size).toBe(0);
      expect(result.state.pending.size).toBe(0);
      expect(result.items.filter(item => item.type === 'message')).toEqual([]);
    }
    view.setActive(false);
  });

  // Unit, review #6401: empty reads cannot retire a finalized streaming body
  // received after the read began, or one without comparable receipt evidence.
  // Existing empty-page coverage only exercised a receipt older than the read.
  it.each(['newer', 'unmarked'] as const)('preserves pending content without superseding receipt evidence (%s)', async (receipt) => {
    const view = new HistoryViewController<RemoteMessage>({
      refreshOnResume: false,
      page: async () => ({ version: 1, items: [], hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined,
    });
    view.setActive(false);
    await view.restoreCachedView(async () => ({ ...view.getSnapshot(), ready: true, readReceipt: nextHistoryCacheReceipt() }));
    const handoff = createHandoff();
    let received: RemoteMessage = { ...row('answer', true), cacheReceipt: nextHistoryCacheReceipt() };
    const render = () => {
      const snapshot = view.getSnapshot();
      const state = handoff.reconcile(snapshot, [received]);
      return buildMobileHistoryRenderItems({ view, snapshot, messages: state.messages,
        pendingHandoff: state.pending, staleTail: state.tail, streaming: false, sessionId: 's' })
        .filter(item => item.type === 'message').map(item => item.message.body);
    };
    expect(render()).toEqual(['visible answer']);
    view.setActive(true);
    const reading = view.refresh();
    received = { ...row('answer'), cacheReceipt: receipt === 'newer' ? nextHistoryCacheReceipt() : undefined };
    await reading;
    expect(render()).toEqual(['visible answer']);
    view.setActive(false);
    expect(render()).toEqual(['visible answer']);
  });

  // #6293 orders received bodies by local receipt, not Host timestamps. The
  // renderer must honor that decision too when a late row predates the page tail.
  it.each([true, false])('keeps a received earlier-timestamp answer through cached/fresh history (stale=%s)', async (stale) => {
    const later = { ...row('user'), createdAt: '2026-09-08T00:00:03Z' };
    const readReceipt = nextHistoryCacheReceipt();
    const received = { ...row('answer'), cacheReceipt: nextHistoryCacheReceipt() };
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([received, later], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined,
    });
    view.setActive(false);
    await view.restoreCachedView(async () => ({ items: projectHistoryView([later], false), details: new Map(),
      expanded: new Set(), nextCursor: null, hasMore: false, loading: false, ready: true, error: null, readReceipt }));
    const handoff = createHandoff();
    const render = () => {
      const snapshot = { ...view.getSnapshot(), stale };
      const state = handoff.reconcile(snapshot, [received]);
      return buildMobileHistoryRenderItems({ view, snapshot, messages: state.messages, staleTail: state.tail,
        pendingHandoff: state.pending, streaming: false, sessionId: 's' })
        .filter(item => item.type === 'message').map(item => item.message.source.clientId);
    };
    expect(render()).toEqual(['answer', 'user']);
    view.setActive(true);
    await view.refresh();
    expect(render()).toEqual(['answer', 'user']);
    expect(handoff.reconcile(view.getSnapshot(), [received]).tail.size).toBe(0);
    view.setActive(false);
  });

  // Regression: the Host can save a reply before its final text drains and complete
  // the same row later. A page read between those writes must not cut off the
  // streamed answer. Unit: real handoff + renderer, no network or timers.
  it('keeps a streamed answer while history only has an earlier saved prefix', async () => {
    const question = row('user');
    const finalText = '上游修了以后，这个本地补丁就可以删掉。';
    const savedPrefix = { ...row('answer'), content: '上游修了以' };
    let pageRows: RemoteMessage[] = [question];
    const view = new HistoryViewController<RemoteMessage>({
      refreshOnResume: false,
      page: async () => ({ version: 1, items: projectHistoryView(pageRows, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    view.setActive(true);
    await view.refresh();
    const handoff = createHandoff();
    const render = (raw: RemoteMessage[]) => {
      const snapshot = view.getSnapshot();
      const state = handoff.reconcile(snapshot, raw);
      return {
        pending: state.pending,
        bodies: buildMobileHistoryRenderItems({ view, snapshot, messages: state.messages,
          pendingHandoff: state.pending, staleTail: state.tail, streaming: false, sessionId: 's' })
          .filter(item => item.type === 'message' && item.message.kind === 'assistant')
          .map(item => item.type === 'message' ? item.message.body : ''),
      };
    };
    expect(render([question, { ...row('answer', true), content: { text: '上游修了', isStreaming: true } }]).pending)
      .toEqual(new Set(['answer']));

    pageRows = [question, savedPrefix];
    await view.refresh(false, true);
    const finalized = { ...row('answer'), content: finalText };
    expect(render([question, finalized]).bodies).toEqual([finalText]);

    // History catches up with the completed row: it takes over again.
    pageRows = [question, { ...savedPrefix, content: finalText }];
    await view.refresh(false, true);
    const caughtUp = render([question, finalized]);
    expect(caughtUp.bodies).toEqual([finalText]);
    expect(caughtUp.pending.size).toBe(0);
    view.setActive(false);
  });

  // Regression: an updated list body has the same ID/time as the cached page. The
  // old tail-only rule hid it. Unit: real handoff + renderer, no network or timers.
  it('shows a newer received body in place until a page read after that push takes over', async () => {
    const old = { ...row('answer'), content: 'old answer' };
    const received = { ...old, content: 'updated answer', cacheReceipt: { run: 'cached', order: 2 } };
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([old], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    view.setActive(false);
    await view.restoreCachedView(async () => ({ items: projectHistoryView([old], false),
      details: new Map(), expanded: new Set(), nextCursor: null, hasMore: false,
      loading: false, ready: true, error: null, readReceipt: { run: 'cached', order: 1 } }));
    const handoff = createHandoff();
    const render = (snapshot = view.getSnapshot(), currentHandoff = handoff) => {
      const state = currentHandoff.reconcile(snapshot, [received]);
      return buildMobileHistoryRenderItems({ view, snapshot, messages: state.messages,
        pendingHandoff: state.pending, staleTail: state.tail, streaming: false, sessionId: 's',
      }).filter(item => item.type === 'message').map(item => item.message.body);
    };
    expect(render()).toEqual(['updated answer']);
    // An in-flight page captured before the push must not roll it back either.
    expect(render({ ...view.getSnapshot(), stale: false })).toEqual(['updated answer']);
    // A new receipt can also arrive while the very first page is in flight.
    expect(render({ ...view.getSnapshot(), items: [], stale: false }, createHandoff())).toEqual(['updated answer']);
    // A newer authoritative read is allowed to replace it, even with shorter text.
    expect(render({ ...view.getSnapshot(), stale: false, readReceipt: { run: 'cached', order: 3 } })).toEqual(['old answer']);
    expect(handoff.reconcile(view.getSnapshot(), []).tail.size).toBe(0);
  });

  // A clock correction must not make an old receipt beat every future Host read,
  // including receipts restored from a previous app run.
  it.each([false, true])('retires old receipts after a clock rollback (previous run=%s)', async (previousRun) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(50_000);
    const cachedRead = previousRun ? { run: 'previous-run', order: 1 } : nextHistoryCacheReceipt();
    const receipt = previousRun ? { run: 'previous-run', order: 999_999 } : nextHistoryCacheReceipt();
    const old = { ...row('answer'), content: 'cached body', cacheReceipt: receipt };
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([{ ...row('answer'), content: 'host body' }], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined,
    });
    const handoff = createHandoff();
    const render = () => {
      const snapshot = view.getSnapshot();
      const state = handoff.reconcile(snapshot, [old]);
      return buildMobileHistoryRenderItems({ view, snapshot, messages: state.messages, staleTail: state.tail,
        pendingHandoff: state.pending, streaming: false, sessionId: 's' }).filter(item => item.type === 'message').map(item => item.message.body);
    };
    try {
      view.setActive(false);
      await view.restoreCachedView(async () => ({ items: projectHistoryView([{ ...row('answer'), content: 'older body' }], false),
        details: new Map(), expanded: new Set(), nextCursor: null, hasMore: false, loading: false, ready: true, error: null, readReceipt: cachedRead }));
      expect(render()).toEqual(['cached body']);
      clock.mockReturnValue(100);
      view.setActive(true);
      await view.refresh();
      expect(render()).toEqual(['host body']);
      view.setActive(false);
      expect(render()).toEqual(['host body']); // Leaving the page must not revive the retired receipt.
    } finally { view.setActive(false); clock.mockRestore(); }
  });

  // Unit: separately saved raw (run A) and authoritative page (run B), restored
  // offline in run C. Only an actual C push may supersede B; A cannot be ordered after B.
  it.each([false, true])('does not guess the order of two old runs (current push=%s)', async (currentPush) => {
    const raw = { ...row('answer'), content: 'raw body',
      cacheReceipt: currentPush ? nextHistoryCacheReceipt() : { run: 'run-A', order: 999_999 } };
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => { throw new Error('offline'); },
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined,
    });
    view.setNetworkAvailable(false);
    await view.restoreCachedView(async () => ({ items: projectHistoryView([{ ...row('answer'), content: 'authoritative B' }], false),
      details: new Map(), expanded: new Set(), nextCursor: null, hasMore: false,
      loading: false, ready: true, error: null, readReceipt: { run: 'run-B', order: 1 } }));
    const snapshot = view.getSnapshot();
    const state = createHandoff().reconcile(snapshot, [raw]);
    expect(buildMobileHistoryRenderItems({ view, snapshot, messages: state.messages, staleTail: state.tail,
      pendingHandoff: state.pending, streaming: false, sessionId: 's' })
      .filter(item => item.type === 'message').map(item => item.message.body))
      .toEqual([currentPush ? 'raw body' : 'authoritative B']);
    view.setActive(false);
  });

  it('keeps the live tail below completed text when recovery history has not caught up to that tail', async () => {
    const first = { ...row('A'), content: 'first paragraph' };
    let live = { ...row('B', true), content: 'second paragraph', createdAt: first.createdAt };
    let history = [row('user'), first];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(history, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const handoff = createHandoff();
    const render = () => {
      const state = handoff.reconcile(view.getSnapshot(), [first, live]);
      return buildMobileHistoryRenderItems({ view, snapshot: view.getSnapshot(),
        messages: state.messages, pendingHandoff: state.pending, streaming: true, sessionId: 's',
      }).filter(item => item.type === 'message').map(item => item.message);
    };
    await view.refresh();
    expect(render().map(item => item.source.clientId)).toEqual(['user', 'A', 'B']);
    // A recovery page knows A's host timestamp, but B only exists in the live store.
    // B still has the older provisional timestamp it received before the disconnect.
    history = [row('user'), { ...first, createdAt: '2026-09-08T00:00:02Z', rowid: 42 }];
    view.setActive(false);
    view.setActive(true);
    await view.refresh();
    const recovered = render();
    expect(recovered.map(item => item.source.clientId)).toEqual(['user', 'A', 'B']);
    expect(recovered[2]).toMatchObject({ body: 'second paragraph', isStreaming: true });
    expect(recovered[2].source.createdAt).toBe(first.createdAt);
    live = { ...live, content: 'second paragraph continues' };
    expect(render().map(item => item.body)).toEqual(['question', 'first paragraph', 'second paragraph continues']);
    live = { ...live, agentMeta: null };
    expect(render()[2].isStreaming).not.toBe(true);
    history = [...history, { ...live, createdAt: '2026-09-08T00:00:03Z', rowid: 43 }];
    await view.refresh();
    expect(render().map(item => item.source.clientId)).toEqual(['user', 'A', 'B']);
    expect(handoff.reconcile(view.getSnapshot(), [first, live]).pending.size).toBe(0);
    view.setActive(false);
  });

  it('keeps multiple displayed pending paragraphs in order while persistence overtakes history', async () => {
    const first = row('A');
    const second = { ...row('B', true), createdAt: first.createdAt };
    const third = { ...row('C', true), createdAt: first.createdAt };
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([row('user'), first], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const handoff = createHandoff();
    const render = (raw: RemoteMessage[]) => {
      const state = handoff.reconcile(view.getSnapshot(), raw);
      return buildMobileHistoryRenderItems({ view, snapshot: view.getSnapshot(),
        messages: state.messages, pendingHandoff: state.pending, streaming: true, sessionId: 's',
      }).filter(item => item.type === 'message').map(item => item.message.source.clientId);
    };
    await view.refresh();
    expect(render([first, second])).toEqual(['user', 'A', 'B']);
    const finalized = { ...second, agentMeta: null };
    expect(render([first, finalized, third])).toEqual(['user', 'A', 'B', 'C']);
    // The raw store has received B's durable timestamp and re-sorted its rows.
    // History has neither B nor C yet; both still belong to the displayed live tail.
    const persisted = { ...finalized, createdAt: '2026-09-08T00:00:02Z', rowid: 42 };
    expect(render([first, third, persisted])).toEqual(['user', 'A', 'B', 'C']);
    view.setActive(false);
  });
  it.each([true, false])('keeps text order when history timestamps arrive before live persistence (handoff=%s)', async (useHandoff) => {
    const message = (id: string, second: number, streaming = false): RemoteMessage => ({
      ...row(id, streaming), content: id,
      createdAt: new Date(Date.UTC(2026, 8, 8, 0, 0, second)).toISOString(),
    });
    let history = [message('A', 0)];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(history, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const handoff = createHandoff();
    const provisional = message('B', 0, true);
    const render = (raw: RemoteMessage[]) => {
      const state = useHandoff ? handoff.reconcile(view.getSnapshot(), raw)
        : { messages: raw, pending: new Set<string>() };
      return buildMobileHistoryRenderItems({ view, snapshot: view.getSnapshot(),
        messages: state.messages, pendingHandoff: state.pending, streaming: true, sessionId: 's',
      }).filter(item => item.type === 'message').map(item => item.message.source);
    };
    expect(render([message('A', 0), provisional]).map(item => item.clientId)).toEqual(['A', 'B']);
    history = [message('A', 1), { ...message('B', 2), content: 'older history text', rowid: 42 }];
    await view.refresh();
    const during = render([message('A', 1), provisional]);
    expect(during.map(item => item.clientId)).toEqual(['A', 'B']);
    expect(during[1]).toMatchObject({ content: 'B', createdAt: history[1].createdAt, rowid: 42 });
    expect(provisional.createdAt).toBe(message('B', 0).createdAt);
    expect(history[1].content).toBe('older history text');
    expect(render([message('A', 1), message('B', 2)]).map(item => item.clientId)).toEqual(['A', 'B']);
    view.setActive(false);
  });
  it('retains text finalized before the first history page arrives, including an older provisional time anchor', async () => {
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([row('user')], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const handoff = createHandoff();
    const live = { ...row('answer', true), createdAt: '2026-09-07T23:59:59Z' };
    handoff.reconcile(view.getSnapshot(), [live]);
    const final = { ...live, agentMeta: null };
    handoff.reconcile(view.getSnapshot(), [final]);
    await view.refresh();
    const state = handoff.reconcile(view.getSnapshot(), [final]);
    const output = buildMobileHistoryRenderItems({ view, snapshot: view.getSnapshot(), messages: state.messages,
      pendingHandoff: state.pending, streaming: false, sessionId: 's' });
    expect(JSON.stringify(output)).toContain('visible answer');
    expect(state.pending.has('answer')).toBe(true);
    view.setActive(false);
  });

  it('keeps a displayed answer through finalization, persistence and a stale page until history takes over once', async () => {
    let source = [row('user')];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(source, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const handoff = createHandoff();
    const render = (raw: RemoteMessage[]) => {
      const state = handoff.reconcile(view.getSnapshot(), raw);
      const output = buildMobileHistoryRenderItems({ view, snapshot: view.getSnapshot(),
        messages: state.messages, pendingHandoff: state.pending, streaming: false, sessionId: 's' });
      return { state, output: JSON.stringify(output) };
    };
    expect(render([row('answer', true)]).output).toContain('visible answer');
    // done/tool boundary clears streaming, but persistence/history have not arrived.
    expect(render([row('answer')]).output).toContain('visible answer');
    // A durable push replaces the raw object before the separate history page.
    expect(render([{ ...row('answer'), id: 'db-id', rowid: 42 }]).output).toContain('visible answer');
    await view.refresh();
    expect(render([row('answer')]).output).toContain('visible answer');
    source = [row('user'), { ...row('answer'), content: 'authoritative answer' }];
    await view.refresh();
    const final = render([row('answer')]);
    expect(final.state.pending.size).toBe(0);
    expect(final.state.messages.filter(x => x.clientId === 'answer')).toHaveLength(1);
    expect(final.output).toContain('authoritative answer');
    expect(final.output).not.toContain('visible answer');
    view.setActive(false);
  });

  it('never promotes old durable cache rows and cancels a handoff removed by delete or rewind', async () => {
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([row('user')], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    await view.refresh();
    const handoff = createHandoff();
    expect(handoff.reconcile(view.getSnapshot(), [row('old')]).messages.map(x => x.clientId)).toEqual(['user']);
    handoff.reconcile(view.getSnapshot(), [row('answer', true)]);
    expect(handoff.reconcile(view.getSnapshot(), []).pending.size).toBe(0);
    expect(handoff.reconcile(view.getSnapshot(), [row('answer')]).messages.map(x => x.clientId)).toEqual(['user']);
    handoff.reconcile(view.getSnapshot(), [row('answer', true)]);
    view.reset();
    handoff.reconcile(view.getSnapshot(), []);
    await view.refresh();
    expect(handoff.reconcile(view.getSnapshot(), [row('answer')]).pending.size).toBe(0);
    expect(createHandoff().reconcile(view.getSnapshot(), [row('answer')]).pending.size).toBe(0);
    view.setActive(false);
  });

  it('shows rows received after a stale cached snapshot until the fresh page covers them', async () => {
    const at = (id: string, role: RemoteMessage['role'], second: number, content = id): RemoteMessage => ({
      id, clientId: id, sessionId: 's', role, content, toolUseId: null,
      createdAt: `2026-09-08T00:00:${String(second).padStart(2, '0')}Z`, agentMeta: null,
    });
    const cached = [at('q1', 'user', 0), at('a1', 'assistant', 1)];
    const later = [at('q2', 'user', 5, 'asked on the computer'), at('a2', 'assistant', 6, 'prefetched reply')];
    const local = at('mobile-system-pwd', 'system', 7);
    let release!: () => void;
    const view = new HistoryViewController<RemoteMessage>({
      page: () => new Promise((resolve) => {
        release = () => resolve({ version: 1, items: projectHistoryView([...cached, ...later], false), hasMore: false, nextCursor: null });
      }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    view.setActive(false);
    await view.restoreCachedView(async () => ({
      items: projectHistoryView(cached, false), details: new Map(), expanded: new Set(),
      nextCursor: null, hasMore: false, loading: false, ready: true, error: null,
    }));
    const handoff = createHandoff();
    const render = () => {
      const state = handoff.reconcile(view.getSnapshot(), [...cached, ...later, local]);
      return buildMobileHistoryRenderItems({ view, snapshot: view.getSnapshot(), messages: state.messages,
        pendingHandoff: state.pending, staleTail: state.tail, streaming: false, sessionId: 's',
      }).filter(item => item.type === 'message').map(item => item.message.source.clientId);
    };
    expect(view.getSnapshot().stale).toBe(true);
    expect(render()).toEqual(['q1', 'a1', 'q2', 'a2']);
    view.setActive(true);
    expect(render()).toEqual(['q1', 'a1', 'q2', 'a2']);
    release();
    await view.refresh();
    expect(view.getSnapshot().stale).toBe(false);
    expect(handoff.reconcile(view.getSnapshot(), [...cached, ...later]).tail.size).toBe(0);
    expect(render()).toEqual(['q1', 'a1', 'q2', 'a2']);
    view.setActive(false);
    expect(view.getSnapshot().stale).toBe(true);
  });

  it('keeps a shown tail row when a page read before it arrived replaces the stale snapshot', async () => {
    const at = (id: string, second: number): RemoteMessage => ({
      id, clientId: id, sessionId: 's', role: 'assistant', content: id, toolUseId: null,
      createdAt: `2026-09-08T00:00:0${second}Z`, agentMeta: null,
    });
    let pageRows = [at('a1', 1)];
    const view = new HistoryViewController<RemoteMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(pageRows, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    view.setActive(false);
    await view.restoreCachedView(async () => ({ items: projectHistoryView([at('a1', 1)], false), details: new Map(),
      expanded: new Set(), nextCursor: null, hasMore: false, loading: false, ready: true, error: null }));
    const handoff = createHandoff();
    const reply = at('reply', 5);
    expect(handoff.reconcile(view.getSnapshot(), [at('a1', 1), reply]).tail).toEqual(new Set(['reply']));
    // The Host read its latest page before the reply was saved.
    view.setActive(true);
    await view.refresh();
    expect(view.getSnapshot().stale).toBe(false);
    const fresh = handoff.reconcile(view.getSnapshot(), [at('a1', 1), reply]);
    expect(fresh.messages.map((row) => row.clientId)).toEqual(['a1', 'reply']);
    // Covered by history: leaves the tail. Removed from the raw store: not revived.
    pageRows = [at('a1', 1), reply];
    await view.refresh(false, true);
    expect(handoff.reconcile(view.getSnapshot(), [at('a1', 1), reply]).tail.size).toBe(0);
    expect(handoff.reconcile(view.getSnapshot(), [at('a1', 1)]).messages.map((row) => row.clientId)).toEqual(['a1', 'reply']);
    view.setActive(false);
  });

  // Unit regression (mobile live ask_user submit under history-view-v1):
  // Root cause: beginOptimisticInteractionDismiss hid InteractionPanel without updating the
  // ask_user row, and HistoryViewHandoff ignored ask_user rows, causing disappearance or an
  // "unanswered" flash until the debounced refresh returned. Existing handoff tests only
  // covered user/assistant rows. Minimal failing input: a pending ask_user in (or absent from)
  // a ready snapshot submitted via remoteSessionStore.
  it.each([true, false])('shows answered ask_user immediately on submit and rolls back on failure (inSnapshot=%s)', async (inSnapshot) => {
    remoteSessionStore.clear();
    const sessionId = 's-ask-live';
    const requestId = 'req-sync-1';
    const persistId = 'ask-persist-1';
    const questions = [{ id: 'q1', question: '按这个方案开工吗？', options: [{ label: '照此开工' }] }];
    const pendingInteraction: PendingInteraction = {
      persistId,
      request: { kind: 'ask_user_question', requestId, questions },
    };
    const userRow: RemoteMessage = {
      id: 'u1', clientId: 'u1', sessionId, role: 'user', content: '帮我改造', toolUseId: null,
      createdAt: '2026-09-08T00:00:00Z', agentMeta: null,
    };
    const pendingAskRow: RemoteMessage = {
      id: persistId, clientId: persistId, sessionId, role: 'ask_user',
      content: { requestId, questions, status: 'pending', answers: null },
      toolUseId: null, createdAt: '2026-09-08T00:00:10Z', agentMeta: null,
    };
    let pageRows: RemoteMessage[] = inSnapshot ? [userRow, pendingAskRow] : [userRow];
    const view = new HistoryViewController<RemoteMessage>({
      refreshOnResume: false,
      page: async () => ({ version: 1, items: projectHistoryView(pageRows, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const handoff = createHandoff();
    const renderAskBodies = () => {
      const snapshot = view.getSnapshot();
      const raw = remoteSessionStore.getMessages(sessionId);
      const state = handoff.reconcile(snapshot, raw);
      const pendingIds = new Set(
        remoteSessionStore.getPendingInteractions(sessionId)
          .filter((item) => item.request.kind === 'ask_user_question')
          .map((item) => String(item.request.requestId)),
      );
      return buildMobileHistoryRenderItems({
        view, snapshot, messages: state.messages, staleTail: state.tail, pendingHandoff: state.pending,
        pendingQuestionIds: pendingIds, streaming: true, sessionId,
      }).filter((item) => item.type === 'message' && item.message.kind === 'ask_user')
        .map((item) => item.type === 'message' ? item.message.body : '');
    };
    try {
      view.setActive(true);
      await view.refresh();
      remoteSessionStore.setPendingInteractions(sessionId, [pendingInteraction]);
      expect(renderAskBodies()).toEqual([]);

      // Optimistic submit: answered Q/A appears immediately with zero disappearance or "unanswered" flash.
      remoteSessionStore.beginOptimisticInteractionDismiss(sessionId, requestId, {
        item: pendingInteraction,
        decision: { kind: 'ask_user_question', answers: { q1: '照此开工' } },
      });
      expect(renderAskBodies()).toEqual(['Q: 按这个方案开工吗？\nA: 照此开工']);

      // Failed submit rolls back cleanly: card returns to pending and stream hides the pending row again.
      remoteSessionStore.settleOptimisticInteractionDismiss(sessionId, requestId, {
        kind: 'restore',
        item: pendingInteraction,
      });
      expect(remoteSessionStore.getPendingInteractions(sessionId).map((i) => i.request.requestId)).toEqual([requestId]);
      expect(renderAskBodies()).toEqual([]);

      // Cross-device resolution via maker:interaction-dismissed with decision also shows answered immediately.
      remoteSessionStore.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
        sessionId,
        requestId,
        reason: 'resolved',
        resolvedAs: 'allow',
        decision: { kind: 'ask_user_question', answers: { q1: '照此开工' } },
      });
      expect(renderAskBodies()).toEqual(['Q: 按这个方案开工吗？\nA: 照此开工']);

      // Authoritative refresh takes over seamlessly.
      pageRows = [userRow, {
        ...pendingAskRow,
        content: { requestId, questions, status: 'answered', answers: { q1: '照此开工' } },
      }];
      await view.refresh(false, true);
      expect(renderAskBodies()).toEqual(['Q: 按这个方案开工吗？\nA: 照此开工']);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });

  // Unit regression (live async mid-work question stays at answer slot across all handoff frames):
  // Root cause: async ask_user persisted before proposal prose jumped above prose on submit,
  // lost its optimisticAsyncAnswer tail anchor on maker:interaction-dismissed (resolved) while
  // Host's reply was still queued, or flickered between Host's ask_user and reply pushes.
  // Minimal failing input: user -> work -> async ask_user -> proposal assistant -> live submit
  // -> resolved push before reply -> ask_user push -> reply push -> refresh.
  it('keeps an async question anchored after proposal prose across optimistic submit, resolved push, pushes, and refresh', async () => {
    remoteSessionStore.clear();
    const sessionId = 's-async-live';
    const requestId = 'async-question:req-1';
    const persistId = 'ask-async-1';
    const questions = [{ id: requestId, question: '方案确认：照此开工吗？', options: [{ label: '照此开工' }] }];
    const pendingInteraction: PendingInteraction = {
      persistId,
      request: { kind: 'ask_user_question', requestId, delivery: 'async', questions },
    };
    const userRow: RemoteMessage = {
      id: 'u1', clientId: 'u1', sessionId, role: 'user', content: '帮我出方案', toolUseId: null,
      createdAt: '2026-09-08T00:00:00Z', agentMeta: null,
    };
    const thinkRow: RemoteMessage = {
      id: 't1', clientId: 't1', sessionId, role: 'thinking',
      content: { text: '分析方案', durationMs: 30_000, finishedAt: Date.parse('2026-09-08T00:00:35Z') },
      toolUseId: null, createdAt: '2026-09-08T00:00:05Z', agentMeta: null,
    };
    const pendingAskRow: RemoteMessage = {
      id: persistId, clientId: persistId, sessionId, role: 'ask_user',
      content: { requestId, questions, status: 'pending', answers: null },
      toolUseId: null, createdAt: '2026-09-08T00:00:36Z', agentMeta: null,
    };
    const proposalRow: RemoteMessage = {
      id: 'a1', clientId: 'a1', sessionId, role: 'assistant',
      content: '方案已经整理好，请在下方确认是否照此开工。', toolUseId: null,
      createdAt: '2026-09-08T00:00:40Z', agentMeta: { turnCompleted: true },
    };
    const answeredAskRow: RemoteMessage = {
      ...pendingAskRow,
      content: { requestId, questions, status: 'answered', answers: { [requestId]: '照此开工' } },
      agentMeta: { autoReviewUserText: { text: 'Clarifications:\n- 照此开工', acceptedAt: Date.parse('2026-09-08T00:05:00Z') } },
    };
    const replyRow: RemoteMessage = {
      id: 'r1', clientId: `question-reply:answered:${requestId}:deadbeef`, sessionId, role: 'user',
      content: '> 方案确认：照此开工吗？\n\n照此开工', toolUseId: null,
      createdAt: '2026-09-08T00:05:00Z', agentMeta: null,
    };
    let pageRows: RemoteMessage[] = [userRow, thinkRow, pendingAskRow, proposalRow];
    const view = new HistoryViewController<RemoteMessage>({
      refreshOnResume: false,
      page: async () => ({ version: 1, items: projectHistoryView(pageRows, false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const handoff = createHandoff();
    const renderSequence = () => {
      const snapshot = view.getSnapshot();
      const raw = remoteSessionStore.getMessages(sessionId);
      const state = handoff.reconcile(snapshot, raw);
      const pendingIds = new Set(
        remoteSessionStore.getPendingInteractions(sessionId)
          .filter((item) => item.request.kind === 'ask_user_question')
          .map((item) => String(item.request.requestId)),
      );
      return buildMobileHistoryRenderItems({
        view, snapshot, messages: state.messages, staleTail: state.tail, pendingHandoff: state.pending,
        pendingQuestionIds: pendingIds, streaming: false, sessionId,
      }).map((item) => item.type === 'work_group'
        ? 'work_group'
        : item.type === 'message'
          ? `${item.message.kind}:${item.message.source.clientId}`
          : item.type);
    };
    const storedAskRow = () => remoteSessionStore.getMessages(sessionId).find((row) => row.clientId === persistId);
    try {
      view.setActive(true);
      await view.refresh();
      remoteSessionStore.setPendingInteractions(sessionId, [pendingInteraction]);
      expect(renderSequence()).toEqual(['user:u1', 'work_group', 'assistant:a1']);

      // Frame 1: optimistic submit immediately places Q/A right below proposal prose.
      remoteSessionStore.beginOptimisticInteractionDismiss(sessionId, requestId, {
        item: pendingInteraction,
        decision: { kind: 'ask_user_question', answers: { [requestId]: '照此开工' } },
      });
      expect(storedAskRow()?.agentMeta?.optimisticAsyncAnswer).toBe(true);
      expect(renderSequence()).toEqual(['user:u1', 'work_group', 'assistant:a1', `ask_user:${persistId}`]);

      // Frame 2: maker:interaction-dismissed (resolved) arrives before queued question-reply:answered:
      // even though pendingItem was already removed in Frame 1 — must keep tail anchor (no jump back).
      remoteSessionStore.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
        sessionId,
        requestId,
        reason: 'resolved',
        resolvedAs: 'allow',
        decision: { kind: 'ask_user_question', answers: { [requestId]: '照此开工' } },
      });
      expect(storedAskRow()?.agentMeta?.optimisticAsyncAnswer).toBe(true);
      expect(renderSequence()).toEqual(['user:u1', 'work_group', 'assistant:a1', `ask_user:${persistId}`]);

      // Frame 3: resolve settles and pending snapshot clears confirmed dismissals while Host's
      // reply is still queued; Host's ask_user update still stays anchored below proposal prose.
      remoteSessionStore.settleOptimisticInteractionDismiss(sessionId, requestId, { kind: 'confirmed' });
      remoteSessionStore.setPendingInteractions(sessionId, []);
      remoteSessionStore.applyRemotePush('dev-1', 'local-db:messages:created', {
        sessionId,
        message: answeredAskRow,
      });
      expect(storedAskRow()?.agentMeta?.optimisticAsyncAnswer).toBe(true);
      expect(renderSequence()).toEqual(['user:u1', 'work_group', 'assistant:a1', `ask_user:${persistId}`]);

      // Frame 4: Host question-reply:answered: push arrives — tail anchor retires cleanly and Q/A
      // stays at the exact same spot with no duplicate bubble.
      remoteSessionStore.applyRemotePush('dev-1', 'local-db:messages:created', {
        sessionId,
        message: replyRow,
      });
      expect(storedAskRow()?.agentMeta?.optimisticAsyncAnswer).toBeUndefined();
      expect(renderSequence()).toEqual(['user:u1', 'work_group', 'assistant:a1', `ask_user:${persistId}`]);

      // Frame 5: authoritative history refresh completes — identical natural sequence.
      pageRows = [userRow, thinkRow, answeredAskRow, proposalRow, replyRow];
      await view.refresh(false, true);
      expect(renderSequence()).toEqual(['user:u1', 'work_group', 'assistant:a1', `ask_user:${persistId}`]);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });

  // Regression (#13254 merged with #14278): the Host persists an empty `{}` decision, which
  // the Close button sends, as cancelled. The optimistic copy used to mark it answered and
  // anchor it at the tail, so the card jumped to the bottom and back once the Host row came.
  // Entry: optimistic submit of a live card / resolution of a retained card, through the real
  // HistoryViewHandoff and buildMobileHistoryRenderItems. Minimal input: async card + `{}`.
  // The answered-submit cases above never send an empty decision. Unit tier: in-memory store.
  it.each(['live', 'retained'] as const)('keeps a closed async question at its question slot (%s card)', async (path) => {
    remoteSessionStore.clear();
    const sessionId = `s-async-close-${path}`;
    const requestId = 'async-question:req-close';
    const persistId = 'ask-async-close';
    const questions = [{ id: requestId, question: '照此开工吗？', options: [{ label: '照此开工' }] }];
    const pendingInteraction: PendingInteraction = {
      persistId,
      request: { kind: 'ask_user_question', requestId, delivery: 'async', questions },
    };
    const userRow: RemoteMessage = {
      id: 'u1', clientId: 'u1', sessionId, role: 'user', content: '帮我出方案', toolUseId: null,
      createdAt: '2026-09-08T00:00:00Z', agentMeta: null,
    };
    const thinkRow: RemoteMessage = {
      id: 't1', clientId: 't1', sessionId, role: 'thinking',
      content: { text: '分析方案', durationMs: 30_000, finishedAt: Date.parse('2026-09-08T00:00:35Z') },
      toolUseId: null, createdAt: '2026-09-08T00:00:05Z', agentMeta: null,
    };
    const pendingAskRow: RemoteMessage = {
      id: persistId, clientId: persistId, sessionId, role: 'ask_user',
      content: { requestId, questions, status: 'pending', answers: null },
      toolUseId: null, createdAt: '2026-09-08T00:00:36Z', agentMeta: { autoReviewUserText: { kind: 'pending' } },
    };
    const proposalRow: RemoteMessage = {
      id: 'a1', clientId: 'a1', sessionId, role: 'assistant', content: '方案已经整理好。', toolUseId: null,
      createdAt: '2026-09-08T00:00:40Z', agentMeta: { turnCompleted: true },
    };
    const hostCancelledRow: RemoteMessage = {
      ...pendingAskRow,
      content: { requestId, questions, status: 'cancelled', answers: {} },
      agentMeta: { autoReviewUserText: { text: '', acceptedAt: Date.parse('2026-09-08T00:05:00Z') } },
    };
    const view = new HistoryViewController<RemoteMessage>({
      refreshOnResume: false,
      page: async () => ({ version: 1, items: projectHistoryView([userRow, thinkRow, pendingAskRow, proposalRow], false), hasMore: false, nextCursor: null }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const handoff = createHandoff();
    const renderSequence = () => {
      const snapshot = view.getSnapshot();
      const state = handoff.reconcile(snapshot, remoteSessionStore.getMessages(sessionId));
      const pendingIds = new Set(
        remoteSessionStore.getPendingInteractions(sessionId).map((item) => String(item.request.requestId)),
      );
      return buildMobileHistoryRenderItems({
        view, snapshot, messages: state.messages, staleTail: state.tail, pendingHandoff: state.pending,
        pendingQuestionIds: pendingIds, streaming: false, sessionId,
      }).map((item) => item.type !== 'message'
        ? item.type
        : item.message.kind === 'ask_user'
          ? `ask_user:${String((item.message.source.content as { status?: unknown }).status)}`
          : `${item.message.kind}:${item.message.source.clientId}`);
    };
    const closed = ['user:u1', 'work_group', 'ask_user:cancelled', 'assistant:a1'];
    const close = { kind: 'ask_user_question', answers: {} };
    const storedAskRow = () => remoteSessionStore.getMessages(sessionId).find((row) => row.clientId === persistId);
    try {
      view.setActive(true);
      await view.refresh();
      if (path === 'live') {
        remoteSessionStore.setPendingInteractions(sessionId, [pendingInteraction]);
        remoteSessionStore.beginOptimisticInteractionDismiss(sessionId, requestId, { item: pendingInteraction, decision: close });
      } else {
        remoteSessionStore.setPendingInteractions(sessionId, []);
        remoteSessionStore.applyOptimisticInteractionResolution(
          sessionId, requestId, { ...pendingInteraction, retainedDraft: true }, close,
        );
      }
      expect(storedAskRow()?.agentMeta?.optimisticAsyncAnswer).toBeUndefined();
      expect(renderSequence()).toEqual(closed);

      // The resolved push and the Host's persisted row keep the same slot and state.
      remoteSessionStore.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
        sessionId, requestId, reason: 'resolved', resolvedAs: 'allow', decision: close,
      });
      if (path === 'live') remoteSessionStore.settleOptimisticInteractionDismiss(sessionId, requestId, { kind: 'confirmed' });
      remoteSessionStore.setPendingInteractions(sessionId, []);
      remoteSessionStore.applyRemotePush('dev-1', 'local-db:messages:created', { sessionId, message: hostCancelledRow });
      expect(renderSequence()).toEqual(closed);
    } finally {
      view.setActive(false);
      remoteSessionStore.clear();
    }
  });
});
