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
    jump: null as null | ((clientId: string) => Promise<unknown>),
    reading: null as null | ReturnType<typeof useMobileQuestionReading>,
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

function LinkScreen({ w, link }: { w: World; link: { key: string; clientId: string } }) {
  const snapshot = useSyncExternalStore((listener) => w.tail.subscribe(listener), () => w.tail.getSnapshot());
  const reading = useMobileQuestionReading({
    accountGeneration: 1, deviceId: 'device', sessionId: 'session', tail: w.tail, clearedAtMs: null,
    remoteHistoryAvailable: true, routeFocusKey: link.key,
  });
  const shown = reading.snapshot?.items ?? snapshot.items;
  const found = shown.some((item) => item.type === 'messages' && item.messages.some((message) => message.clientId === link.clientId));
  const jump = useMobileQuestionJump({
    reading, deviceId: 'device', sessionId: 'session', tail: w.tail, clearedAtMs: null, around: w.around,
    isInTimeline: () => false,
    captureRawAuthority: () => ({ isCurrent: () => true, merge: () => {} }),
    syncHistory: async () => {},
    onFocus: w.onFocus, onNotFound: w.onNotFound, onError: w.onError,
  });
  const routeFocus = useRouteFocusJump({
    focusKey: link.key, clientId: link.clientId, inTimeline: reading.active === null && found,
    historyReady: snapshot.ready, historyFailed: snapshot.error != null, active: true,
    jump, cancelJump: reading.cancelJump, onUnavailable: w.onUnavailable, onLegacyTimeout: w.onLegacyTimeout,
    retryMs: 20, legacyMs: 300,
  });
  w.step = routeFocus.step;
  w.jump = jump;
  w.reading = reading;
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
    vi.useFakeTimers();
    try {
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
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(w.step).toBe('retrying');
      expect(w.onFocus).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(w.onFocus).toHaveBeenCalledWith('early');
      expect(w.step).toBe('done');
      expect(w.around.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(w.onNotFound).not.toHaveBeenCalled();
      expect(w.onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells the user a missing message cannot be found instead of staying silent', async () => {
    const w = world(async () => { throw new Error('[NOT_FOUND] Message 不存在'); });
    w.screenFocusEffectRan.current = true;
    await coldOpen(w);
    await vi.waitFor(() => expect(w.onNotFound).toHaveBeenCalledOnce());
    expect(w.onError).not.toHaveBeenCalled();
    expect(w.onFocus).not.toHaveBeenCalled();
    expect(w.step).toBe('expired');
  });

  it('ends with a could-not-locate notice when the page never becomes current and the old lookup gets nowhere', async () => {
    vi.useFakeTimers();
    try {
      const w = world(async () => [early, successor]);
      await show(w, true, 300);
      await act(async () => { await w.tail.refresh(); });

      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(w.step).toBe('legacy');
      await act(async () => { await vi.advanceTimersByTimeAsync(299); });
      expect(w.onLegacyTimeout).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(w.onLegacyTimeout).toHaveBeenCalledOnce();
      expect(w.step).toBe('expired');
      expect(w.onFocus).not.toHaveBeenCalled();
      expect(w.onNotFound).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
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
    const screen = readFileSync('app/sessions/[sessionId].tsx', 'utf8').replace(/\r\n/g, '\n');
    expect(screen).toContain("onNotFound: () => showTransientNotice(t('session.screen.locateMessageNotFound'), SESSION_TRANSIENT_NOTICE_READ_MS),");
    expect(screen).toContain("onLegacyTimeout: () => showTransientNotice(t('session.screen.locateMessageTimedOut'), SESSION_TRANSIENT_NOTICE_READ_MS),");
    expect(screen).not.toContain("setError(t('session.screen.locateMessageNotFound'))");
    expect(screen).toContain('  const routeFocusForeground = useRouteFocusForeground(routeFocusKey, appStateActive);');
    expect(screen).toContain('          if (!found && !remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)) return releasePendingRouteFocusLookup();\n          if (!found) showTransientNotice');
    expect(screen).toContain("    if (routeFocusStep === 'cancelled' || routeFocusStep === 'expired' || (!existingItemKey && routeFocusStep !== 'legacy')) return;");
    expect(screen).toContain('    inTimeline: Boolean(routeFocusClientId && !detachedReading && findMobileRenderItemKeyByClientId(renderItems, routeFocusClientId)),');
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

describe('opening links while an earlier part of the task is open for reading', () => {
  const origin = row('origin', 0.2);
  const ancient = row('ancient', 0.5);
  const ordered = [origin, ancient, early, successor, latest];
  const aroundOf = new Map(ordered.map((message, index) => [message.clientId, ordered.slice(index, Math.min(index + 2, 4))]));
  let pending: Map<string, { resolve: (rows: RemoteMessage[]) => void; reject: (error: unknown) => void }>;

  async function readingWorld(hold: readonly string[] = []) {
    pending = new Map();
    const w = world((_session, clientId) => {
      if (hold.includes(clientId)) return new Promise<RemoteMessage[]>((resolve, reject) => pending.set(clientId, { resolve, reject }));
      const rows = aroundOf.get(clientId);
      return rows ? Promise.resolve(rows) : Promise.reject(new Error('[NOT_FOUND] Message 不存在'));
    });
    w.tail = new HistoryViewController<RemoteMessage>({
      page: async (before?: string) => before === latest.id ? page([successor], successor.id)
        : before === successor.id ? page([early], early.id)
          : before === early.id ? page([ancient], ancient.id)
            : before === ancient.id ? page([origin]) : page([latest], latest.id),
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => {},
    });
    await act(async () => { await w.tail.refresh(); });
    return w;
  }
  const open = (w: World, key: string, clientId: string) =>
    act(async () => root.render(createElement(LinkScreen, { w, link: { key, clientId } })));
  const shownInReading = (w: World) => (w.reading?.snapshot?.items ?? [])
    .flatMap((item) => item.type === 'messages' ? item.messages.map((message) => message.clientId) : []);

  async function readingAncientAndEarly() {
    const w = await readingWorld();
    await open(w, 'session:early:1', 'early');
    await vi.waitFor(() => expect(w.onFocus).toHaveBeenCalledWith('early'));
    await act(async () => { await w.reading!.loadOlder({ onHistoryError: () => {}, onHistoryUnavailable: async () => {} }); });
    expect(shownInReading(w)).toEqual(['ancient', 'early']);
    w.onFocus.mockClear();
    w.around.mockClear();
    return w;
  }

  it('lands again on the same message the reading window shows', async () => {
    const w = await readingAncientAndEarly();
    await open(w, 'session:early:2', 'early');
    await vi.waitFor(() => expect(w.onFocus).toHaveBeenCalledExactlyOnceWith('early'), { timeout: 1_000 });
    expect(w.step).toBe('done');
  });

  it('lands on another message the reading window shows', async () => {
    const w = await readingAncientAndEarly();
    await open(w, 'session:ancient:2', 'ancient');
    await vi.waitFor(() => expect(w.onFocus).toHaveBeenCalledExactlyOnceWith('ancient'), { timeout: 1_000 });
    expect(w.step).toBe('done');
  });

  it('lands on an older message outside the reading window', async () => {
    const w = await readingAncientAndEarly();
    await open(w, 'session:origin:2', 'origin');
    await vi.waitFor(() => expect(w.onFocus).toHaveBeenCalledExactlyOnceWith('origin'), { timeout: 1_000 });
    expect(w.step).toBe('done');
  });

  it('settles on a message from the latest screen once the reading window closes, without looking it up', async () => {
    const w = await readingAncientAndEarly();
    await open(w, 'session:latest:2', 'latest');
    await vi.waitFor(() => expect(w.step).toBe('done'), { timeout: 1_000 });
    expect(w.reading?.active).toBeNull();
    expect(w.tail.getSnapshot().items.some((item) => item.type === 'messages' && item.messages.some((message) => message.clientId === 'latest'))).toBe(true);
    expect(w.around).not.toHaveBeenCalled();
    expect(w.onNotFound).not.toHaveBeenCalled();
  });

  it('says the message cannot be found when the new link points nowhere', async () => {
    const w = await readingAncientAndEarly();
    await open(w, 'session:missing:2', 'missing');
    await vi.waitFor(() => expect(w.onNotFound).toHaveBeenCalledOnce(), { timeout: 1_000 });
    expect(w.onFocus).not.toHaveBeenCalled();
    expect(w.step).toBe('expired');
  });

  it('lands on another card from my questions inside the open reading window', async () => {
    const w = await readingAncientAndEarly();
    await act(async () => { await w.jump!('ancient'); });
    expect(w.onFocus).toHaveBeenCalledExactlyOnceWith('ancient');
    expect(w.onNotFound).not.toHaveBeenCalled();
    expect(w.onError).not.toHaveBeenCalled();
  });

  it('neither jumps nor speaks up when the page goes away while a jump is still on its way', async () => {
    const w = await readingWorld(['ancient', 'missing']);
    await open(w, 'session:ancient:1', 'ancient');
    await vi.waitFor(() => expect(pending.has('ancient')).toBe(true));
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => {
      pending.get('ancient')!.resolve([ancient]);
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    });
    expect(w.onFocus).not.toHaveBeenCalled();
    expect(w.onNotFound).not.toHaveBeenCalled();
    expect(w.onError).not.toHaveBeenCalled();
    expect(w.onLegacyTimeout).not.toHaveBeenCalled();
  });

  it('only honours the last link when an earlier jump is still on its way', async () => {
    const w = await readingWorld(['ancient', 'missing']);
    await open(w, 'session:ancient:1', 'ancient');
    await vi.waitFor(() => expect(pending.has('ancient')).toBe(true));
    await open(w, 'session:missing:2', 'missing');
    await vi.waitFor(() => expect(pending.has('missing')).toBe(true));
    await open(w, 'session:early:3', 'early');
    await vi.waitFor(() => expect(w.onFocus).toHaveBeenCalledExactlyOnceWith('early'), { timeout: 1_000 });
    await act(async () => {
      pending.get('ancient')!.resolve([ancient]);
      pending.get('missing')!.reject(new Error('[NOT_FOUND] Message 不存在'));
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    });
    expect(w.onFocus).toHaveBeenCalledExactlyOnceWith('early');
    expect(w.onNotFound).not.toHaveBeenCalled();
    expect(w.onError).not.toHaveBeenCalled();
    expect(w.step).toBe('done');
  });
});
