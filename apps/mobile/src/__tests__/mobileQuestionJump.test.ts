// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { HistoryViewController, projectHistoryView, type HistoryViewPage } from '@cindy/maker-shared/message-window';
import { expect, it, vi } from 'vitest';
import { locateMobileQuestion } from '../session/mobileQuestionJump';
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
  expect(h.around).toHaveBeenCalledExactlyOnceWith('session', 'target', { radius: 8 });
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
