// @vitest-environment jsdom
import { act, createElement as el, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (payload: any) => void;

const h = vi.hoisted(() => ({
  players: [] as any[],
}));

function createPlayer() {
  const listeners = new Map<string, Set<Listener>>();
  const player = {
    status: 'idle',
    duration: 0,
    bufferedPosition: -1,
    pause: vi.fn(),
    play: vi.fn(),
    addListener(event: string, listener: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return { remove: () => listeners.get(event)?.delete(listener) };
    },
    emit(event: string, payload: any) {
      if (event === 'statusChange') player.status = payload.status;
      listeners.get(event)?.forEach((listener) => listener(payload));
    },
  };
  return player;
}

vi.mock('react-native', () => {
  const box = ({ children, testID }: any) => el('div', { 'data-testid': testID }, children);
  return {
    View: box,
    ActivityIndicator: () => null,
    StyleSheet: { create: (value: unknown) => value, absoluteFill: {}, hairlineWidth: 1 },
  };
});
vi.mock('expo', () => ({
  useEvent: (player: any, event: string, initial: any) => {
    const [value, setValue] = useState(initial);
    useEffect(() => {
      const sub = player.addListener(event, setValue);
      return () => sub.remove();
    }, [event, player]);
    return value;
  },
}));
vi.mock('expo-video', () => ({
  useVideoPlayer: (_url: string, setup?: (player: any) => void) => {
    const [player] = useState(() => {
      const next = createPlayer();
      h.players.push(next);
      setup?.(next);
      return next;
    });
    return player;
  },
  VideoView: () => el('video'),
}));
vi.mock('expo-glass-effect', () => ({ GlassView: ({ children }: any) => el('div', null, children) }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => false }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => el('span', { 'data-testid': 'hintText' }, children),
}));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${options.percent}` : key),
  }),
}));

import { NativeVideoPlayer } from '@/session/NativeVideoPlayer';

let container: HTMLDivElement;
let root: Root;

function render(props: { visible: boolean; autoPlay?: boolean; onError?: (detail: string) => void }) {
  act(() => {
    root.render(el(NativeVideoPlayer, {
      onError: props.onError ?? vi.fn(),
      testID: 'player',
      url: 'https://example.test/movie.mp4',
      visible: props.visible,
      autoPlay: props.autoPlay,
    }));
  });
  return h.players[h.players.length - 1];
}

const hint = () => container.querySelector('[data-testid="filePreview.videoBuffering"]');

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  h.players.length = 0;
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe('NativeVideoPlayer', () => {
  it('starts inline playback only after an explicit play action on a visible message', () => {
    const player = render({ visible: true, autoPlay: false });
    expect(player.play).not.toHaveBeenCalled();
    render({ visible: true, autoPlay: true });
    expect(player.play).not.toHaveBeenCalled();
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    expect(player.play).toHaveBeenCalledOnce();
    render({ visible: false, autoPlay: true });
    expect(player.pause).toHaveBeenCalledOnce();
    render({ visible: true, autoPlay: true });
    expect(player.play).toHaveBeenCalledOnce();
  });
  it('shows buffered percent only after a sustained loading state and hides it on resume', () => {
    const player = render({ visible: true });
    player.duration = 100;
    player.bufferedPosition = 42.7;
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(399));
    expect(hint()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(hint()?.textContent).toBe('files.preview.videoBufferingPercent:42');

    player.bufferedPosition = 80;
    act(() => vi.advanceTimersByTime(500));
    expect(hint()?.textContent).toBe('files.preview.videoBufferingPercent:80');

    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    expect(hint()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels the hint delay when hidden and ignores loading events until visible', () => {
    const player = render({ visible: true });
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(399));
    render({ visible: false });
    expect(vi.getTimerCount()).toBe(0);
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(1000));
    expect(hint()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    render({ visible: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops sampling offscreen and restarts a single sampler with fresh progress', () => {
    const player = render({ visible: true });
    const position = vi.fn(() => 25);
    player.duration = 100;
    Object.defineProperty(player, 'bufferedPosition', { get: position });
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(400));
    expect(hint()?.textContent).toBe('files.preview.videoBufferingPercent:25');
    render({ visible: false });
    position.mockReturnValue(75);
    act(() => vi.advanceTimersByTime(5000));
    expect(position).toHaveBeenCalledOnce();
    expect(hint()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    render({ visible: true });
    act(() => vi.advanceTimersByTime(399));
    expect(hint()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(hint()?.textContent).toBe('files.preview.videoBufferingPercent:75');
    render({ visible: true });
    act(() => vi.advanceTimersByTime(1000));
    expect(position).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(1);
    expect(player.play).not.toHaveBeenCalled();
  });

  it('ignores brief loading blips and shows a plain hint before duration is known', () => {
    const player = render({ visible: true });
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(200));
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    act(() => vi.advanceTimersByTime(1000));
    expect(hint()).toBeNull();

    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(400));
    expect(hint()?.textContent).toBe('files.preview.videoBuffering');
  });

  it('pauses once when the page becomes hidden and does not resume when shown again', () => {
    const player = render({ visible: true });
    render({ visible: false });
    render({ visible: false });
    expect(player.pause).toHaveBeenCalledTimes(1);
    render({ visible: true });
    expect(player.pause).toHaveBeenCalledTimes(1);
  });

  it('reports playback errors to the page', () => {
    const onError = vi.fn();
    const player = render({ visible: true, onError });
    act(() => player.emit('statusChange', { status: 'error', error: { message: 'Cannot Open' } }));
    expect(onError).toHaveBeenCalledWith('Cannot Open');
  });

  it('clears pending timers on unmount', () => {
    const player = render({ visible: true });
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(400));
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    root = createRoot(container);
  });
});
