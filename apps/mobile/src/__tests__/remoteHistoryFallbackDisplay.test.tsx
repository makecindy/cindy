// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectHistoryView, type HistoryViewPage } from '@cindy/maker-shared/message-window';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { rememberRecentTask } from '@/session/recentTasks';
import { useRemoteHistoryView } from '@/session/remoteHistoryView';
import { clearRemoteHistoryViews } from '@/session/remoteHistoryViews';
import { remoteSessionStore, useRemoteSessionMessages } from '@/session/remoteSessionStore';
import type { RemoteMessage } from '@/session/types';

vi.mock('@/session/remoteHistoryDiskCache', async (original) => ({
  ...await original<typeof import('@/session/remoteHistoryDiskCache')>(),
  readHistoryViewCache: async () => null,
  writeHistoryDisk: async () => true,
  clearHistoryDisk: async () => undefined,
}));

const row = (id: string, content: string, createdAt = '2026-09-08T00:00:00Z'): RemoteMessage => ({
  id, clientId: id, sessionId: 's', role: 'assistant', content,
  toolUseId: null, agentMeta: null, createdAt,
});
const page = (content: string): HistoryViewPage<RemoteMessage> => ({
  version: 1, items: projectHistoryView([row('a', content)], false), hasMore: false, nextCursor: null,
});

describe('history shown while the phone switches to plain messages', () => {
  let root: Root;
  let latest: ReturnType<typeof useRemoteHistoryView>;
  const frames: string[] = [];
  const readHistoryView = vi.fn<MobileMakerTransport['readHistoryView']>();
  const maker = {
    readHistoryView, readWorkDetails: vi.fn(), setHistoryExpanded: vi.fn(async () => undefined),
  } as unknown as MobileMakerTransport;

  function Screen() {
    latest = useRemoteHistoryView('d', 's', maker, () => true);
    const messages = useRemoteSessionMessages('s');
    frames.push(latest.snapshot.ready ? `history:${latest.snapshot.items.length}` : `plain:${messages.length}`);
    return null;
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    remoteSessionStore.clear();
    clearRemoteHistoryViews();
    readHistoryView.mockReset().mockResolvedValue(page('loaded answer') as never);
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: 'd', deviceName: 'PC', sessionId: 's' } });
    root = createRoot(document.createElement('div'));
    await act(async () => { root.render(createElement(Screen)); });
    await act(async () => { await latest.view.refresh(); });
    frames.length = 0;
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    clearRemoteHistoryViews();
    remoteSessionStore.clear();
    vi.unstubAllGlobals();
  });

  it.each([
    '[UNSUPPORTED_CAPABILITY] History view scan budget exceeded',
    '[UNSUPPORTED_CAPABILITY] History page would split tool context',
    '[CHANNEL_NOT_ALLOWED] History view is unavailable',
  ])('never renders an empty conversation in between: %s', async (message) => {
    readHistoryView.mockRejectedValue(new Error(message));
    await act(async () => { await latest.view.refresh(); });
    await act(async () => { await latest.view.refresh(); });
    expect(frames.at(-1)).toBe('history:1');
    await act(async () => { remoteSessionStore.setLatestMessageWindow('s', [row('b', 'plain answer')]); });
    expect(frames.at(-1)).toBe('plain:1');
    expect(frames).not.toContain('plain:0');
    expect(frames).not.toContain('history:0');
  });

  it('stays on screen after leaving and reopening the task before plain messages arrive', async () => {
    readHistoryView.mockRejectedValue(new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded'));
    await act(async () => { await latest.view.refresh(); });
    await act(async () => { root.unmount(); });
    root = createRoot(document.createElement('div'));
    frames.length = 0;
    await act(async () => { root.render(createElement(Screen)); });
    expect(new Set(frames)).toEqual(new Set(['history:1']));
    expect(latest.needsRawHistory).toBe(true);
    await act(async () => { remoteSessionStore.setLatestMessageWindow('s', [row('b', 'plain answer')]); });
    expect(frames.at(-1)).toBe('plain:1');
  });

  it('ignores plain windows the store turns down', async () => {
    remoteSessionStore.setLatestMessageWindow('s', [row('new', 'newer answer', '2026-09-09T00:00:00Z')]);
    readHistoryView.mockRejectedValue(new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded'));
    await act(async () => { await latest.view.refresh(); });
    let accepted = true;
    await act(async () => { accepted = remoteSessionStore.setLatestMessageWindow('s', [row('old', 'older answer')]); });
    expect(accepted).toBe(false);
    expect(frames.at(-1)).toBe('history:1');
  });

  it.each([
    ['[UNSUPPORTED_CAPABILITY] History view scan budget exceeded', true],
    ['[CHANNEL_NOT_ALLOWED] Old Host', false],
    ['[INTERNAL] transient', false],
  ])('decides whether an empty view needs plain messages: %s', async (message, needed) => {
    readHistoryView.mockRejectedValue(new Error(message));
    await act(async () => { latest.view.reset(); });
    await act(async () => { await latest.view.refresh(); });
    expect(latest.snapshot.ready).toBe(false);
    expect(latest.needsRawHistory).toBe(needed);
  });

  it('asks for plain messages once per fallback, including while they fail to load', async () => {
    readHistoryView.mockRejectedValue(new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable'));
    await act(async () => { await latest.view.refresh(); });
    expect(latest.needsRawHistory).toBe(true);
    await act(async () => { await latest.view.refresh(); });
    expect(latest.needsRawHistory).toBe(true);
    await act(async () => { remoteSessionStore.setLatestMessageWindow('s', [row('b', 'plain answer')]); });
    await act(async () => { await latest.view.refresh(); });
    expect(latest.needsRawHistory).toBe(false);
  });
});
