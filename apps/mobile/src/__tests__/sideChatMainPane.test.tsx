// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { SideChatMainPane } from '../session/SideChatMainPane';
import type { RemoteSession } from '../session/types';

vi.mock('react-native', () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  ActivityIndicator: () => null,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ PaneViewportProvider: 'div' }));
vi.mock('@/platform/gestureHandler', () => ({ GestureDetector: 'div' }));
vi.mock('@/theme', () => ({ spacing: {}, useTheme: () => ({ colors: {} }) }));
vi.mock('../session/SessionPaneDivider', () => ({ PANE_DIVIDER_BAND: 48, useSessionPaneDivider: () => ({}) }));
const live = vi.hoisted(() => ({
  running: true, phase: undefined as string | undefined, log: vi.fn(),
}));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: live.log, mobileDebugEnabled: () => true }));
vi.mock('../session/remoteSessionStore', () => ({
  useSessionMessages: () => [],
  remoteSessionStore: {
    subscribe: () => () => {},
    getSessionLiveActivity: () => live.phase ? { phase: live.phase } : null,
    isSessionRunning: () => live.running,
  },
}));
afterEach(() => {
  live.running = true;
  live.phase = undefined;
  live.log.mockClear();
});
vi.mock('../session/messageRenderModel', () => ({ buildMobileMessageRenderItems: (rows: unknown) => rows }));
vi.mock('../session/MessageRenderer', () => ({
  MessageRenderer: ({ items, screenWidth, onReturnToMain, isSessionStreaming }: {
    items: { content: string; sessionId: string }[];
    screenWidth: number;
    isSessionStreaming: boolean;
    onReturnToMain?(text: string, sourceId: string): void;
  }) => <div data-width={screenWidth} data-streaming={String(isSessionStreaming)}>{items.map(row =>
    <button key={row.content} disabled={!onReturnToMain} onClick={() => onReturnToMain?.(row.content, row.sessionId)}>{row.content}</button>)}</div>,
}));

it('reads only the parent, refreshes its progress, and stops when hidden or offline', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  let count = 0;
  const listMessages = vi.fn(async (sessionId: string) => [{ sessionId, content: `update-${++count}` }]);
  const maker = { listMessages } as unknown as ComponentProps<typeof SideChatMainPane>['maker'];
  const render = (active: boolean, online: boolean) => act(async () => {
    root.render(<SideChatMainPane split={{ mainWidth: 440, chatWidth: 320, parentId: 'main', bounds: { min: 280, max: 440 } }}
      parent={null} maker={maker} deviceId="device" active={active} online={online}
      left={0} top={0} bottom={0} height={390} onResize={vi.fn()} />);
  });
  try {
    await render(true, true);
    expect(listMessages).toHaveBeenCalledWith('main', expect.anything());
    expect(host.textContent).toContain('update-1');
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(host.textContent).toContain('update-2');
    await render(false, true);
    await vi.advanceTimersByTimeAsync(30000);
    await render(true, false);
    await vi.advanceTimersByTimeAsync(30000);
    expect(listMessages).toHaveBeenCalledTimes(2);
    await render(true, true);
    expect(host.textContent).toContain('update-3');
    await act(async () => root.unmount());
    await vi.advanceTimersByTimeAsync(30000);
    expect(listMessages).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('previews only results from the selected child and never reads an uncreated child from the host', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const onReturnToMain = vi.fn();
  const child = { id: 'child', parentSessionId: 'main', source: 'side-chat', createdAt: new Date(2).toISOString() } as RemoteSession;
  const listMessages = vi.fn(async () => [
    { sessionId: 'main', createdAt: new Date(3).toISOString(), content: 'other' },
    { sessionId: 'child', createdAt: new Date(1).toISOString(), content: 'inherited' },
    { sessionId: 'child', createdAt: new Date(3).toISOString(), content: 'result' },
  ]);
  const maker = { listMessages } as unknown as ComponentProps<typeof SideChatMainPane>['maker'];
  const render = (pending: boolean) => act(async () => {
    root.render(<SideChatMainPane split={{ mainWidth: 440, chatWidth: 320, parentId: 'main', bounds: { min: 280, max: 440 } }}
      parent={null} child={{ ...child, pendingLocalCreation: pending }} maker={maker} deviceId="device" active online
      left={0} top={0} bottom={0} height={390} onResize={vi.fn()} onReturnToMain={onReturnToMain} />);
  });
  try {
    await render(true);
    expect(listMessages).not.toHaveBeenCalled();
    await render(false);
    expect(listMessages).toHaveBeenCalledExactlyOnceWith('child', expect.anything());
    expect(host.textContent).toBe('result');
    expect(host.querySelector('[data-width="320"]')).toBeTruthy();
    expect(onReturnToMain).not.toHaveBeenCalled();
    act(() => host.querySelector('button')!.click());
    expect(onReturnToMain).toHaveBeenCalledExactlyOnceWith('result', 'child');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('keeps promoted task history separate and stops fast polling after a completed turn', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  live.running = false;
  const host = document.createElement('div');
  const root = createRoot(host);
  const listMessages = vi.fn(async () => [
    { sessionId: 'main', createdAt: new Date(1).toISOString(), content: 'inherited' },
    { sessionId: 'main', createdAt: new Date(2).toISOString(), content: 'own' },
  ]);
  const maker = { listMessages } as unknown as ComponentProps<typeof SideChatMainPane>['maker'];
  const render = (end: number, promoted: boolean) => act(async () => {
    const parent = { id: 'main', createdAt: new Date(2).toISOString(), sideChatPromoted: promoted,
      activeTurnStartedAt: 8, lastTurnEndedAt: end } as RemoteSession;
    root.render(<SideChatMainPane split={{ mainWidth: 440, chatWidth: 320, parentId: 'main', bounds: { min: 280, max: 440 } }}
      parent={parent} maker={maker} deviceId="device" active online
      left={0} top={0} bottom={0} height={390} onResize={vi.fn()} />);
  });
  const streaming = () => host.querySelector('[data-streaming]')?.getAttribute('data-streaming');
  try {
    await render(10, true);
    expect(host.textContent).toBe('own');
    expect(streaming()).toBe('false');
    await act(async () => { await vi.advanceTimersByTimeAsync(14999); });
    expect(listMessages).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(listMessages).toHaveBeenCalledTimes(2);
    await render(8, false);
    expect(host.textContent).toBe('inheritedown');
    expect(streaming()).toBe('false');
    await render(7, true);
    expect(streaming()).toBe('true');
    live.phase = 'completed';
    await render(7, true);
    expect(streaming()).toBe('false');
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('reports a safe code once per failure transition and signals recovery after retries', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const root = createRoot(document.createElement('div'));
  const denied = { code: 'PERMISSION_DENIED', message: 'private response' };
  const listMessages = vi.fn().mockRejectedValueOnce(denied).mockRejectedValueOnce(denied)
    .mockRejectedValueOnce(new Error('private text')).mockResolvedValue([]);
  const maker = { listMessages } as unknown as ComponentProps<typeof SideChatMainPane>['maker'];
  const render = (active: boolean) => act(async () => {
    root.render(<SideChatMainPane split={{ mainWidth: 440, chatWidth: 320, parentId: 'main', bounds: { min: 280, max: 440 } }}
      parent={null} maker={maker} deviceId="device" active={active} online
      left={0} top={0} bottom={0} height={390} onResize={vi.fn()} />);
  });
  try {
    await render(true);
    await render(false);
    await render(true);
    expect(live.log).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', 'side chat preview failed', { code: 'SYNC_PERMISSION_DENIED' });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(live.log).toHaveBeenLastCalledWith('warn', 'device-link', 'side chat preview failed', { code: 'SYNC_FAILED' });
    await act(async () => { await vi.advanceTimersByTimeAsync(12500); });
    expect(live.log).toHaveBeenCalledTimes(3);
    expect(live.log).toHaveBeenLastCalledWith('info', 'device-link', 'side chat preview recovered');
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('keeps the smaller page after a payload retry and backs off when a request fails', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const root = createRoot(document.createElement('div'));
  const requests: number[] = [];
  const maker = { listMessages: async (_id: string, { limit }: { limit: number }) => {
    requests.push(limit);
    if (limit > 20) throw new Error('PAYLOAD_TOO_LARGE');
    if (requests.length === 3) throw new Error('offline');
    return [];
  } } as unknown as ComponentProps<typeof SideChatMainPane>['maker'];
  const step = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    await act(async () => root.render(<SideChatMainPane
      split={{ mainWidth: 440, chatWidth: 320, parentId: 'main', bounds: { min: 280, max: 440 } }}
      parent={null} maker={maker} deviceId="device" active online
      left={0} top={0} bottom={0} height={390} onResize={vi.fn()} />));
    expect(requests).toEqual([60, 20]);
    await step(2500);
    expect(requests).toEqual([60, 20, 20]);
    await step(4999);
    expect(requests).toHaveLength(3);
    await step(1);
    await step(2500);
    expect(requests).toEqual([60, 20, 20, 20, 20]);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
