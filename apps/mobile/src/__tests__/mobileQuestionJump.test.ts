// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { HistoryViewController, projectHistoryView, type HistoryViewPage } from '@cindy/maker-shared/message-window';
import { expect, it, vi } from 'vitest';
import {
  extendMobileQuestionLocation,
  locateMobileQuestion,
  MOBILE_QUESTION_NEWER_AUTO_LIMIT,
  resolveMobileAskQuestionSourceTarget,
} from '../session/mobileQuestionJump';
import {
  collectMobileAskContextSourceMessages,
  findHistoryMobileAskSourceTarget,
  findPendingMobileAskSourceTarget,
  toMobileAskQuestionContextMessages,
} from '../session/askUserContextMessages';
import type { RemoteMessage } from '../session/types';
import { useMobileQuestionReading } from '../session/useMobileQuestionJump';
import { setMobileDebugSink } from '../debug/mobileDebugLog';

const row = (id: string, seconds: number, role: RemoteMessage['role'] = 'user', sessionId = 'session'): RemoteMessage => ({
  id: `row-${id}`, clientId: id, sessionId, role,
  content: role === 'ask_user' ? { requestId: id, status: 'answered', question: 'First?', reply: 'Yes' } : 'A question',
  toolUseId: null, agentMeta: null, createdAt: new Date(seconds * 1000).toISOString(),
});

const historyPage = (rows: readonly RemoteMessage[], nextCursor: string | null = null): HistoryViewPage<RemoteMessage> => ({
  version: 1, items: projectHistoryView([...rows], false), hasMore: nextCursor !== null, nextCursor,
});

function harness(target = row('target', 1)) {
  const successor = row('successor', 2);
  const late = row('latest', 4000);
  const page = vi.fn(async (before?: string) => before === successor.id
    ? historyPage([target])
    : historyPage([late], late.id));
  const details = vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }));
  const tail = new HistoryViewController({ page, details, expanded: async () => {} });
  const around = vi.fn(async () => [target, successor, row('other-session', 3, 'user', 'elsewhere')]);
  const mergeRaw = vi.fn();
  const input = {
    clientId: target.clientId, deviceId: 'device', sessionId: 'session', detachedReading: false,
    inCurrentTimeline: false, clearedAtMs: null, tail, around, mergeRaw, isCurrent: () => true,
  };
  return { input, page, details, tail, around, mergeRaw, late, successor };
}

it.each(['user', 'ask_user'] as const)('opens a cold %s near the target with precisely two remote reads', async role => {
  const target = row('target', 1, role);
  const h = harness(target);
  await h.tail.refresh();
  h.page.mockClear();
  const result = await locateMobileQuestion(h.input);
  expect(result?.kind).toBe('section');
  expect(h.around).toHaveBeenCalledExactlyOnceWith('session', 'target', { radius: 20 });
  expect(h.page).toHaveBeenCalledExactlyOnceWith(h.successor.id);
  expect(h.page).not.toHaveBeenCalledWith(h.late.id);
  expect(h.details).not.toHaveBeenCalled();
  expect(h.mergeRaw).not.toHaveBeenCalled();
  expect(h.tail.getSnapshot().nextCursor).toBe(h.late.id);
  if (result?.kind === 'section') {
    expect(result.location.section.getSnapshot().ready).toBe(true);
    result.location.section.setActive(false);
  }
});

it('needs no requests for a visible target or for one already in the live tail', async () => {
  const h = harness();
  expect(await locateMobileQuestion({ ...h.input, inCurrentTimeline: true })).toEqual({ kind: 'current' });
  await h.tail.refresh();
  h.page.mockClear();
  expect(await locateMobileQuestion({ ...h.input, clientId: h.late.clientId, detachedReading: true })).toEqual({ kind: 'tail' });
  expect(h.around).not.toHaveBeenCalled();
  expect(h.page).not.toHaveBeenCalled();
});

it('returns to an already loaded question above missing pages without any request', async () => {
  const h = harness();
  await h.tail.restoreCachedView(async () => ({ ...h.tail.getSnapshot(), ready: true,
    items: historyPage([h.late]).items, hasMore: true, nextCursor: h.late.id,
    earlier: { windows: [{ items: historyPage([row('target', 1)]).items, hasMore: false, nextCursor: null }], loading: false } }));
  expect(await locateMobileQuestion({ ...h.input, detachedReading: true })).toEqual({ kind: 'tail' });
  expect(h.around).not.toHaveBeenCalled();
  expect(h.page).not.toHaveBeenCalled();
});

it('merges only the current session around a raw target without requesting any history page', async () => {
  const h = harness();
  expect(await locateMobileQuestion(h.input)).toEqual({ kind: 'tail' });
  expect(h.around).toHaveBeenCalledExactlyOnceWith('session', 'target', { radius: 60 });
  expect(h.mergeRaw).toHaveBeenCalledExactlyOnceWith([row('target', 1), h.successor]);
  expect(h.page).not.toHaveBeenCalled();
});

it('opens a bounded reading window when history becomes ready while around is in flight', async () => {
  const target = row('target', 1);
  const h = harness(target);
  const after = Array.from({ length: 12 }, (_, idx) => row(`after-${idx + 1}`, idx + 2));
  const boundedSuccessor = after[7];
  const pendingAround = Promise.withResolvers<RemoteMessage[]>();
  h.around.mockReturnValueOnce(pendingAround.promise);
  h.page.mockImplementation(async (before?: string) => before === boundedSuccessor.id
    ? historyPage([target])
    : historyPage([h.late], h.late.id));
  const jump = locateMobileQuestion(h.input);
  await h.tail.refresh();
  h.page.mockClear();
  pendingAround.resolve([target, ...after]);
  const result = await jump;
  expect(result?.kind).toBe('section');
  expect(h.around).toHaveBeenCalledExactlyOnceWith('session', 'target', { radius: 60 });
  expect(h.page).toHaveBeenCalledExactlyOnceWith(boundedSuccessor.id);
  expect(h.mergeRaw).not.toHaveBeenCalled();
  if (result?.kind === 'section') result.location.section.setActive(false);
});

it('reuses the live tail without merging raw rows when history becomes ready with the target during around', async () => {
  const h = harness();
  const pendingAround = Promise.withResolvers<RemoteMessage[]>();
  h.around.mockReturnValueOnce(pendingAround.promise);
  const jump = locateMobileQuestion({ ...h.input, clientId: h.late.clientId });
  await h.tail.refresh();
  h.page.mockClear();
  pendingAround.resolve([h.late]);
  expect(await jump).toEqual({ kind: 'tail' });
  expect(h.mergeRaw).not.toHaveBeenCalled();
  expect(h.page).not.toHaveBeenCalled();
});

it.each([{ clearedAtMs: 1000 }, { sideChatBoundary: 1001 }])('rejects targets outside the readable range %j', async bound => {
  const h = harness();
  await h.tail.refresh();
  h.page.mockClear();
  expect(await locateMobileQuestion({ ...h.input, ...bound })).toBeNull();
  expect(h.mergeRaw).not.toHaveBeenCalled();
  expect(h.page).not.toHaveBeenCalled();
});

it('discards an around result after another jump supersedes it', async () => {
  const h = harness();
  const pending = Promise.withResolvers<RemoteMessage[]>();
  h.around.mockReturnValueOnce(pending.promise);
  let active = true;
  const jump = locateMobileQuestion({ ...h.input, isCurrent: () => active });
  active = false;
  pending.resolve([row('target', 1)]);
  expect(await jump).toBeNull();
  expect(h.mergeRaw).not.toHaveBeenCalled();
});


it('reports a detached pagination error, clears it on retry, and recovers if the history view is unavailable', async () => {
  const target = row('target', 2);
  const h = harness(target);
  await h.tail.refresh();
  h.page.mockResolvedValueOnce(historyPage([target], target.id));
  const result = await locateMobileQuestion(h.input);
  if (result?.kind !== 'section') throw new Error('Expected a reading window');
  const oldest = row('older', 0);
  const timeout = new Error('[INVOKE_TIMEOUT] private transport context');
  const unavailable = new Error('[UNSUPPORTED_CAPABILITY] private transport context');
  h.page.mockRejectedValueOnce(timeout)
    .mockResolvedValueOnce(historyPage([oldest], oldest.id))
    .mockRejectedValueOnce(unavailable);
  const log = vi.fn();
  setMobileDebugSink(log);
  const onHistoryError = vi.fn();
  const onHistoryUnavailable = vi.fn(async () => {});
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  let reading!: ReturnType<typeof useMobileQuestionReading>;
  function Screen() {
    reading = useMobileQuestionReading({ ...h.input, accountGeneration: 1, remoteHistoryAvailable: true });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Screen)));
    await act(async () => reading.setLocation(result.location));
    const loadOlder = () => act(async () => reading.loadOlder({ onHistoryError, onHistoryUnavailable }));
    await loadOlder();
    expect(onHistoryError).toHaveBeenCalledExactlyOnceWith(timeout);
    expect(onHistoryUnavailable).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', ['[nav-index]', {
      stage: 'reading-older', code: 'SYNC_INVOKE_TIMEOUT',
    }]);
    await loadOlder();
    expect(onHistoryError).toHaveBeenNthCalledWith(2, null);
    expect(onHistoryUnavailable).not.toHaveBeenCalled();
    await loadOlder();
    expect(onHistoryError).toHaveBeenNthCalledWith(3, null);
    expect(onHistoryUnavailable).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith('warn', 'device-link', ['[nav-index]', {
      stage: 'reading-older', code: 'NAV_INDEX_HISTORY_UNAVAILABLE',
    }]);
  } finally {
    setMobileDebugSink(undefined);
    await act(async () => root.unmount());
  }
});

it('deactivates the independent window and invalidates old jump callbacks when route focus changes', async () => {
  const h = harness();
  await h.tail.refresh();
  const result = await locateMobileQuestion(h.input);
  if (result?.kind !== 'section') throw new Error('Expected a reading window');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  let reading!: ReturnType<typeof useMobileQuestionReading>;
  function Screen({ routeFocusKey }: { routeFocusKey?: string }) {
    reading = useMobileQuestionReading({
      ...h.input, accountGeneration: 1, remoteHistoryAvailable: true, routeFocusKey,
    });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Screen)));
    const pendingJump = reading.begin();
    await act(async () => reading.setLocation(result.location));
    expect(reading.active?.section).toBe(result.location.section);
    expect(pendingJump()).toBe(true);
    await act(async () => root.render(createElement(Screen, { routeFocusKey: 'new-target' })));
    expect(reading.active).toBeNull();
    expect(result.location.section.isActive()).toBe(false);
    expect(pendingJump()).toBe(false);
  } finally { await act(async () => root.unmount()); }
});

async function longHistory(turns: number, pageSize = 6) {
  const all = Array.from({ length: turns }, (_, idx) => row(`q${idx}`, idx + 1));
  const page = vi.fn(async (before?: string) => {
    const end = before ? all.findIndex(item => item.id === before) : all.length;
    const start = Math.max(0, end - pageSize);
    return historyPage(all.slice(start, end), start > 0 ? all[start].id : null);
  });
  const tail = new HistoryViewController({
    page, details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => {},
  });
  await tail.refresh();
  const around = vi.fn(async (_session: string, clientId: string, options?: { radius?: number }) => {
    const index = all.findIndex(item => item.clientId === clientId);
    const radius = options?.radius ?? 0;
    return all.slice(Math.max(0, index - radius), index + radius + 1);
  });
  const section = await tail.openReadingWindow(all[10].id, item => item.clientId === 'q8', () => true);
  if (!section) throw new Error('Expected a reading window');
  const location = { deviceId: 'device', sessionId: 'session', tail, section };
  const ids = (view: typeof tail) => view.getSnapshot().items
    .flatMap(item => item.type === 'messages' ? item.messages.map(message => message.clientId) : []);
  const extend = (isCurrent = () => true) => extendMobileQuestionLocation({ location, around, isCurrent });
  return { all, page, around, tail, section, location, ids, extend };
}

it('appends following messages until the window reaches the latest history, then hands over keeping every row', async () => {
  const h = await longHistory(32, 10);
  expect(h.ids(h.section)).toEqual(h.all.slice(0, 10).map(item => item.clientId));
  expect(await h.extend()).toBe('extended');
  expect(h.ids(h.section)).toEqual(h.all.slice(0, 18).map(item => item.clientId));
  expect(h.around).toHaveBeenLastCalledWith('session', 'q9', { radius: 20 });
  expect(await h.extend()).toBe('extended');
  expect(h.ids(h.section)).toEqual(h.all.slice(0, 26).map(item => item.clientId));
  h.page.mockClear();
  h.around.mockClear();
  expect(await h.extend()).toBe('connected');
  expect(h.around).not.toHaveBeenCalled();
  expect(h.ids(h.tail)).toEqual(expect.arrayContaining(h.ids(h.section)));
  expect(h.ids(h.tail).at(-1)).toBe('q31');
});

it('reads the latest history back to the start of the window before handing over', async () => {
  const h = await longHistory(19, 10);
  expect(h.ids(h.tail)).not.toContain('q0');
  const locate = vi.spyOn(h.tail, 'locate');
  expect(await h.extend()).toBe('connected');
  expect(h.around).not.toHaveBeenCalled();
  expect(locate).not.toHaveBeenCalled();
  expect(h.ids(h.tail)).toEqual(h.all.map(item => item.clientId));
});

it('falls back to the latest history when a following page cannot be joined, and ignores superseded work', async () => {
  const h = await longHistory(40, 4);
  const append = vi.spyOn(h.section, 'appendFollowingPage').mockResolvedValue(false);
  const before = h.ids(h.section);
  expect(await h.extend(() => false)).toBeNull();
  expect(h.around).not.toHaveBeenCalled();
  expect(await h.extend()).toBe('connected');
  expect(append).toHaveBeenCalledOnce();
  expect(h.ids(h.section)).toEqual(before);
  expect(h.ids(h.tail)).toEqual(expect.arrayContaining(before));
});

it('loads following messages a bounded number of times and stays silent after a failure', async () => {
  const h = await longHistory(200, 20);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement('div'));
  const log = vi.fn();
  setMobileDebugSink(log);
  let reading!: ReturnType<typeof useMobileQuestionReading>;
  function Screen() {
    reading = useMobileQuestionReading({
      accountGeneration: 1, deviceId: 'device', sessionId: 'session', tail: h.tail, clearedAtMs: null,
      remoteHistoryAvailable: true,
    });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Screen)));
    await act(async () => reading.setLocation(h.location));
    const load = () => act(async () => reading.loadNewer(h.around));
    for (let i = 0; i < MOBILE_QUESTION_NEWER_AUTO_LIMIT + 3; i++) await load();
    expect(h.around).toHaveBeenCalledTimes(MOBILE_QUESTION_NEWER_AUTO_LIMIT);
    reading.allowNewer();
    h.around.mockClear();
    h.around.mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] private transport context'));
    await load();
    await load();
    expect(h.around).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', ['[nav-index]', {
      stage: 'reading-newer', code: 'SYNC_INVOKE_TIMEOUT',
    }]);
    reading.allowNewer();
    await load();
    expect(h.around).toHaveBeenCalledTimes(2);
    expect(reading.active?.section).toBe(h.section);
  } finally {
    setMobileDebugSink(undefined);
    await act(async () => root.unmount());
  }
});

it('ends reading windows on whole turns so following pages can be joined', async () => {
  const work = (id: string, seconds: number, role: RemoteMessage['role'], content: unknown, extra: Partial<RemoteMessage> = {}) =>
    ({ ...row(id, seconds, role), content, ...extra });
  const all = Array.from({ length: 12 }, (_, turn) => {
    const at = turn * 10 + 1;
    return [
      row(`q${turn}`, at),
      work(`tool${turn}`, at + 1, 'tool_use', { toolName: 'Read', toolUseId: `tool${turn}`, input: {} }),
      work(`done${turn}`, at + 2, 'tool_result', 'ok', { toolUseId: `tool${turn}` }),
      work(`note${turn}`, at + 3, 'assistant', 'Working', { agentMeta: { assistantPhase: 'commentary' } }),
      work(`answer${turn}`, at + 4, 'assistant', 'Done', { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }),
    ];
  }).flat();
  const page = vi.fn(async (before?: string) => {
    const end = before ? all.findIndex(item => item.id === before) : all.length;
    let start = Math.max(0, end - 20);
    while (start > 0 && all[start].role !== 'user') start -= 1;
    return historyPage(all.slice(start, end), start > 0 ? all[start].id : null);
  });
  const tail = new HistoryViewController({
    page, details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => {},
  });
  await tail.refresh();
  const around = vi.fn(async (_session: string, clientId: string, options?: { radius?: number }) => {
    const index = all.findIndex(item => item.clientId === clientId);
    const radius = options?.radius ?? 0;
    return all.slice(Math.max(0, index - radius), index + radius + 1);
  });
  const result = await locateMobileQuestion({
    clientId: 'q2', deviceId: 'device', sessionId: 'session', detachedReading: false, inCurrentTimeline: false,
    clearedAtMs: null, tail, around, mergeRaw: vi.fn(), isCurrent: () => true,
  });
  if (result?.kind !== 'section') throw new Error('Expected a reading window');
  expect(page).toHaveBeenLastCalledWith('row-q3');
  const append = vi.spyOn(result.location.section, 'appendFollowingPage');
  const extend = () => extendMobileQuestionLocation({
    location: result.location, around, isCurrent: () => true,
  });
  expect(await extend()).toBe('extended');
  expect(await extend()).toBe('extended');
  expect(append.mock.settledResults.map(item => item.value)).toEqual([true, true]);
});

async function toolHeavyHistory(turns: number, calls: number) {
  const all = Array.from({ length: turns }, (_, turn) => {
    const at = turn * 1000 + 1;
    const work = (id: string, seconds: number, role: RemoteMessage['role'], content: unknown,
      extra: Partial<RemoteMessage> = {}) => ({ ...row(id, at + seconds, role), content, ...extra });
    return [
      row(`q${turn}`, at),
      ...Array.from({ length: calls }, (_, call) => [
        work(`tool${turn}-${call}`, call * 2 + 1, 'tool_use',
          { toolName: 'Read', toolUseId: `tool${turn}-${call}`, input: {} }),
        work(`done${turn}-${call}`, call * 2 + 2, 'tool_result', 'ok', { toolUseId: `tool${turn}-${call}` }),
      ]).flat(),
      work(`answer${turn}`, 900, 'assistant', 'Done',
        { agentMeta: { assistantPhase: 'final_answer', turnCompleted: true } }),
    ];
  }).flat();
  const page = vi.fn(async (before?: string) => {
    const end = before ? all.findIndex(item => item.id === before) : all.length;
    let start = end;
    while (start > 0 && projectHistoryView(all.slice(start, end), false).length < 20) {
      do start -= 1; while (start > 0 && all[start].role !== 'user');
    }
    return historyPage(all.slice(start, end), start > 0 ? all[start].id : null);
  });
  const tail = new HistoryViewController({
    page, details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => {},
  });
  await tail.refresh();
  const around = vi.fn(async (_session: string, clientId: string, options?: { radius?: number }) => {
    const index = all.findIndex(item => item.clientId === clientId);
    const radius = options?.radius ?? 0;
    return all.slice(Math.max(0, index - radius), index + radius + 1);
  });
  return { all, page, tail, around };
}

it.each([3, 9, 12, 30, 150])('keeps appending one page at a time when each turn has %i tool calls', async calls => {
  const h = await toolHeavyHistory(60, calls);
  const result = await locateMobileQuestion({
    clientId: 'q5', deviceId: 'device', sessionId: 'session', detachedReading: false, inCurrentTimeline: false,
    clearedAtMs: null, tail: h.tail, around: h.around, mergeRaw: vi.fn(), isCurrent: () => true,
  });
  if (result?.kind !== 'section') throw new Error('Expected a reading window');
  const boundary = h.page.mock.calls.at(-1)?.[0];
  expect(h.all.find(item => item.id === boundary)?.role).toBe('user');
  const append = vi.spyOn(result.location.section, 'appendFollowingPage');
  h.page.mockClear();
  for (let round = 0; round < 3; round++) {
    expect(await extendMobileQuestionLocation({ location: result.location, around: h.around, isCurrent: () => true }))
      .toBe('extended');
  }
  expect(append.mock.settledResults.map(item => item.value)).toEqual([true, true, true]);
  expect(h.page).toHaveBeenCalledTimes(3);
});

it('does not end a reading window at a mid-turn interjection', async () => {
  const h = await toolHeavyHistory(60, 3);
  const at = h.all.findIndex(item => item.clientId === 'done5-1');
  const steer = { ...row('steer', 5005), agentMeta: { delivery: 'steer' } };
  h.all.splice(at + 1, 0, steer);
  await locateMobileQuestion({
    clientId: 'q5', deviceId: 'device', sessionId: 'session', detachedReading: false, inCurrentTimeline: false,
    clearedAtMs: null, tail: h.tail, around: h.around, mergeRaw: vi.fn(), isCurrent: () => true,
  });
  expect(h.page.mock.calls.at(-1)?.[0]).not.toBe(steer.id);
});

it.each(['another reading window', 'another jump in the same window'])(
  'loads following messages for %s while the previous request is still pending', async kind => {
    const h = await longHistory(200, 20);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(document.createElement('div'));
    let reading!: ReturnType<typeof useMobileQuestionReading>;
    function Screen() {
      reading = useMobileQuestionReading({
        accountGeneration: 1, deviceId: 'device', sessionId: 'session', tail: h.tail, clearedAtMs: null,
        remoteHistoryAvailable: true,
      });
      return null;
    }
    try {
      await act(async () => root.render(createElement(Screen)));
      await act(async () => reading.setLocation(h.location));
      const stale = Promise.withResolvers<RemoteMessage[]>();
      const pending = vi.fn(() => stale.promise);
      let first!: Promise<void>;
      await act(async () => { first = reading.loadNewer(pending); });
      await act(async () => reading.loadNewer(pending));
      expect(pending).toHaveBeenCalledOnce();
      await act(async () => {
        reading.begin();
        if (kind === 'another reading window') reading.setLocation({ ...h.location });
      });
      const next = Promise.withResolvers<RemoteMessage[]>();
      const fresh = vi.fn(() => next.promise);
      let second!: Promise<void>;
      await act(async () => { second = reading.loadNewer(fresh); });
      expect(fresh).toHaveBeenCalledOnce();
      await act(async () => { stale.resolve([]); await first; });
      await act(async () => reading.loadNewer(fresh));
      expect(fresh).toHaveBeenCalledOnce();
      await act(async () => { next.resolve([]); await second; });
    } finally { await act(async () => root.unmount()); }
  });

it('finds a linked early message through the question jump once the first history page is ready', async () => {
  const { input, tail, mergeRaw } = harness();
  await tail.refresh();
  const result = await locateMobileQuestion(input);
  expect(result?.kind).toBe('section');
  expect(mergeRaw).not.toHaveBeenCalled();
});

it('collects mobile ask context messages from historyView snapshot even when live rawMessages is empty', async () => {
  const userMsg = row('u-1', 1, 'user');
  const draftMsg: RemoteMessage = { ...row('asst-1', 2, 'assistant'), content: 'Draft copy ready' };
  const askMsg: RemoteMessage = {
    ...row('ask-1', 3, 'ask_user'),
    content: { requestId: 'req-1', status: 'pending', questions: [{ id: 'q1', question: 'Send it?' }] },
  };
  const laterMsg: RemoteMessage = { ...row('asst-2', 4, 'assistant'), content: 'Continuing other work' };
  const tail = new HistoryViewController<RemoteMessage>({
    page: async () => historyPage([userMsg, draftMsg, askMsg, laterMsg], 'older-cursor'),
    details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => {},
  });
  await tail.refresh();

  const collected = collectMobileAskContextSourceMessages(tail.getSnapshot(), []);
  expect(collected.map((entry) => entry.clientId)).toEqual(['u-1', 'asst-1', 'ask-1', 'asst-2']);

  const subagentInternal: RemoteMessage = {
    ...row('sub-1', 5, 'assistant'),
    content: 'Subagent note',
    agentMeta: { parentUuid: 'toolu_01SubagentTest' },
  };
  const legacyUuidAssistant: RemoteMessage = {
    ...row('legacy-1', 5.5, 'assistant'),
    content: 'Visible legacy transcript reply',
    agentMeta: { parentUuid: '123e4567-e89b-12d3-a456-426614174000' },
  };
  const askTool: RemoteMessage = {
    ...row('tu-ask', 6, 'tool_use'),
    content: { toolName: 'AskUserQuestion', toolUseId: 'tu-ask-1', input: {} },
  };
  const context = toMobileAskQuestionContextMessages([...collected, subagentInternal, legacyUuidAssistant, askTool]);
  expect(context.map((entry) => entry.clientId)).toEqual(['u-1', 'asst-1', 'ask-1', 'asst-2', 'legacy-1']);
});

it('resolves a cold pending ask anchor via around while filtering subagent internals and boundaries', async () => {
  const userOld = row('u-old', 10, 'user');
  const draftOld: RemoteMessage = { ...row('asst-old', 11, 'assistant'), content: 'Draft from earlier turn' };
  const subagentRow: RemoteMessage = {
    ...row('sub-old', 12, 'assistant'),
    content: 'Hidden subagent reply',
    agentMeta: { parentUuid: 'toolu_01SubagentOld' },
  };
  const emptyRow: RemoteMessage = { ...row('empty-old', 13, 'assistant'), content: '' };
  const askOld: RemoteMessage = {
    ...row('ask-old', 14, 'ask_user'),
    content: { requestId: 'req-old', status: 'pending', questions: [{ id: 'q1', question: 'Publish now?' }] },
  };
  const around = vi.fn(async () => [
    userOld,
    draftOld,
    subagentRow,
    emptyRow,
    askOld,
    row('other-session', 15, 'assistant', 'elsewhere'),
  ]);

  const resolved = await resolveMobileAskQuestionSourceTarget({
    anchorClientId: 'ask-old',
    requestId: 'req-old',
    questions: [{ id: 'q1', question: 'Publish now?' }],
    sessionId: 'session',
    clearedAtMs: null,
    around,
    isCurrent: () => true,
  });
  expect(around).toHaveBeenCalledExactlyOnceWith('session', 'ask-old', { radius: 20 });
  expect(resolved).toBe('asst-old');

  const blocked = await resolveMobileAskQuestionSourceTarget({
    anchorClientId: 'ask-old',
    requestId: 'req-old',
    questions: [{ id: 'q1', question: 'Publish now?' }],
    sessionId: 'session',
    clearedAtMs: 14_000,
    around,
    isCurrent: () => true,
  });
  expect(blocked).toBeNull();

  const aroundWithNewerImageAfterClear = vi.fn(async () => [
    userOld,
    draftOld,
    askOld,
    row('u-after-clear', 20, 'user'),
    { ...row('tu-after-clear', 21, 'tool_use'), toolUseId: 'call-after', content: { toolName: 'image', input: {} } },
    {
      ...row('tr-after-clear', 22, 'tool_result'),
      toolUseId: 'call-after',
      content: JSON.stringify({ xdt_media_produced: [`cindy-media://blobs/${'b'.repeat(64)}.png`] }),
    },
  ]);
  const blockedWithNewerImage = await resolveMobileAskQuestionSourceTarget({
    anchorClientId: 'ask-old',
    requestId: 'req-old',
    questions: [{ id: 'q1', question: 'Publish now?' }],
    sessionId: 'session',
    clearedAtMs: 15_000,
    around: aroundWithNewerImageAfterClear,
    isCurrent: () => true,
  });
  expect(blockedWithNewerImage).toBeNull();
});

it('resolves unloaded pending ask anchors before scanning newer tail images', () => {
  const imageTail = toMobileAskQuestionContextMessages([
    row('u-new', 20, 'user'),
    { ...row('new-image-tool', 21, 'tool_use'), toolUseId: 'call-new', content: { toolName: 'image', input: {} } },
    {
      ...row('new-image-result', 22, 'tool_result'),
      toolUseId: 'call-new',
      content: JSON.stringify({ xdt_media_produced: [`cindy-media://blobs/${'c'.repeat(64)}.png`] }),
    },
  ]);
  expect(imageTail[2]?.hasImage).toBe(true);
  expect(
    findPendingMobileAskSourceTarget(imageTail, {
      persistId: 'ask-old',
      requestId: 'req-old',
      questions: [{ id: 'q1', question: 'Approve the draft?' }],
      hasUnloadedOlderHistory: true,
    }),
  ).toEqual({ clientId: 'ask-old', kind: 'context', resolveAroundAnchor: true });

  const explicitImageCollisionTail = toMobileAskQuestionContextMessages([
    row('u-new', 20, 'user'),
    { ...row('asst-new-img', 21, 'assistant'), content: 'Updated ![cover](cover.png)' },
  ]);
  expect(
    findPendingMobileAskSourceTarget(explicitImageCollisionTail, {
      persistId: 'ask-old',
      requestId: 'req-old',
      questions: [{ id: 'q1', question: 'Keep cover.png?' }],
      hasUnloadedOlderHistory: true,
    }),
  ).toEqual({ clientId: 'ask-old', kind: 'context', resolveAroundAnchor: true });

  const toolOnlyImageTail = toMobileAskQuestionContextMessages([
    { ...row('new-image-tool', 21, 'tool_use'), toolUseId: 'call-new', content: { toolName: 'image', input: {} } },
    {
      ...row('new-image-result', 22, 'tool_result'),
      toolUseId: 'call-new',
      content: JSON.stringify({ xdt_media_produced: [`cindy-media://blobs/${'d'.repeat(64)}.png`] }),
    },
  ]);
  expect(toolOnlyImageTail[1]?.hasImage).toBe(true);
  expect(
    findPendingMobileAskSourceTarget(toolOnlyImageTail, {
      persistId: 'ask-old',
      requestId: 'req-old',
      hasUnloadedOlderHistory: true,
    }),
  ).toEqual({ clientId: 'ask-old', kind: 'context', resolveAroundAnchor: true });

  const emptyOnlyTail = toMobileAskQuestionContextMessages([
    { ...row('asst-empty', 21, 'assistant'), content: '   ' },
    { ...row('u-hidden-trigger', 22, 'user'), content: '[UI_ACTION_TRIGGER] continue' },
  ]);
  expect(emptyOnlyTail[1]?.isSyntheticTrigger).toBe(true);
  expect(
    findPendingMobileAskSourceTarget(emptyOnlyTail, {
      persistId: 'ask-old',
      requestId: 'req-old',
      hasUnloadedOlderHistory: true,
    }),
  ).toBeNull();

  const syntheticTriggerPendingContext = toMobileAskQuestionContextMessages([
    { ...row('u-hidden-trigger', 10, 'user'), content: '[UI_ACTION_TRIGGER] continue' },
    {
      ...row('ask-synth', 11, 'ask_user'),
      content: { requestId: 'req-synth', status: 'pending', questions: [{ id: 'q1', question: 'Continue?' }] },
    },
    row('u-next', 12, 'user'),
  ]);
  expect(
    findPendingMobileAskSourceTarget(syntheticTriggerPendingContext, {
      persistId: 'ask-synth',
      requestId: 'req-synth',
      hasUnloadedOlderHistory: false,
    }),
  ).toBeNull();

  const loadedAnchorWithLaterImage = toMobileAskQuestionContextMessages([
    row('u-1', 10, 'user'),
    { ...row('asst-1', 11, 'assistant'), content: 'Original context' },
    {
      ...row('ask-1', 12, 'ask_user'),
      content: { requestId: 'req-1', status: 'pending', questions: [{ id: 'q1', question: 'Ship?' }] },
    },
    row('u-2', 20, 'user'),
    { ...row('later-img-tool', 21, 'tool_use'), toolUseId: 'call-later', content: { toolName: 'image', input: {} } },
    {
      ...row('later-img-res', 22, 'tool_result'),
      toolUseId: 'call-later',
      content: JSON.stringify({ xdt_media_produced: [`cindy-media://blobs/${'e'.repeat(64)}.png`] }),
    },
  ]);
  expect(
    findPendingMobileAskSourceTarget(loadedAnchorWithLaterImage, {
      persistId: 'ask-1',
      requestId: 'req-1',
      questions: [{ id: 'q1', question: 'Ship?' }],
      hasUnloadedOlderHistory: true,
    }),
  ).toEqual({ clientId: 'asst-1', kind: 'context' });

  expect(
    findPendingMobileAskSourceTarget(imageTail, {
      persistId: 'ask-live',
      requestId: 'req-live',
      questions: [{ id: 'q1', question: 'Use this image?' }],
      hasUnloadedOlderHistory: false,
    }),
  ).toEqual({ clientId: 'new-image-tool', kind: 'image' });
});

it('collects retained snapshot.earlier.windows into ask context and guards missing historical anchors', async () => {
  const olderUser = row('u-earlier', 1, 'user');
  const olderImageTool: RemoteMessage = {
    ...row('earlier-img-tool', 2, 'tool_use'),
    toolUseId: 'call-earlier',
    content: { toolName: 'image', input: {} },
  };
  const olderImageResult: RemoteMessage = {
    ...row('earlier-img-res', 3, 'tool_result'),
    toolUseId: 'call-earlier',
    content: JSON.stringify({ xdt_media_produced: [`cindy-media://blobs/${'1'.repeat(64)}.png`] }),
  };
  const olderAsk: RemoteMessage = {
    ...row('ask-earlier', 4, 'ask_user'),
    content: { requestId: 'req-earlier', status: 'answered', questions: [{ id: 'q1', question: 'Keep earlier image?' }] },
  };
  const newerUser = row('u-latest', 10, 'user');
  const newerImageTool: RemoteMessage = {
    ...row('latest-img-tool', 11, 'tool_use'),
    toolUseId: 'call-latest',
    content: { toolName: 'image', input: {} },
  };
  const newerImageResult: RemoteMessage = {
    ...row('latest-img-res', 12, 'tool_result'),
    toolUseId: 'call-latest',
    content: JSON.stringify({ xdt_media_produced: [`cindy-media://blobs/${'2'.repeat(64)}.png`] }),
  };
  const newerAsk: RemoteMessage = {
    ...row('ask-latest', 13, 'ask_user'),
    content: { requestId: 'req-latest', status: 'answered', questions: [{ id: 'q2', question: 'Keep latest image?' }] },
  };

  const tail = new HistoryViewController<RemoteMessage>({
    page: async () => historyPage([newerUser, newerImageTool, newerImageResult, newerAsk], 'gap-cursor'),
    details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => {},
  });
  await tail.refresh();
  const baseSnapshot = tail.getSnapshot();
  const snapshotWithEarlier = {
    ...baseSnapshot,
    earlier: {
      windows: [{
        items: projectHistoryView([olderUser, olderImageTool, olderImageResult, olderAsk], false),
        hasMore: false,
        nextCursor: null,
      }],
      loading: false,
    },
  };

  const collected = collectMobileAskContextSourceMessages(snapshotWithEarlier, []);
  expect(collected.map((entry) => entry.clientId)).toEqual([
    'u-earlier',
    'earlier-img-tool',
    'earlier-img-res',
    'ask-earlier',
    'u-latest',
    'latest-img-tool',
    'latest-img-res',
    'ask-latest',
  ]);

  const context = toMobileAskQuestionContextMessages(collected);
  expect(
    findHistoryMobileAskSourceTarget(context, {
      messageClientId: 'ask-earlier',
      persistId: olderAsk.id,
      requestId: 'req-earlier',
      questions: [{ id: 'q1', question: 'Keep earlier image?' }],
    }),
  ).toEqual({ clientId: 'earlier-img-tool', kind: 'image' });

  const latestOnlyContext = toMobileAskQuestionContextMessages(
    collectMobileAskContextSourceMessages(baseSnapshot, []),
  );
  expect(
    findHistoryMobileAskSourceTarget(latestOnlyContext, {
      messageClientId: 'ask-earlier',
      persistId: olderAsk.id,
      requestId: 'req-earlier',
      questions: [{ id: 'q1', question: 'Keep earlier image?' }],
    }),
  ).toBeNull();
});
