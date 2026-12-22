// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { HistoryViewController, projectHistoryView, type HistoryViewPage } from '@cindy/maker-shared/message-window';
import { beforeEach, expect, it, vi } from 'vitest';
import type { RemoteMessage } from '../session/types';
import { useMobileQuestionJump, useMobileQuestionReading } from '../session/useMobileQuestionJump';

const log = vi.hoisted(() => vi.fn());
vi.mock('../debug/mobileDebugLog', () => ({ mobileDebugLog: log }));
beforeEach(() => { log.mockClear(); });

const row = (id: string, seconds: number): RemoteMessage => ({
  id: `row-${id}`, clientId: id, sessionId: 'session', role: 'user', content: 'A question',
  toolUseId: null, agentMeta: null, createdAt: new Date(seconds * 1000).toISOString(),
});

const historyPage = (rows: readonly RemoteMessage[], nextCursor: string | null = null): HistoryViewPage<RemoteMessage> => ({
  version: 1, items: projectHistoryView([...rows], false), hasMore: nextCursor !== null, nextCursor,
});

async function mount(options: { deviceId?: string | null; inTimeline?: readonly string[] } = {}) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const target = row('target', 1);
  const successor = row('successor', 2);
  const late = row('latest', 4000);
  const windowPage = Promise.withResolvers<HistoryViewPage<RemoteMessage>>();
  let holdWindow = false;
  const page = vi.fn(async (before?: string) => before === successor.id
    ? (holdWindow ? windowPage.promise : historyPage([target]))
    : historyPage([late], late.id));
  const details = vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }));
  const tail = new HistoryViewController<RemoteMessage>({ page, details, expanded: async () => {} });
  const around = vi.fn(async (): Promise<RemoteMessage[]> => [target, successor]);
  const onFocus = vi.fn();
  const onNotFound = vi.fn();
  const onError = vi.fn();
  const syncHistory = vi.fn(async () => {});
  const merge = vi.fn();
  let scope = { deviceId: options.deviceId === undefined ? 'device' : options.deviceId, sessionId: 'session' };
  let authorityGeneration = 0;
  let reading!: ReturnType<typeof useMobileQuestionReading>;
  let value!: ReturnType<typeof useMobileQuestionJump>;
  function View() {
    reading = useMobileQuestionReading({ accountGeneration: 1, ...scope, tail, clearedAtMs: null, remoteHistoryAvailable: true });
    value = useMobileQuestionJump({
      reading, ...scope, tail, clearedAtMs: null, around,
      isInTimeline: clientId => (options.inTimeline ?? []).includes(clientId),
      captureRawAuthority: () => {
        const captured = authorityGeneration;
        return { isCurrent: () => captured === authorityGeneration, merge };
      },
      syncHistory, onFocus, onNotFound, onError,
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const render = (next: Partial<typeof scope> = {}) => act(async () => {
    scope = { ...scope, ...next };
    root.render(createElement(View));
  });
  await render();
  await tail.refresh();
  return {
    around, page, onFocus, onNotFound, onError, syncHistory, target, successor, late, windowPage, render,
    get value() { return value; },
    get reading() { return reading; },
    holdWindow: () => { holdWindow = true; },
    revokeAuthority: () => { authorityGeneration += 1; },
    unmount: () => act(async () => root.unmount()),
  };
}

async function startColdJump(h: Awaited<ReturnType<typeof mount>>, holdWindow = true) {
  const aroundRows = Promise.withResolvers<RemoteMessage[]>();
  h.around.mockReturnValueOnce(aroundRows.promise);
  if (holdWindow) h.holdWindow();
  await act(async () => { void h.value.jump('target'); });
  return aroundRows;
}

it('reports locating across both reads of a cold jump and clears it before the view moves', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const jump = h.value.jump;
    const aroundRows = await startColdJump(h);
    expect(h.value.locating).toBe(true);
    expect(h.onFocus).not.toHaveBeenCalled();
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    expect(h.around).toHaveBeenCalledExactlyOnceWith('session', 'target', { radius: 8 });
    expect(h.page).toHaveBeenCalledTimes(2);
    expect(h.value.locating).toBe(true);
    expect(h.onFocus).not.toHaveBeenCalled();
    await act(async () => h.windowPage.resolve(historyPage([h.target])));
    expect(h.value.locating).toBe(false);
    expect(h.onFocus).toHaveBeenCalledExactlyOnceWith('target');
    expect(h.reading.active?.section.getSnapshot().ready).toBe(true);
    expect(h.value.jump).toBe(jump);
    const settled = h.value;
    await h.render({});
    expect(h.value).toBe(settled);
  } finally { await h.unmount(); }
});

it('clears locating and reports once when the first read rejects', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const failure = new Error('[SYNC_FAILED] relay down');
    h.around.mockRejectedValueOnce(failure);
    await act(async () => { await h.value.jump('target'); });
    expect(h.value.locating).toBe(false);
    expect(h.onError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(h.onFocus).not.toHaveBeenCalled();
    expect(h.onNotFound).not.toHaveBeenCalled();
    expect(h.syncHistory).not.toHaveBeenCalled();
  } finally { await h.unmount(); }
});

it('clears locating and resyncs instead of reporting when history is unavailable', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    h.around.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] no history'));
    await act(async () => { await h.value.jump('target'); });
    expect(h.value.locating).toBe(false);
    expect(h.syncHistory).toHaveBeenCalledOnce();
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.onFocus).not.toHaveBeenCalled();
  } finally { await h.unmount(); }
});

it('clears locating and reports not found when the question is outside what the read returned', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    h.around.mockResolvedValueOnce([]);
    await act(async () => { await h.value.jump('target'); });
    expect(h.value.locating).toBe(false);
    expect(h.onNotFound).toHaveBeenCalledOnce();
    expect(h.onFocus).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', '[nav-index]', {
      stage: 'jump', code: 'NAV_INDEX_TARGET_NOT_FOUND',
    });
  } finally { await h.unmount(); }
});

it('clears locating without any callback when the jump stops being current after the first read', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const aroundRows = await startColdJump(h);
    await act(async () => h.reading.exit());
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    expect(h.value.locating).toBe(false);
    expect(h.onFocus).not.toHaveBeenCalled();
    expect(h.onNotFound).not.toHaveBeenCalled();
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.page).toHaveBeenCalledTimes(1);
  } finally { await h.unmount(); }
});

it('clears locating without any callback when the jump stops being current after the second read', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const aroundRows = await startColdJump(h);
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    await act(async () => h.reading.exit());
    await act(async () => h.windowPage.resolve(historyPage([h.target])));
    expect(h.value.locating).toBe(false);
    expect(h.reading.active).toBeNull();
    expect(h.onFocus).not.toHaveBeenCalled();
    expect(h.onNotFound).not.toHaveBeenCalled();
    expect(h.onError).not.toHaveBeenCalled();
  } finally { await h.unmount(); }
});

it('clears locating as soon as the reading selection is cancelled, without waiting for the remote read', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const aroundRows = await startColdJump(h);
    expect(h.value.locating).toBe(true);
    await act(async () => h.reading.exit());
    expect(h.reading.active).toBeNull();
    expect(h.value.locating).toBe(false);
    expect(h.around).toHaveBeenCalledOnce();
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    expect(h.value.locating).toBe(false);
    expect(h.onFocus).not.toHaveBeenCalled();
    expect(h.onNotFound).not.toHaveBeenCalled();
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.page).toHaveBeenCalledTimes(1);
  } finally { await h.unmount(); }
});

it('keeps a cold jump that starts after the cancellation busy, and clears it when it settles', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const aroundRows = await startColdJump(h);
    await act(async () => h.reading.exit());
    expect(h.value.locating).toBe(false);
    h.around.mockResolvedValueOnce([h.target, h.successor]);
    await act(async () => { void h.value.jump('target'); });
    expect(h.value.locating).toBe(true);
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    expect(h.value.locating).toBe(true);
    await act(async () => h.windowPage.resolve(historyPage([h.target])));
    expect(h.value.locating).toBe(false);
    expect(h.onFocus).toHaveBeenCalledExactlyOnceWith('target');
  } finally { await h.unmount(); }
});

it('never reports locating for a question that is already in the timeline', async () => {
  const h = await mount({ inTimeline: ['target'] });
  try {
    expect(h.value.locating).toBe(false);
    await act(async () => { await h.value.jump('target'); });
    expect(h.value.locating).toBe(false);
    expect(h.around).not.toHaveBeenCalled();
    expect(h.onFocus).toHaveBeenCalledExactlyOnceWith('target');
  } finally { await h.unmount(); }
});

it('lets a question in the timeline take over a pending cold jump and clears locating at once', async () => {
  const h = await mount({ inTimeline: ['visible'] });
  try {
    expect(h.value.locating).toBe(false);
    const aroundRows = await startColdJump(h);
    await act(async () => { await h.value.jump('visible'); });
    expect(h.value.locating).toBe(false);
    expect(h.onFocus).toHaveBeenCalledExactlyOnceWith('visible');
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    expect(h.onFocus).toHaveBeenCalledOnce();
    expect(h.around).toHaveBeenCalledOnce();
    expect(h.value.locating).toBe(false);
  } finally { await h.unmount(); }
});

it('starts no second read while a cold jump is in flight, for the same or another question', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const aroundRows = await startColdJump(h);
    await act(async () => { await h.value.jump('target'); });
    await act(async () => { await h.value.jump('other'); });
    expect(h.around).toHaveBeenCalledOnce();
    expect(h.value.locating).toBe(true);
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    await act(async () => h.windowPage.resolve(historyPage([h.target])));
    expect(h.onFocus).toHaveBeenCalledExactlyOnceWith('target');
    expect(h.value.locating).toBe(false);
    await act(async () => { await h.value.jump('other'); });
    expect(h.around).toHaveBeenCalledTimes(2);
    expect(h.onNotFound).toHaveBeenCalledOnce();
  } finally { await h.unmount(); }
});

it('does not let a cold jump that was cancelled hold the next one back', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const aroundRows = await startColdJump(h);
    await act(async () => h.reading.exit());
    h.around.mockResolvedValueOnce([h.target, h.successor]);
    await act(async () => { void h.value.jump('target'); });
    expect(h.around).toHaveBeenCalledTimes(2);
    expect(h.value.locating).toBe(true);
    await act(async () => h.windowPage.resolve(historyPage([h.target])));
    expect(h.onFocus).toHaveBeenCalledExactlyOnceWith('target');
    expect(h.value.locating).toBe(false);
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    expect(h.onFocus).toHaveBeenCalledOnce();
    expect(h.page).toHaveBeenCalledTimes(2);
    expect(h.value.locating).toBe(false);
  } finally { await h.unmount(); }
});

it('does not let a cold jump whose authority was revoked hold the next one back', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const aroundRows = await startColdJump(h);
    h.revokeAuthority();
    h.around.mockResolvedValueOnce([h.target, h.successor]);
    await act(async () => { void h.value.jump('target'); });
    expect(h.around).toHaveBeenCalledTimes(2);
    expect(h.value.locating).toBe(true);
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    expect(h.value.locating).toBe(true);
    await act(async () => h.windowPage.resolve(historyPage([h.target])));
    expect(h.value.locating).toBe(false);
    expect(h.onFocus).toHaveBeenCalledExactlyOnceWith('target');
    expect(h.onNotFound).not.toHaveBeenCalled();
    expect(h.onError).not.toHaveBeenCalled();
  } finally { await h.unmount(); }
});

it('clears locating when the session changes under a pending cold jump', async () => {
  const h = await mount();
  try {
    expect(h.value.locating).toBe(false);
    const aroundRows = await startColdJump(h);
    await h.render({ sessionId: 'next-session' });
    expect(h.value.locating).toBe(false);
    await act(async () => aroundRows.resolve([h.target, h.successor]));
    expect(h.onFocus).not.toHaveBeenCalled();
    expect(h.value.locating).toBe(false);
  } finally { await h.unmount(); }
});

it('does nothing without a device', async () => {
  const h = await mount({ deviceId: null });
  try {
    expect(h.value.locating).toBe(false);
    await act(async () => { await h.value.jump('target'); });
    expect(h.around).not.toHaveBeenCalled();
    expect(h.value.locating).toBe(false);
  } finally { await h.unmount(); }
});
