// @vitest-environment jsdom
import { act, createElement as el, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (payload: any) => void;

const h = vi.hoisted(() => ({
  players: [] as any[],
  frame: () => {},
  screenReader: false,
  dimensions: { width: 400, height: 800 },
  log: vi.fn(),
  health: vi.fn(),
  lifecycle: new Set<(state: string) => void>(),
  appState: 'active',
}));

function createPlayer() {
  const listeners = new Map<string, Set<Listener>>();
  const player = {
    status: 'idle',
    duration: 0,
    currentTime: 0,
    playing: false,
    muted: false,
    bufferedPosition: -1,
    pause: vi.fn(),
    play: vi.fn(),
    replay: vi.fn(),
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

vi.mock('@/debug/structuredDiagnosticEvents', () => ({ recordMobileHealth: h.health }));
vi.mock('react-native', () => {
  const box = ({ children, testID, accessible, accessibilityLabel, accessibilityRole }: any) =>
    el('div', { 'data-testid': testID, 'aria-label': accessible ? accessibilityLabel : undefined, role: accessibilityRole }, children);
  return {
    AppState: {
      get currentState() { return h.appState; },
      addEventListener: (_name: string, listener: (state: string) => void) => {
        h.lifecycle.add(listener);
        return { remove: () => h.lifecycle.delete(listener) };
      },
    },
    Platform: { OS: 'ios' },
    View: box,
    useWindowDimensions: () => h.dimensions,
    Pressable: ({ onPress, accessibilityLabel, children, disabled }: any) =>
      el('button', { onClick: onPress, 'aria-label': accessibilityLabel, disabled }, children),
    ActivityIndicator: () => el('i', { 'data-testid': 'spinner' }),
    StyleSheet: { create: (value: unknown) => value, absoluteFill: {}, hairlineWidth: 1 },
  };
});
vi.mock('@/hooks/useScreenReaderEnabled', () => ({ useScreenReaderEnabled: () => h.screenReader }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ left: 0, right: 0, bottom: 0 }) }));
vi.mock('lucide-react-native', () => ({
  Maximize: () => null, Pause: () => null, Play: () => null, RotateCcw: () => null,
  RotateCw: () => null, Volume2: () => null, VolumeX: () => null,
}));
vi.mock('@/theme', () => ({ ThemeOverrideProvider: ({ children }: any) => children }));
vi.mock('@/session/AudioPlayerScrubber', () => ({ AudioPlayerScrubber: () => null }));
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
  VideoView: ({ onFirstFrameRender }: any) => { h.frame = onFirstFrameRender; return el('video'); },
}));
vi.mock('expo-glass-effect', () => ({ GlassView: ({ children }: any) => el('div', null, children) }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => false }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => el('span', { 'data-testid': 'hintText' }, children),
}));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: h.log }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${Object.values(options).join(':')}` : key),
  }),
}));

import { startMessageMediaOpen, type MessageImageOpen } from '@/session/messageImageOpen';
import { markPeerPlaybackReporting, reportPeerPlaybackRange } from '@/device-link/peerPlaybackStart';
import { NativeVideoPlayer, type SlowVideoStart } from '@/session/NativeVideoPlayer';
import type { VideoPreviewOptions } from '@/session/VideoPreviewControls';
import { useVideoPreviewChrome } from '@/session/useVideoPreviewChrome';

let container: HTMLDivElement;
let root: Root;

function render(props: { startAt?: number; onSlowStart?: (start: SlowVideoStart) => Promise<void> | void; visible: boolean; preview?: VideoPreviewOptions; url?: string; timing?: MessageImageOpen; autoPlay?: boolean; onError?: (detail: string) => void }) {
  act(() => {
    root.render(el(NativeVideoPlayer, {
      timing: props.timing,
      onError: props.onError ?? vi.fn(),
      testID: 'player',
      url: props.url ?? 'https://example.test/movie.mp4',
      visible: props.visible,
      autoPlay: props.autoPlay,
      startAt: props.startAt,
      preview: props.preview,
      onSlowStart: props.onSlowStart,
    }));
  });
  return h.players[h.players.length - 1];
}

const hint = () => container.querySelector('[data-testid="filePreview.videoBuffering"]');

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  h.players.length = 0;
  h.dimensions = { width: 400, height: 800 };
  h.screenReader = false;
  h.log.mockClear();
  h.health.mockClear();
  h.appState = 'active';
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe('NativeVideoPlayer', () => {
  it('keeps the same playing or paused preview, mute and position across rotation and hides chrome only while playing', () => {
    const onControlsVisible = vi.fn();
    const props = { visible: true, preview: { onControlsVisible } };
    const click = (label: string) => act(() => container.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click());
    const player = render(props);
    player.duration = 90;
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    click('message.richAnswer.playVideo');
    act(() => player.emit('playingChange', { isPlaying: true }));
    player.currentTime = 51;
    act(() => player.emit('timeUpdate', { currentTime: 51 }));
    click('message.attachmentPreview.audioMute');
    expect(player.muted).toBe(true);
    h.dimensions = { width: 800, height: 400 };
    expect(render(props)).toBe(player);
    expect(container.textContent).toContain('00:51');
    expect(player.pause).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(3300));
    expect(onControlsVisible).toHaveBeenLastCalledWith(false);
    expect(player.timeUpdateEventInterval).toBe(0);
    click('files.preview.videoControls');
    expect(player.timeUpdateEventInterval).toBe(0.25);
    click('files.preview.pauseVideo');
    act(() => player.emit('playingChange', { isPlaying: false }));
    click('message.attachmentPreview.audioBackTen');
    h.dimensions = { width: 400, height: 800 };
    expect(render(props)).toBe(player);
    expect(player.currentTime).toBe(41);
    expect(player.pause).toHaveBeenCalledOnce();
    expect(player.play).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(3300));
    expect(onControlsVisible).toHaveBeenLastCalledWith(true);
  });

  it.each(['dismiss', 'action', 'rail'] as const)(
    'hides paused video controls on the first surface tap after a menu interaction (%s)', mode => {
      let chrome!: ReturnType<typeof useVideoPreviewChrome>;
      function Preview() {
        chrome = useVideoPreviewChrome();
        return el(NativeVideoPlayer, { onError: vi.fn(), url: 'https://example.test/paused.mp4',
          visible: true, autoPlay: false, preview: chrome.preview });
      }
      act(() => root.render(el(Preview)));
      act(() => chrome.onMenuOpenChange(true, mode === 'rail' ? 'rail' : undefined));
      // A native menu dismissed without a selection sends no action callback.
      if (mode === 'action') act(() => chrome.onMenuOpenChange(false));
      expect(chrome.visible).toBe(true);
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="files.preview.videoControls"]')!.click());
      if (mode === 'rail') act(() => chrome.onMenuOpenChange(false, 'rail'));
      expect(chrome.visible).toBe(false);
    });

  it.each(['action', 'surface', 'button'] as const)(
    'keeps controls while the header menu is open and resumes hiding after the menu is done (%s)', finish => {
      let chrome!: ReturnType<typeof useVideoPreviewChrome>;
      function Preview() {
        chrome = useVideoPreviewChrome();
        return el(NativeVideoPlayer, { onError: vi.fn(), url: 'https://example.test/menu.mp4', visible: true, preview: chrome.preview });
      }
      const click = (label: string) => act(() => container.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click());
      act(() => root.render(el(Preview)));
      const player = h.players[h.players.length - 1];
      act(() => player.emit('playingChange', { isPlaying: true }));
      act(() => vi.advanceTimersByTime(3000));
      act(() => chrome.onMenuOpenChange(true));
      act(() => vi.advanceTimersByTime(60_000));
      expect(chrome.visible).toBe(true);

      if (finish === 'action') act(() => chrome.onMenuOpenChange(false));
      if (finish === 'button') click('message.attachmentPreview.audioMute');
      if (finish === 'surface') {
        click('files.preview.videoControls');
        expect(chrome.visible).toBe(false);
        click('files.preview.videoControls');
      }
      expect(chrome.visible).toBe(true);
      act(() => vi.advanceTimersByTime(3000));
      expect(chrome.visible).toBe(true);
      act(() => vi.advanceTimersByTime(300));
      expect(chrome.visible).toBe(false);
    });

  it('keeps the side-rail pin when a control button clears the menu flag', () => {
    let chrome!: ReturnType<typeof useVideoPreviewChrome>;
    function Preview() {
      chrome = useVideoPreviewChrome();
      return el(NativeVideoPlayer, { onError: vi.fn(), url: 'https://example.test/rail.mp4', visible: true, preview: chrome.preview });
    }
    act(() => root.render(el(Preview)));
    const player = h.players[h.players.length - 1];
    act(() => player.emit('playingChange', { isPlaying: true }));
    act(() => chrome.onMenuOpenChange(true, 'rail'));
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="message.attachmentPreview.audioMute"]')!.click());
    act(() => vi.advanceTimersByTime(60_000));
    expect(chrome.visible).toBe(true);
    act(() => chrome.onMenuOpenChange(false, 'rail'));
    act(() => vi.advanceTimersByTime(3300));
    expect(chrome.visible).toBe(false);
  });

  it('brings controls back when the header menu is touched just as they hide', () => {
    const onControlsVisible = vi.fn();
    const player = render({ visible: true, preview: { onControlsVisible } });
    act(() => player.emit('playingChange', { isPlaying: true }));
    act(() => vi.advanceTimersByTime(3300));
    expect(onControlsVisible).toHaveBeenLastCalledWith(false);
    render({ visible: true, preview: { onControlsVisible, menuOpen: true } });
    expect(onControlsVisible).toHaveBeenLastCalledWith(true);
  });

  it('leaves controls available during screen reader navigation', () => {
    h.screenReader = true;
    const onControlsVisible = vi.fn();
    const player = render({ visible: true, preview: { onControlsVisible } });
    act(() => player.emit('playingChange', { isPlaying: true }));
    act(() => vi.advanceTimersByTime(5000));
    expect(onControlsVisible).toHaveBeenLastCalledWith(true);
    expect(container.querySelector('[aria-label="files.preview.pauseVideo"]')).not.toBeNull();
  });

  it.each(['ready', 'hidden', 'paused', 'seek', 'slow', 'playing', 'noFrame', 'short'])(
    'only shortens initial iOS waits with a decoded frame and sufficient contiguous throughput (%s)', mode => {
      const url = 'http://127.0.0.1:5678/' + 'z'.repeat(43);
      const props = { url, visible: true, autoPlay: true };
      const player = render(props);
      player.currentTime = 0;
      player.duration = mode === 'short' ? 5 : 10;
      const options = vi.fn();
      Object.defineProperty(player, 'bufferOptions', { set: options });
      act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      if (mode !== 'noFrame') h.frame();
      act(() => player.emit('statusChange', { status: 'loading' }));
      reportPeerPlaybackRange(url, 0, 99, 1000, 100);
      if (mode === 'hidden') render({ ...props, visible: false });
      if (mode === 'paused') act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      if (mode === 'playing') act(() => player.emit('playingChange', { isPlaying: true }));
      if (mode === 'seek') reportPeerPlaybackRange(url, 600, 699, 1000, 100);
      act(() => vi.advanceTimersByTime(mode === 'slow' ? 4000 : 500));
      reportPeerPlaybackRange(url, 100, 299, 1000, 100);
      reportPeerPlaybackRange(url, 100, 299, 1000, 100);
      expect(player.play).toHaveBeenCalledOnce();
      expect(options.mock.calls.map(([value]) => value.waitsToMinimizeStalling)).toEqual(mode === 'ready' ? [false, true] : []);
    },
  );

  it.each(['waiting', 'slow', 'seek', 'hidden', 'noFrame'])(
    'starts iOS autoplay from initial loading only when the requested frame and bandwidth are ready (%s)', mode => {
      const url = 'http://127.0.0.1:5678/' + 'y'.repeat(43);
      const props = { url, visible: true, autoPlay: true };
      const player = render(props);
      player.currentTime = 0;
      player.duration = 10;
      act(() => player.emit('statusChange', { status: 'loading' }));
      if (mode !== 'noFrame') h.frame();
      reportPeerPlaybackRange(url, 0, 99, 1000, 100);
      if (mode === 'hidden') render({ ...props, visible: false });
      if (mode === 'seek') reportPeerPlaybackRange(url, 600, 699, 1000, 100);
      act(() => vi.advanceTimersByTime(mode === 'slow' ? 4000 : 500));
      reportPeerPlaybackRange(url, 100, 299, 1000, 100);
      expect(player.play).toHaveBeenCalledTimes(mode === 'waiting' ? 1 : 0);
      act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      expect(player.play).toHaveBeenCalledTimes(mode === 'hidden' ? 0 : 1);
    },
  );

  const MB = 1024 * 1024;
  const PREFIX = 128 * 1024;
  function openStream(size: number, seconds: number, props: Partial<Parameters<typeof render>[0]>) {
    const url = 'http://127.0.0.1:5678/' + 'q'.repeat(43);
    const player = render({ url, visible: true, ...props });
    player.duration = seconds;
    player.currentTime = 0;
    act(() => player.emit('statusChange', { status: 'loading' }));
    h.frame();
    reportPeerPlaybackRange(url, 0, PREFIX - 1, size, PREFIX);
    let at = 0, received = PREFIX;
    return { player, deliver(seconds: number, megabytes: number) {
      act(() => vi.advanceTimersByTime(seconds * 1000 - at));
      at = seconds * 1000;
      const end = Math.min(size, megabytes * MB);
      if (end > received) reportPeerPlaybackRange(url, received, end - 1, size, PREFIX);
      received = Math.max(received, end);
    } };
  }
  const risingLine = [[3.6, 1.1], [6.5, 2.1], [8.6, 3.1], [10.2, 4.1], [11.5, 5.1], [12.6, 6.1]] as const;

  it.each(['message', 'fullscreen'])('starts as soon as the rising speed can finish the rest in time (%s)', mode => {
    const { player, deliver } = openStream(23.6 * MB, 26, mode === 'message' ? { autoPlay: true } : { preview: { onControlsVisible: vi.fn() } });
    const options = vi.fn();
    Object.defineProperty(player, 'bufferOptions', { set: options });
    if (mode === 'fullscreen') act(() => container.querySelector<HTMLElement>('[aria-label="message.richAnswer.playVideo"]')!.click());
    for (const [seconds, megabytes] of risingLine.slice(0, 3)) deliver(seconds, megabytes);
    expect(options).not.toHaveBeenCalled();
    for (const [seconds, megabytes] of risingLine.slice(3)) deliver(seconds, megabytes);
    expect(options.mock.calls.map(([value]) => value.waitsToMinimizeStalling)).toEqual([false, true]);
    expect(player.play).toHaveBeenCalledOnce();
  });

  it('never starts the full-screen video before the person presses play', () => {
    const { player, deliver } = openStream(23.6 * MB, 26, { preview: { onControlsVisible: vi.fn() } });
    const options = vi.fn();
    Object.defineProperty(player, 'bufferOptions', { set: options });
    for (const [seconds, megabytes] of risingLine) deliver(seconds, megabytes);
    expect(options).not.toHaveBeenCalled();
    act(() => container.querySelector<HTMLElement>('[aria-label="message.richAnswer.playVideo"]')!.click());
    expect(player.play).toHaveBeenCalledOnce();
    expect(options).toHaveBeenCalledTimes(2);
  });

  it('asks once for a smaller video when the original would keep the person waiting, until playback begins', () => {
    const slow = vi.fn();
    const { player, deliver } = openStream(23.6 * MB, 26, { autoPlay: true, onSlowStart: slow });
    deliver(2, 0.4);
    expect(slow).not.toHaveBeenCalled();
    for (const second of [4, 6, 8]) deliver(second, second / 5);
    expect(slow).toHaveBeenCalledOnce();
    const start: SlowVideoStart = slow.mock.calls[0][0];
    expect(start.playRequested()).toBe(true);
    expect(start.needed()).toBe(true);
    player.playing = true;
    expect(start.needed()).toBe(false);
  });

  it('recognizes a line that needs far longer than converting would even when blocks arrive four at a time', () => {
    const slow = vi.fn();
    const { deliver } = openStream(23.6 * MB, 26, { autoPlay: true, onSlowStart: slow });
    for (const [seconds, megabytes] of [[2.1, 1.125], [4.2, 2.125], [6.3, 3.125], [8.4, 4.125], [10.5, 5.125]]) deliver(seconds, megabytes);
    expect(slow).toHaveBeenCalledOnce();
    expect(slow.mock.calls[0][0].needed()).toBe(true);
  });

  it('keeps the original when the line has caught up by the time a smaller video is ready', () => {
    const slow = vi.fn();
    const { deliver } = openStream(23.6 * MB, 26, { preview: { onControlsVisible: vi.fn() }, onSlowStart: slow });
    for (const [seconds, megabytes] of risingLine.slice(0, 4)) deliver(seconds, megabytes);
    expect(slow).toHaveBeenCalledOnce();
    expect(slow.mock.calls[0][0].needed()).toBe(false);
    expect(slow.mock.calls[0][0].playRequested()).toBe(false);
  });

  it('does not count background time toward the slow-line check while previewing in full screen', () => {
    const slow = vi.fn();
    openStream(23.6 * MB, 26, { preview: { onControlsVisible: vi.fn() }, onSlowStart: slow });
    h.appState = 'inactive';
    h.lifecycle.forEach(listener => listener('inactive'));
    act(() => vi.advanceTimersByTime(60000));
    h.appState = 'active';
    h.lifecycle.forEach(listener => listener('active'));
    act(() => vi.advanceTimersByTime(1000));
    expect(slow).not.toHaveBeenCalled();
  });

  it.each([['steady line', 23.6, 26, 1.1], ['small file', 3, 26, 0.02], ['long film', 100, 600, 0.05], ['light video', 5, 60, 0.2]] as const)(
    'does not ask the computer for a smaller video needlessly (%s)', (_name, size, seconds, speed) => {
      const slow = vi.fn();
      const { deliver } = openStream(size * MB, seconds, { autoPlay: true, onSlowStart: slow });
      for (let second = 1; second <= 10; second++) deliver(second, second * speed);
      expect(slow).not.toHaveBeenCalled();
    },
  );

  it('requests a smaller preview promptly for a 97s 92MB video on a slow relay instead of waiting 40s', () => {
    const slow = vi.fn();
    const { deliver } = openStream(91.53 * MB, 97, { autoPlay: true, onSlowStart: slow });
    for (const second of [1, 2, 3, 4]) deliver(second, second * 0.78);
    expect(slow).toHaveBeenCalledOnce();
    expect(slow.mock.calls[0][0].needed()).toBe(true);
  });

  it('shows how much arrived, when it should start and when a smoother version is being prepared', async () => {
    let settle!: () => void;
    const { player, deliver } = openStream(23.6 * MB, 26, { autoPlay: true,
      onSlowStart: () => new Promise<void>(done => { settle = done; }) });
    deliver(1, 0.5);
    deliver(2, 1);
    expect(hint()?.textContent).toBe('files.preview.videoBufferingPercent:2');
    deliver(3, 1.5);
    expect(hint()?.textContent).toBe('files.preview.videoSwitchingToSmooth');
    await act(async () => settle());
    act(() => vi.advanceTimersByTime(500));
    expect(hint()?.textContent).toMatch(/^files\.preview\.videoBufferingEstimate:6:\d+$/);
    player.bufferedPosition = 13;
    act(() => vi.advanceTimersByTime(500));
    expect(hint()?.textContent).toMatch(/^files\.preview\.videoBufferingEstimate:50:\d+$/);
  });

  it('does not promise a start time before the person presses play', () => {
    const { deliver } = openStream(23.6 * MB, 26, { preview: { onControlsVisible: vi.fn() } });
    for (const [seconds, megabytes] of risingLine.slice(0, 3)) deliver(seconds, megabytes);
    act(() => vi.advanceTimersByTime(500));
    expect(hint()?.textContent).toBe('files.preview.videoBufferingPercent:13');
  });

  it.each(['stalled', 'brief', 'paused', 'hidden', 'remote', 'inactive'])(
    'asks for a smaller video at the current position only when playback itself is stuck (%s)', mode => {
      const slow = vi.fn();
      const props = { url: mode === 'remote' ? 'https://example.test/movie.mp4' : 'http://127.0.0.1:5678/' + 's'.repeat(43),
        visible: true, autoPlay: true, onSlowStart: slow };
      const player = render(props);
      player.duration = 90;
      const playing = (isPlaying: boolean) => act(() => { player.playing = isPlaying; player.emit('playingChange', { isPlaying }); });
      act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      playing(true);
      player.currentTime = 41.5;
      if (mode === 'paused') playing(false);
      act(() => player.emit('statusChange', { status: 'loading' }));
      if (mode !== 'paused') playing(false);
      act(() => vi.advanceTimersByTime(2900));
      expect(slow).not.toHaveBeenCalled();
      if (mode === 'brief') { act(() => player.emit('statusChange', { status: 'readyToPlay' })); playing(true); }
      if (mode === 'hidden') render({ ...props, visible: false });
      if (mode === 'inactive') h.appState = 'inactive';
      act(() => vi.advanceTimersByTime(5000));
      expect(slow).toHaveBeenCalledTimes(mode === 'stalled' ? 1 : 0);
      if (mode !== 'stalled') return;
      const start: SlowVideoStart = slow.mock.calls[0][0];
      expect([start.needed(), start.playRequested(), start.startAt()]).toEqual([true, true, 41.5]);
      act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      playing(true);
      expect(start.needed()).toBe(false);
    },
  );

  it('starts counting a mid-play stall again when the app comes back to the foreground', () => {
    const slow = vi.fn();
    const player = render({ url: 'http://127.0.0.1:5678/' + 's'.repeat(43), visible: true, autoPlay: true, onSlowStart: slow });
    player.duration = 90;
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    act(() => { player.playing = true; player.emit('playingChange', { isPlaying: true }); });
    player.currentTime = 41.5;
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => { player.playing = false; player.emit('playingChange', { isPlaying: false }); });
    h.appState = 'inactive';
    act(() => h.lifecycle.forEach(listener => listener('inactive')));
    act(() => vi.advanceTimersByTime(5000));
    expect(slow).not.toHaveBeenCalled();
    h.appState = 'active';
    act(() => h.lifecycle.forEach(listener => listener('active')));
    act(() => vi.advanceTimersByTime(2900));
    expect(slow).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(200));
    expect(slow).toHaveBeenCalledTimes(1);
    expect(slow.mock.calls[0][0].startAt()).toBe(41.5);
  });

  it('opens a replacement video at the position where the previous one got stuck', () => {
    expect(render({ visible: true, autoPlay: true, startAt: 41.5 }).currentTime).toBe(41.5);
    h.players.length = 0;
    act(() => root.render(null));
    expect(render({ visible: true, autoPlay: true }).currentTime).toBe(0);
  });

  it.each(['loading', 'left', 'playing', 'suspended'])('reports prolonged foreground video startup only (%s)', mode => {
    const props = { url: 'http://127.0.0.1:5678/' + 'x'.repeat(43), visible: true, autoPlay: true };
    const player = render(props);
    player.currentTime = 0;
    act(() => player.emit('statusChange', { status: 'loading' }));
    h.frame();
    if (mode === 'left') render({ ...props, visible: false });
    if (mode === 'playing') act(() => player.emit('playingChange', { isPlaying: true }));
    if (mode === 'suspended') h.lifecycle.forEach(listener => listener('background'));
    act(() => vi.advanceTimersByTime(10000));
    if (mode === 'loading') {
      expect(h.health).toHaveBeenCalledExactlyOnceWith({
        code: 'MOBILE_VIDEO_START_SLOW', durationMs: 10000, action: 'frame', phase: 'unwatched',
      });
    }
    else expect(h.health).not.toHaveBeenCalled();
  });

  it('starts exactly once when the contiguous data arrives before the first frame', () => {
    const url = 'http://127.0.0.1:5678/' + 'w'.repeat(43);
    const player = render({ url, visible: true, autoPlay: true });
    player.duration = 10;
    player.currentTime = 0;
    act(() => player.emit('statusChange', { status: 'loading' }));
    reportPeerPlaybackRange(url, 0, 99, 1000, 100);
    act(() => vi.advanceTimersByTime(500));
    reportPeerPlaybackRange(url, 100, 299, 1000, 100);
    expect(player.play).not.toHaveBeenCalled();
    h.frame();
    h.frame();
    expect(player.play).toHaveBeenCalledOnce();
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    expect(player.play).toHaveBeenCalledOnce();
  });

  it.each(['frameFirst', 'frameLast'])('starts when the download completes before playback is eligible (%s)', mode => {
    const url = 'http://127.0.0.1:5678/' + 'e'.repeat(43);
    const player = render({ url, visible: true, autoPlay: true });
    player.duration = 10;
    player.currentTime = 0;
    act(() => player.emit('statusChange', { status: 'loading' }));
    if (mode === 'frameFirst') h.frame();
    reportPeerPlaybackRange(url, 0, 99, 1000, 100);
    act(() => vi.advanceTimersByTime(500));
    reportPeerPlaybackRange(url, 100, 999, 1000, 100);
    expect(player.play).toHaveBeenCalledTimes(mode === 'frameFirst' ? 1 : 0);
    h.frame();
    expect(player.play).toHaveBeenCalledOnce();
  });

  it('starts after returning to the foreground when the frame arrived while inactive', () => {
    const url = 'http://127.0.0.1:5678/' + 'f'.repeat(43);
    const player = render({ url, visible: true, autoPlay: true });
    player.duration = 10;
    player.currentTime = 0;
    act(() => player.emit('statusChange', { status: 'loading' }));
    reportPeerPlaybackRange(url, 0, 99, 1000, 100);
    act(() => vi.advanceTimersByTime(500));
    reportPeerPlaybackRange(url, 100, 299, 1000, 100);
    h.appState = 'inactive';
    h.lifecycle.forEach(listener => listener('inactive'));
    h.frame();
    expect(player.play).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(60000));
    h.appState = 'active';
    h.lifecycle.forEach(listener => listener('active'));
    expect(player.play).toHaveBeenCalledOnce();
  });

  it('counts neither inactive time nor inactive bytes toward the startup throughput gate', () => {
    const url = 'http://127.0.0.1:5678/' + 'g'.repeat(43);
    const player = render({ url, visible: true, autoPlay: true });
    player.duration = 10;
    player.currentTime = 0;
    act(() => player.emit('statusChange', { status: 'loading' }));
    h.frame();
    reportPeerPlaybackRange(url, 0, 99, 1000, 100);
    h.appState = 'inactive';
    h.lifecycle.forEach(listener => listener('inactive'));
    act(() => vi.advanceTimersByTime(60000));
    reportPeerPlaybackRange(url, 100, 299, 1000, 100);
    h.appState = 'active';
    h.lifecycle.forEach(listener => listener('active'));
    expect(player.play).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(500));
    reportPeerPlaybackRange(url, 300, 599, 1000, 100);
    expect(player.play).toHaveBeenCalledOnce();
  });

  it('does not count a long inactive period against data that already arrived in the foreground', () => {
    const url = 'http://127.0.0.1:5678/' + 'h'.repeat(43);
    const player = render({ url, visible: true, autoPlay: true });
    player.duration = 10;
    player.currentTime = 0;
    act(() => player.emit('statusChange', { status: 'loading' }));
    reportPeerPlaybackRange(url, 0, 99, 1000, 100);
    act(() => vi.advanceTimersByTime(500));
    reportPeerPlaybackRange(url, 100, 299, 1000, 100);
    h.appState = 'inactive';
    h.lifecycle.forEach(listener => listener('inactive'));
    h.frame();
    act(() => vi.advanceTimersByTime(60000));
    expect(player.play).not.toHaveBeenCalled();
    h.appState = 'active';
    h.lifecycle.forEach(listener => listener('active'));
    expect(player.play).toHaveBeenCalledOnce();
  });

  it('resumes the video startup measurement without counting time in the background', () => {
    const url = 'http://127.0.0.1:5678/' + 'r'.repeat(43);
    const player = render({ url, visible: true, autoPlay: true });
    player.currentTime = 0;
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(6000));
    h.lifecycle.forEach(listener => listener('background'));
    act(() => vi.advanceTimersByTime(60000));
    h.lifecycle.forEach(listener => listener('active'));
    expect(h.health).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(4000));
    expect(h.health).toHaveBeenCalledExactlyOnceWith({
      code: 'MOBILE_VIDEO_START_SLOW', durationMs: 10000, action: 'no_frame', phase: 'unwatched',
    });
  });

  const stalledStart = (letter: string, props: { autoPlay?: boolean; preview?: { onControlsVisible(value: boolean): void } } = { autoPlay: true }) => {
    const url = 'http://127.0.0.1:5678/' + letter.repeat(43);
    const unmark = markPeerPlaybackReporting(url);
    const show = (visible: boolean, next = props) => render({ url, visible, ...next });
    const player = show(true);
    player.duration = 10;
    player.currentTime = 0;
    act(() => player.emit('statusChange', { status: 'loading' }));
    const report = (start: number, end: number, size = 1000) => {
      reportPeerPlaybackRange(url, start, end, size, 100);
      act(() => vi.advanceTimersByTime(500));
    };
    const finish = () => {
      try { act(() => vi.advanceTimersByTime(10000)); } finally { unmark(); }
    };
    return { url, player, show, report, finish };
  };
  const slow = (action: string, phase: string) => ({ code: 'MOBILE_VIDEO_START_SLOW', durationMs: 10000, action, phase });

  it.each([
    ['nothing forwarded yet', 'a', 1000, [], true, 'frame', 'none'],
    ['only the prepared opening bytes forwarded', 'b', 1000, [[0, 99]], false, 'no_frame', 'opening'],
    ['bytes past the opening forwarded', 'c', 10 * MB, [[0, 99], [100, 199]], true, 'frame', 'beyond'],
    ['every byte forwarded', 'd', 1000, [[0, 99], [100, 999]], false, 'no_frame', 'complete'],
    ['a gap in the forwarded bytes', 'e', 1000, [[0, 99], [500, 599]], false, 'no_frame', 'gap'],
  ] as const)('tells how far forwarding got while it was watched (%s)', (_name, letter, size, ranges, frame, action, phase) => {
    const { report, finish } = stalledStart(letter);
    if (frame) h.frame();
    for (const [start, end] of ranges) report(start, end, size);
    finish();
    expect(h.health).toHaveBeenCalledExactlyOnceWith(slow(action, phase));
  });

  it('tells when watching ended because the start check let playback begin', () => {
    const { player, report, finish } = stalledStart('f');
    report(0, 99);
    report(100, 299);
    h.frame();
    expect(player.play).toHaveBeenCalledOnce();
    finish();
    expect(h.health).toHaveBeenCalledExactlyOnceWith(slow('frame', 'ended'));
  });

  it('does not tell how far forwarding got when bytes moved before the start was watched', () => {
    const { player, show, report, finish } = stalledStart('g', { autoPlay: false });
    report(0, 99);
    expect(show(true, { autoPlay: true })).toBe(player);
    finish();
    expect(h.health).toHaveBeenCalledExactlyOnceWith(slow('no_frame', 'unknown'));
  });

  it('does not tell how far forwarding got for a player rebuilt on the same stream', () => {
    const { url, show, finish } = stalledStart('h');
    act(() => root.unmount());
    root = createRoot(container);
    const rebuilt = show(true);
    rebuilt.duration = 10;
    rebuilt.currentTime = 0;
    act(() => rebuilt.emit('statusChange', { status: 'loading' }));
    reportPeerPlaybackRange(url, 0, 99, 1000, 100);
    finish();
    expect(h.health).toHaveBeenCalledExactlyOnceWith(slow('no_frame', 'unknown'));
  });

  it.each([[true, 'unknown'], [false, 'unwatched']] as const)(
    'does not tell how far forwarding got after the video was hidden and shown again (reporting: %s)', (reporting, phase) => {
    const url = 'http://127.0.0.1:5678/' + (reporting ? 'u' : 'v').repeat(43);
    const unmark = reporting ? markPeerPlaybackReporting(url) : () => {};
    try {
      const player = render({ url, visible: true, autoPlay: true });
      player.duration = 10;
      player.currentTime = 0;
      act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      expect(player.play).toHaveBeenCalledOnce();
      act(() => player.emit('statusChange', { status: 'loading' }));
      reportPeerPlaybackRange(url, 0, 99, 1000, 100);
      render({ url, visible: false, autoPlay: true });
      render({ url, visible: true, autoPlay: true });
      act(() => vi.advanceTimersByTime(10000));
      expect(player.play).toHaveBeenCalledOnce();
    } finally { unmark(); }
    expect(h.health).toHaveBeenCalledExactlyOnceWith(slow('no_frame', phase));
  });

  it('does not claim playback was sent after the app went to the background and came back', () => {
    const { player, finish } = stalledStart('j');
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    expect(player.play).toHaveBeenCalledOnce();
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(6000));
    h.appState = 'background';
    h.lifecycle.forEach(listener => listener('background'));
    act(() => vi.advanceTimersByTime(30000));
    h.appState = 'active';
    h.lifecycle.forEach(listener => listener('active'));
    finish();
    expect(player.play).toHaveBeenCalledOnce();
    expect(h.health).toHaveBeenCalledExactlyOnceWith(slow('no_frame', 'none'));
  });

  it('does not claim playback is still waiting after the preview restarts a video from its end', () => {
    const { player, report, finish } = stalledStart('k', { autoPlay: true, preview: { onControlsVisible: vi.fn() } });
    report(0, 99);
    player.currentTime = 10;
    act(() => player.emit('timeUpdate', { currentTime: 10 }));
    report(900, 999);
    act(() => container.querySelector<HTMLElement>('[aria-label="message.richAnswer.playVideo"]')!.click());
    expect(player.replay).toHaveBeenCalledOnce();
    player.currentTime = 0;
    act(() => player.emit('timeUpdate', { currentTime: 0 }));
    finish();
    expect(player.play).not.toHaveBeenCalled();
    expect(h.health).toHaveBeenCalledExactlyOnceWith(slow('no_frame', 'gap'));
  });

  it('distinguishes first frame from readiness, late frames, and duplicate callbacks', () => {
    const timing = startMessageMediaOpen('video', true);
    timing.request();
    vi.advanceTimersByTime(210);
    timing.dequeued();
    vi.advanceTimersByTime(80);
    timing.record('tap');
    vi.advanceTimersByTime(310);
    timing.ready();
    const player = render({ visible: true, timing });
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    const frames = () => h.log.mock.calls.filter(call => call[2] === 'native video first frame');
    expect(frames()).toHaveLength(0);
    render({ visible: false, timing });
    const stale = h.frame;
    stale();
    act(() => root.render(null));
    render({ visible: true, timing });
    stale();
    expect(frames()).toHaveLength(0);
    vi.advanceTimersByTime(77);
    h.frame();
    h.frame();
    expect(frames()).toHaveLength(1);
    expect(frames()[0][3]).toMatchObject({ openId: timing.openId, elapsedMs: 77 });
    expect(h.log).toHaveBeenCalledWith('debug', 'files', 'message video open', expect.objectContaining({
      stage: 'firstFrame', elapsedMs: 677, displayMs: 77, tapToFrameMs: 387, queueMs: 210, resolveMs: 600,
    }));
    expect(JSON.stringify(h.log.mock.calls)).not.toContain('example.test');
  });

  it('does not count a prefetched cover as a post-tap video frame', () => {
    const timing = startMessageMediaOpen('video', true);
    render({ visible: true, timing });
    h.frame();
    vi.advanceTimersByTime(90);
    timing.record('tap');
    timing.record('tap');
    const events = h.log.mock.calls.filter(call => call[2] === 'message video open').map(call => call[3]);
    expect(events.map(event => event.stage)).toEqual(['prefetch', 'firstFrame', 'tap']);
    expect(events[1]).not.toHaveProperty('tapToFrameMs');
    expect(events[2]).toMatchObject({ frameBeforeTap: true, elapsedMs: 90 });
  });

  it('records one departure after the first frame if playback never began', () => {
    const timing = startMessageMediaOpen('video');
    timing.record('firstFrame');
    vi.advanceTimersByTime(2300);
    timing.record('left');
    timing.record('left');
    timing.playing();
    const events = h.log.mock.calls.filter(call => call[2] === 'message video open').map(call => call[3]);
    expect(events.map(event => event.stage)).toEqual(['tap', 'firstFrame', 'left']);
    expect(events[2]).toMatchObject({ elapsedMs: 2300 });
  });

  it('times actual playback separately from the prefetched frame, excluding resume', () => {
    const timing = startMessageMediaOpen('video', true);
    render({ visible: true, timing });
    h.frame();
    vi.advanceTimersByTime(400);
    timing.record('tap');
    const player = render({ visible: true, timing, autoPlay: true });
    vi.advanceTimersByTime(530);
    act(() => player.emit('playingChange', { isPlaying: true }));
    act(() => player.emit('playingChange', { isPlaying: false }));
    act(() => player.emit('playingChange', { isPlaying: true }));
    const starts = h.log.mock.calls.filter(call => call[3]?.stage === 'playing');
    expect(starts).toHaveLength(1);
    expect(starts[0][3]).toMatchObject({ tapToPlayingMs: 530, elapsedMs: 930 });
  });

  it('hides the buffering indicator while off screen and delays it again on return', () => {
    const player = render({ visible: true });
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(3000));
    expect(hint()).not.toBeNull();
    render({ visible: false });
    expect(hint()).toBeNull();
    act(() => vi.advanceTimersByTime(3000));
    expect(vi.getTimerCount()).toBe(0);
    render({ visible: true });
    expect(hint()).toBeNull();
    act(() => vi.advanceTimersByTime(400));
    expect(hint()).not.toBeNull();
  });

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
  it('shows an accessible buffered percent only during sustained loading', () => {
    const player = render({ visible: true });
    player.duration = 100;
    player.bufferedPosition = 42.7;
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(399));
    expect(hint()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(hint()?.querySelectorAll('[data-testid="spinner"]')).toHaveLength(1);
    expect(hint()?.getAttribute('role')).toBe('progressbar');
    expect(hint()?.getAttribute('aria-label')).toBe('files.preview.videoBufferingPercent:42');
    expect(hint()?.textContent).toBe('files.preview.videoBufferingPercent:42');
    player.bufferedPosition = 80;
    act(() => vi.advanceTimersByTime(500));
    expect(hint()?.textContent).toBe('files.preview.videoBufferingPercent:80');

    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    expect(hint()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores brief loading blips and shows a spinner in preview before duration is known', () => {
    const player = render({ visible: true, preview: { onControlsVisible: vi.fn() } });
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(200));
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
    act(() => vi.advanceTimersByTime(1000));
    expect(hint()).toBeNull();

    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(400));
    expect(hint()?.getAttribute('aria-label')).toBe('files.preview.videoBuffering');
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
    act(() => vi.advanceTimersByTime(399));
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    root = createRoot(container);
  });
});
