// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { HistoryViewController, projectHistoryView, type HistoryViewPage } from '@cindy/maker-shared/message-window';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMessage } from '../session/types';
import { useMobileQuestionJump, useMobileQuestionReading } from '../session/useMobileQuestionJump';
import { useRouteFocusJump, type RouteFocusStep } from '../session/useRouteFocusJump';
import { readFileSync } from 'node:fs';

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
    onLegacyTimeout: vi.fn(),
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
    jump, cancelJump: reading.cancelJump, onUnavailable: w.onUnavailable, onLegacyTimeout: w.onLegacyTimeout,
    retryMs: 20, waitMs, legacyMs: 300,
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

  it('ends with a could-not-locate notice when the page never becomes current and the old lookup gets nowhere', async () => {
    const w = world(async () => [early, successor]);
    await show(w, true, 300);
    await act(async () => { await w.tail.refresh(); });
    await vi.waitFor(() => {
      expect(w.onLegacyTimeout).toHaveBeenCalledOnce();
      expect(w.step).toBe('expired');
    }, { timeout: 3_000 });
    expect(w.onFocus).not.toHaveBeenCalled();
    expect(w.onNotFound).not.toHaveBeenCalled();
  });

  it('ends with a could-not-locate notice when the computer never answers', async () => {
    const w = world(() => new Promise<RemoteMessage[]>(() => {}));
    w.screenFocusEffectRan.current = true;
    await show(w, true, 300);
    await act(async () => { await w.tail.refresh(); });
    await vi.waitFor(() => {
      expect(w.onLegacyTimeout).toHaveBeenCalledOnce();
      expect(w.step).toBe('expired');
    }, { timeout: 3_000 });
    expect(w.onFocus).not.toHaveBeenCalled();
  });

  it('shows not-found as a notice that stays readable instead of a sync failure, for links and my questions alike', () => {
    const screen = readFileSync('app/sessions/[sessionId].tsx', 'utf8');
    expect(screen).toContain("onNotFound: () => showTransientNotice(t('session.screen.locateMessageNotFound'), SESSION_TRANSIENT_NOTICE_READ_MS),");
    expect(screen).toContain("onLegacyTimeout: () => showTransientNotice(t('session.screen.locateMessageTimedOut'), SESSION_TRANSIENT_NOTICE_READ_MS),");
    expect(screen).not.toContain("setError(t('session.screen.locateMessageNotFound'))");
    expect(screen).toContain('  const routeFocusForeground = useRouteFocusForeground(routeFocusKey, appStateActive);');
    expect(screen).toContain('    active: creationScreenFocused && routeFocusForeground,\n    jump: jumpToQuestion,');
    expect(readFileSync('src/session/SessionTransientNotice.tsx', 'utf8')).toContain('export const SESSION_TRANSIENT_NOTICE_READ_MS = 3000;');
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
