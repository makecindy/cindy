// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { HistoryViewController, projectHistoryView, type HistoryViewPage } from '@cindy/maker-shared/message-window';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMessage } from '../session/types';
import { useMobileQuestionJump, useMobileQuestionReading } from '../session/useMobileQuestionJump';
import { useRouteFocusJump, type RouteFocusStep } from '../session/useRouteFocusJump';

const row = (id: string, seconds: number): RemoteMessage => ({
  id: `row-${id}`, clientId: id, sessionId: 'session', role: 'user', content: 'A question',
  toolUseId: null, agentMeta: null, createdAt: new Date(seconds * 1000).toISOString(),
});
const page = (rows: readonly RemoteMessage[], nextCursor: string | null = null): HistoryViewPage<RemoteMessage> => ({
  version: 1, items: projectHistoryView([...rows], false), hasMore: nextCursor !== null, nextCursor,
});

const early = row('early', 1);
const successor = row('successor', 2);
const latest = row('latest', 4000);

type World = ReturnType<typeof world>;

function world(around: (sessionId: string, clientId: string) => Promise<RemoteMessage[]>) {
  const tail = new HistoryViewController<RemoteMessage>({
    page: async (before?: string) => before === successor.id ? page([early]) : page([latest], latest.id),
    details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }),
    expanded: async () => {},
  });
  return {
    tail,
    around: vi.fn(around),
    screenFocusEffectRan: { current: false },
    messageAuthority: { epoch: 0 },
    onFocus: vi.fn(),
    onNotFound: vi.fn(),
    onError: vi.fn(),
    onUnavailable: vi.fn(),
    step: 'idle' as RouteFocusStep,
    cancel: () => {},
  };
}

function Screen({ w, focused, waitMs }: { w: World; focused: boolean; waitMs?: number }) {
  const routeFocusKey = 'session:early:1';
  const snapshot = useSyncExternalStore((listener) => w.tail.subscribe(listener), () => w.tail.getSnapshot());
  const reading = useMobileQuestionReading({
    accountGeneration: 1, deviceId: 'device', sessionId: 'session', tail: w.tail, clearedAtMs: null,
    remoteHistoryAvailable: true, routeFocusKey,
  });
  const jump = useMobileQuestionJump({
    reading, deviceId: 'device', sessionId: 'session', tail: w.tail, clearedAtMs: null, around: w.around,
    isInTimeline: () => false,
    captureRawAuthority: () => {
      const epoch = w.messageAuthority.epoch;
      return { isCurrent: () => w.screenFocusEffectRan.current && w.messageAuthority.epoch === epoch, merge: () => {} };
    },
    syncHistory: async () => {},
    onFocus: w.onFocus, onNotFound: w.onNotFound, onError: w.onError,
  });
  const routeFocus = useRouteFocusJump({
    focusKey: routeFocusKey, clientId: 'early', inTimeline: false,
    historyReady: snapshot.ready, historyFailed: snapshot.error != null, active: focused,
    jump, cancelJump: reading.cancelJump, onUnavailable: w.onUnavailable, retryMs: 20, waitMs,
  });
  w.step = routeFocus.step;
  w.cancel = routeFocus.cancel;
  return null;
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

const show = (w: World, focused: boolean, waitMs?: number) => act(async () => root.render(createElement(Screen, { w, focused, waitMs })));

async function coldOpen(w: World) {
  await show(w, false);
  await show(w, true);
  await show(w, true);
  await act(async () => { await w.tail.refresh(); });
}

describe('opening an early-message link right after the app starts', () => {
  it('still lands on the message when the page is unfocused at first, the focus flag arrives late and the first sync replaces messages', async () => {
    let firstSync = true;
    const w = world(async () => {
      if (firstSync) {
        firstSync = false;
        w.messageAuthority.epoch += 1;
      }
      return [early, successor];
    });
    await coldOpen(w);
    expect(w.step).not.toBe('cancelled');
    await show(w, true);
    w.screenFocusEffectRan.current = true;
    await vi.waitFor(() => expect(w.onFocus).toHaveBeenCalledWith('early'));
    expect(w.step).toBe('done');
    expect(w.around.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(w.onNotFound).not.toHaveBeenCalled();
    expect(w.onError).not.toHaveBeenCalled();
  });

  it('tells the user a missing message cannot be found instead of staying silent', async () => {
    const w = world(async () => { throw new Error('[NOT_FOUND] Message 不存在'); });
    w.screenFocusEffectRan.current = true;
    await coldOpen(w);
    await vi.waitFor(() => expect(w.onNotFound).toHaveBeenCalledOnce());
    expect(w.onError).not.toHaveBeenCalled();
    expect(w.onFocus).not.toHaveBeenCalled();
    expect(w.step).toBe('done');
  });

  it('hands over to the old lookup, which always ends with a jump or a notice, when the page never becomes current', async () => {
    const w = world(async () => [early, successor]);
    await show(w, true, 300);
    await act(async () => { await w.tail.refresh(); });
    await vi.waitFor(() => expect(w.step).toBe('legacy'), { timeout: 3_000 });
    expect(w.onFocus).not.toHaveBeenCalled();
  });

  it('hands over to the old lookup when the computer never answers', async () => {
    const w = world(() => new Promise<RemoteMessage[]>(() => {}));
    w.screenFocusEffectRan.current = true;
    await show(w, true, 300);
    await act(async () => { await w.tail.refresh(); });
    await vi.waitFor(() => expect(w.step).toBe('legacy'), { timeout: 3_000 });
  });

  it('only gives up when the user acts, not when the list scrolls itself or the layout changes', async () => {
    const w = world(async () => [early, successor]);
    w.screenFocusEffectRan.current = true;
    await show(w, true);
    await show(w, true);
    expect(w.step).toBe('waiting');
    act(() => w.cancel());
    await act(async () => { await w.tail.refresh(); });
    await show(w, true);
    expect(w.step).toBe('cancelled');
    expect(w.around).not.toHaveBeenCalled();
  });
});
