// @vitest-environment jsdom
import { act, createElement as el, useEffect, useMemo, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (payload: any) => void;

const h = vi.hoisted(() => ({
  players: [] as any[],
  frame: () => {},
  enterFullscreen: () => {},
  leaveFullscreen: () => {},
  screenReader: false,
  dimensions: { width: 400, height: 800 },
  log: vi.fn(),
  health: vi.fn(),
  lifecycle: new Set<(state: string) => void>(),
  appState: 'active',
  platform: 'ios',
  speedAction: null as null | ((id: string) => void),
}));

function createPlayer() {
  const listeners = new Map<string, Set<Listener>>();
  let rate = 1;
  const player = {
    status: 'idle',
    duration: 0,
    currentTime: 0,
    playing: false,
    muted: false,
    bufferedPosition: -1,
    preservesPitch: false,
    rateWrites: vi.fn(),
    nativePausedBeforeObservation: false,
    get playbackRate() { return rate; },
    set playbackRate(next: number) {
      player.rateWrites(next);
      if (h.platform === 'ios' && (!player.playing || player.nativePausedBeforeObservation)) player.play();
      rate = next;
      player.emit('playbackRateChange', { playbackRate: rate });
    },
    pause: vi.fn(),
    play: vi.fn(),
    addListener(event: string, listener: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return { remove: () => listeners.get(event)?.delete(listener) };
    },
    queued(event: string, payload: any) {
      listeners.get(event)?.forEach((listener) => listener(payload));
    },
    emit(event: string, payload: any) {
      if (event === 'statusChange') player.status = payload.status;
      if (event === 'playingChange') {
        player.playing = payload.isPlaying;
        player.nativePausedBeforeObservation = false;
      }
      player.queued(event, payload);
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
    Platform: { get OS() { return h.platform; } },
    View: box,
    useWindowDimensions: () => h.dimensions,
    Pressable: ({ onPress, accessibilityLabel, accessibilityState, children, disabled, testID }: any) =>
      el('button', { onClick: onPress, 'aria-label': accessibilityLabel, 'aria-expanded': accessibilityState?.expanded,
        disabled, 'data-testid': testID }, children),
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
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({
  AnchoredPullDownMenu: ({ actions, children, open, onAction, onOpenChange, testID }: any) => {
    h.speedAction = onAction;
    return el('div', { 'data-testid': testID }, children, open && el('div', { role: 'menu' },
      ...actions.map(({ id, title, state }: any) => el('button', {
        key: id, role: 'menuitemradio', 'aria-checked': state === 'on',
        onClick: () => { onOpenChange(false); onAction(id); },
      }, title)),
      el('button', { onClick: () => onOpenChange(false), 'aria-label': 'dismiss speed menu' }),
    ));
  },
}));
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
    const player = useMemo(() => {
      const next = createPlayer();
      h.players.push(next);
      setup?.(next);
      return next;
    }, [_url]);
    return player;
  },
  VideoView: ({ onFirstFrameRender, onFullscreenEnter, onFullscreenExit }: any) => {
    h.frame = onFirstFrameRender;
    h.enterFullscreen = onFullscreenEnter;
    h.leaveFullscreen = onFullscreenExit;
    return el('video');
  },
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
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${options.percent}` : key),
  }),
}));

import { startMessageMediaOpen, type MessageImageOpen } from '@/session/messageImageOpen';
import { reportPeerPlaybackRange } from '@/device-link/peerPlaybackStart';
import { NativeVideoPlayer } from '@/session/NativeVideoPlayer';

let container: HTMLDivElement;
let root: Root;

function render(props: { visible: boolean; preview?: { onControlsVisible(value: boolean): void }; url?: string; timing?: MessageImageOpen; autoPlay?: boolean; onError?: (detail: string) => void }) {
  act(() => {
    root.render(el(NativeVideoPlayer, {
      timing: props.timing,
      onError: props.onError ?? vi.fn(),
      testID: 'player',
      url: props.url ?? 'https://example.test/movie.mp4',
      visible: props.visible,
      autoPlay: props.autoPlay,
      preview: props.preview,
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
  h.platform = 'ios';
  h.speedAction = null;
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

  it('leaves controls available during screen reader navigation', () => {
    h.screenReader = true;
    const onControlsVisible = vi.fn();
    const player = render({ visible: true, preview: { onControlsVisible } });
    act(() => player.emit('playingChange', { isPlaying: true }));
    act(() => vi.advanceTimersByTime(5000));
    expect(onControlsVisible).toHaveBeenLastCalledWith(true);
    expect(container.querySelector('[aria-label="files.preview.pauseVideo"]')).not.toBeNull();
  });

  const rateButton = () => container.querySelector<HTMLButtonElement>('[data-testid="video.playbackRate"]')!;
  const chooseRate = (label: string) => {
    const item = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
      .find(button => button.textContent === label)!;
    act(() => item.click());
  };
  const activeMenuRate = () => container.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent;
  const openRates = () => act(() => rateButton().click());
  const preview = { onControlsVisible: vi.fn() };
  const ready = (player: ReturnType<typeof createPlayer>) => {
    player.duration = 90;
    act(() => player.emit('statusChange', { status: 'readyToPlay' }));
  };

  it('queues speed while paused without waking the iOS player and applies it after real playback starts', () => {
    const player = render({ visible: true, preview });
    ready(player);
    expect(rateButton().textContent).toBe('1×');
    openRates();
    expect(Array.from(container.querySelectorAll('[role="menuitemradio"]'), item => item.textContent)).toEqual(['1×', '1.25×', '1.5×', '2×']);
    chooseRate('1.5×');
    expect(player.play).not.toHaveBeenCalled();
    expect(player.rateWrites).not.toHaveBeenCalled();
    expect(rateButton().textContent).toBe('1×');
    openRates();
    expect(activeMenuRate()).toBe('1.5×');
    expect(player.preservesPitch).toBe(false);
    act(() => player.emit('playbackRateChange', { playbackRate: 1 }));
    expect(activeMenuRate()).toBe('1.5×');
    act(() => player.emit('playingChange', { isPlaying: true }));
    expect(player.rateWrites).toHaveBeenCalledExactlyOnceWith(1.5);
    expect(player.preservesPitch).toBe(true);
    expect(rateButton().textContent).toBe('1.5×');
    act(() => player.emit('playingChange', { isPlaying: false }));
    act(() => player.emit('playingChange', { isPlaying: true }));
    expect(player.rateWrites).toHaveBeenCalledOnce();
  });

  it.each(['transport pause', 'hidden preview', 'system fullscreen'])('does not restart iOS on a stale event after %s and keeps the pending rate for Play', (how) => {
    const player = render({ visible: true, preview });
    const press = (label: string) => act(() => container.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click());
    ready(player);
    openRates();
    chooseRate('1.5×');
    act(() => {
      h.appState = 'background';
      player.emit('playingChange', { isPlaying: true });
    });
    h.appState = 'active';
    player.pause.mockImplementation(() => { player.nativePausedBeforeObservation = true; });
    if (how === 'transport pause') {
      press('files.preview.pauseVideo');
    } else if (how === 'hidden preview') {
      expect(render({ visible: false, preview })).toBe(player);
      expect(render({ visible: true, preview })).toBe(player);
    } else {
      press('files.preview.fullscreenVideo');
      player.nativePausedBeforeObservation = true;
    }
    expect(player.pause).toHaveBeenCalledTimes(how === 'system fullscreen' ? 0 : 1);
    expect(player.playing).toBe(true);
    expect(player.nativePausedBeforeObservation).toBe(true);
    act(() => player.queued('playingChange', { isPlaying: true }));
    expect(player.rateWrites).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();
    expect(rateButton().textContent).toBe('1×');
    if (how === 'system fullscreen') act(() => h.leaveFullscreen());
    act(() => player.emit('playingChange', { isPlaying: false }));
    openRates();
    expect(activeMenuRate()).toBe('1.5×');
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="dismiss speed menu"]')!.click());
    press('message.richAnswer.playVideo');
    expect(player.play).toHaveBeenCalledOnce();
    expect(player.rateWrites).not.toHaveBeenCalled();
    act(() => player.emit('playingChange', { isPlaying: true }));
    expect(player.rateWrites).toHaveBeenCalledExactlyOnceWith(1.5);
    expect(rateButton().textContent).toBe('1.5×');
  });

  it('unlocks rate adjustment after iOS fullscreen only after actual post-exit progression', () => {
    const player = render({ visible: true, preview });
    const press = (label: string) => act(() => container.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click());
    ready(player);
    player.currentTime = 22;
    act(() => player.emit('playingChange', { isPlaying: true }));
    openRates();
    chooseRate('2×');
    expect(rateButton().textContent).toBe('2×');
    press('files.preview.fullscreenVideo');
    act(() => h.leaveFullscreen());
    openRates();
    chooseRate('1×');
    expect(player.rateWrites.mock.calls).toEqual([[2]]);
    act(() => { vi.advanceTimersByTime(130); player.emit('timeUpdate', { currentTime: 21.5 }); });
    expect(player.rateWrites.mock.calls).toEqual([[2]]);
    act(() => { vi.advanceTimersByTime(130); player.emit('timeUpdate', { currentTime: 21.98 }); });
    press('message.attachmentPreview.audioForwardTen');
    act(() => { vi.advanceTimersByTime(130); player.emit('timeUpdate', { currentTime: 31.98 }); });
    expect(player.rateWrites.mock.calls).toEqual([[2]]);
    act(() => {
      vi.advanceTimersByTime(125);
      player.currentTime = 32.25;
      player.emit('timeUpdate', { currentTime: 32.22 });
    });
    expect(player.rateWrites.mock.calls).toEqual([[2], [1]]);
    expect(rateButton().textContent).toBe('1×');
    expect(player.play).not.toHaveBeenCalled();
    expect(player.pause).not.toHaveBeenCalled();
  });

  it.each(['native resume', 'still paused', 'entry unconfirmed'])(
    'resolves an explicit preview pause after iOS fullscreen only with confirmed SDK resume (%s)',
    (mode) => {
      const player = render({ visible: true, preview });
      const press = (label: string) => act(() => container.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click());
      ready(player);
      player.currentTime = 22;
      act(() => player.emit('playingChange', { isPlaying: true }));
      press('files.preview.pauseVideo');
      act(() => player.emit('playingChange', { isPlaying: false }));
      press('files.preview.fullscreenVideo');
      if (mode !== 'entry unconfirmed') act(() => h.enterFullscreen());
      if (mode !== 'still paused') {
        act(() => player.emit('playingChange', { isPlaying: true }));
      } else {
        player.playing = true;
        player.nativePausedBeforeObservation = true;
      }
      act(() => h.leaveFullscreen());
      openRates();
      chooseRate('1.5×');
      act(() => player.queued('playingChange', { isPlaying: true }));
      act(() => player.emit('timeUpdate', { currentTime: 21.5 }));
      expect(player.rateWrites).not.toHaveBeenCalled();
      act(() => { vi.advanceTimersByTime(250); player.emit('timeUpdate', { currentTime: 22 }); });
      expect(player.rateWrites).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(250);
        if (mode !== 'still paused') player.currentTime = 22.25;
        player.emit('timeUpdate', { currentTime: player.currentTime - 0.02 });
      });
      if (mode === 'native resume') {
        expect(player.rateWrites).toHaveBeenCalledExactlyOnceWith(1.5);
        expect(rateButton().textContent).toBe('1.5×');
      } else {
        expect(player.rateWrites).not.toHaveBeenCalled();
        expect(rateButton().textContent).toBe('1×');
      }
      expect(player.pause).toHaveBeenCalledOnce();
      expect(player.play).not.toHaveBeenCalled();
    },
  );

  it.each(['resume', 'hide preview', 'replace video', 'cancel preference'])(
    'only samples a hidden pending iOS rate while verification can use it (%s)',
    (outcome) => {
      const player = render({ visible: true, preview });
      const press = (label: string) => act(() => container.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click());
      const appState = (state: string) => act(() => {
        h.appState = state;
        h.lifecycle.forEach(listener => listener(state));
      });
      const tick = (at: number) => act(() => {
        vi.advanceTimersByTime(250);
        player.currentTime = at;
        player.emit('timeUpdate', { currentTime: at });
      });
      ready(player);
      openRates();
      chooseRate('1.5×');
      press('files.preview.fullscreenVideo');
      act(() => h.enterFullscreen());
      act(() => player.emit('playingChange', { isPlaying: true }));
      act(() => vi.advanceTimersByTime(3300));
      expect(rateButton()).toBeNull();
      expect(player.timeUpdateEventInterval).toBe(0);
      tick(15);
      expect(player.rateWrites).not.toHaveBeenCalled();
      act(() => h.leaveFullscreen());
      expect(rateButton()).toBeNull();
      expect.soft(player.timeUpdateEventInterval).toBe(0.25);
      appState('background');
      expect(player.timeUpdateEventInterval).toBe(0);
      tick(15.25);
      expect(player.rateWrites).not.toHaveBeenCalled();
      appState('active');
      expect.soft(player.timeUpdateEventInterval).toBe(0.25);
      tick(15.5);
      tick(15.5);
      expect(player.rateWrites).not.toHaveBeenCalled();
      if (outcome === 'resume') {
        tick(15.75);
        expect.soft(player.rateWrites).toHaveBeenCalledExactlyOnceWith(1.5);
        expect(rateButton()).toBeNull();
      } else if (outcome === 'cancel preference') {
        press('files.preview.videoControls');
        openRates();
        chooseRate('1×');
        press('files.preview.videoControls');
      } else {
        render(outcome === 'hide preview' ? { visible: false, preview } : { visible: true, preview, url: 'other.mp4' });
      }
      expect(player.timeUpdateEventInterval).toBe(0);
      tick(16);
      expect(player.rateWrites).toHaveBeenCalledTimes(outcome === 'resume' ? 1 : 0);
      expect(player.play).not.toHaveBeenCalled();
    },
  );

  it.each(['silent until buffering recovers', 'frozen until controls are shown'])(
    'expires hidden iOS verification without dropping the selected rate: %s',
    (mode) => {
      const player = render({ visible: true, preview });
      const press = (label: string) => act(() => container.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click());
      ready(player);
      player.currentTime = 12;
      openRates();
      chooseRate('1.5×');
      press('files.preview.fullscreenVideo');
      act(() => h.enterFullscreen());
      act(() => player.emit('playingChange', { isPlaying: true }));
      act(() => vi.advanceTimersByTime(3300));
      act(() => h.leaveFullscreen());
      expect(player.timeUpdateEventInterval).toBe(0.25);
      act(() => {
        for (let i = 0; i < 19; i++) {
          vi.advanceTimersByTime(250);
          if (mode.startsWith('frozen')) player.emit('timeUpdate', { currentTime: 12 });
        }
      });
      expect(player.timeUpdateEventInterval).toBe(0.25);
      act(() => vi.advanceTimersByTime(250));
      expect.soft(player.timeUpdateEventInterval).toBe(0);
      act(() => {
        vi.advanceTimersByTime(120000);
        player.emit('statusChange', { status: 'readyToPlay' });
        player.emit('playingChange', { isPlaying: true });
        player.emit('timeUpdate', { currentTime: 12 });
      });
      expect.soft(player.timeUpdateEventInterval).toBe(0);
      expect(player.rateWrites).not.toHaveBeenCalled();
      if (mode.startsWith('silent')) {
        act(() => player.emit('statusChange', { status: 'loading' }));
        expect.soft(player.timeUpdateEventInterval).toBe(0);
        act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      } else press('files.preview.videoControls');
      expect(player.timeUpdateEventInterval).toBe(0.25);
      act(() => { player.currentTime = 13; player.emit('timeUpdate', { currentTime: 13 }); });
      expect.soft(player.rateWrites).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(250);
        player.currentTime = 13.25;
        player.emit('timeUpdate', { currentTime: 13.25 });
      });
      expect(player.rateWrites).toHaveBeenCalledExactlyOnceWith(1.5);
      expect(player.timeUpdateEventInterval).toBe(mode.startsWith('silent') ? 0 : 0.25);
      expect(player.play).not.toHaveBeenCalled();
      expect(player.pause).not.toHaveBeenCalled();
    },
  );

  it('fences stale iOS playback on foregrounding until live media starts advancing', () => {
    const player = render({ visible: true, preview });
    const appState = (state: string) => act(() => {
      h.appState = state;
      h.lifecycle.forEach(listener => listener(state));
    });
    ready(player);
    player.currentTime = 22;
    openRates();
    chooseRate('1.5×');
    appState('inactive');
    act(() => player.emit('playingChange', { isPlaying: true }));
    player.nativePausedBeforeObservation = true;
    appState('active');
    act(() => player.queued('playingChange', { isPlaying: true }));
    act(() => player.emit('timeUpdate', { currentTime: 22 }));
    act(() => { vi.advanceTimersByTime(250); player.emit('timeUpdate', { currentTime: 22 }); });
    expect(player.rateWrites).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();
    act(() => {
      player.emit('playingChange', { isPlaying: true });
      vi.advanceTimersByTime(250);
      player.currentTime = 22.25;
      player.emit('timeUpdate', { currentTime: 22.23 });
    });
    expect(player.rateWrites).toHaveBeenCalledExactlyOnceWith(1.5);
    expect(rateButton().textContent).toBe('1.5×');
    expect(player.play).not.toHaveBeenCalled();
  });

  it('switches Android rate in place without playback or seek side effects and supports returning to 1×', () => {
    h.platform = 'android';
    const player = render({ visible: true, preview });
    ready(player);
    player.currentTime = 26;
    act(() => player.emit('playingChange', { isPlaying: true }));
    openRates();
    chooseRate('2×');
    expect(player.playbackRate).toBe(2);
    expect(player.preservesPitch).toBe(true);
    expect(player.currentTime).toBe(26);
    expect(player.play).not.toHaveBeenCalled();
    expect(player.pause).not.toHaveBeenCalled();
    openRates();
    chooseRate('1×');
    expect(player.playbackRate).toBe(1);
    expect(rateButton().textContent).toBe('1×');
    expect(player.rateWrites.mock.calls).toEqual([[2], [1]]);
  });

  it('cancels a paused preference by selecting the actual rate and ignores unknown values', () => {
    const player = render({ visible: true, preview });
    ready(player);
    openRates();
    chooseRate('2×');
    openRates();
    chooseRate('1×');
    act(() => h.speedAction?.('9'));
    act(() => player.emit('playingChange', { isPlaying: true }));
    act(() => player.emit('playbackRateChange', { playbackRate: Number.NaN }));
    act(() => player.emit('playbackRateChange', { playbackRate: 9 }));
    expect(rateButton().textContent).toBe('1×');
    expect(player.rateWrites).not.toHaveBeenCalled();
    expect(player.preservesPitch).toBe(false);
  });

  it('keeps the open menu past the auto-hide interval and resumes hiding when dismissed', () => {
    const onControlsVisible = vi.fn();
    const player = render({ visible: true, preview: { onControlsVisible } });
    ready(player);
    act(() => player.emit('playingChange', { isPlaying: true }));
    openRates();
    act(() => vi.advanceTimersByTime(5000));
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    expect(onControlsVisible).toHaveBeenLastCalledWith(true);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="dismiss speed menu"]')!.click());
    act(() => vi.advanceTimersByTime(3300));
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(onControlsVisible).toHaveBeenLastCalledWith(false);
  });

  it('does not apply a waiting rate in background or carry it across source changes', () => {
    const props = { visible: true, preview };
    const player = render(props);
    ready(player);
    openRates();
    chooseRate('2×');
    h.appState = 'background';
    act(() => player.emit('playingChange', { isPlaying: true }));
    expect(player.rateWrites).not.toHaveBeenCalled();
    act(() => player.emit('playingChange', { isPlaying: false }));
    const next = render({ ...props, url: 'https://fixture.invalid/another.mp4' });
    ready(next);
    h.appState = 'active';
    act(() => next.emit('playingChange', { isPlaying: true }));
    expect(next.rateWrites).not.toHaveBeenCalled();
    expect(rateButton().textContent).toBe('1×');
    render({ visible: true });
    expect(rateButton()).toBeNull();
  });

  it('reflects an actual speed change made by native system controls', () => {
    const player = render({ visible: true, preview });
    ready(player);
    act(() => player.emit('playingChange', { isPlaying: true }));
    act(() => { player.playbackRate = 0.5; });
    expect(rateButton().textContent).toBe('0.5×');
    expect(player.preservesPitch).toBe(false);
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
      act(() => vi.advanceTimersByTime(mode === 'slow' ? 2400 : 500));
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
      act(() => vi.advanceTimersByTime(mode === 'slow' ? 2400 : 500));
      reportPeerPlaybackRange(url, 100, 299, 1000, 100);
      expect(player.play).toHaveBeenCalledTimes(mode === 'waiting' ? 1 : 0);
      act(() => player.emit('statusChange', { status: 'readyToPlay' }));
      expect(player.play).toHaveBeenCalledTimes(mode === 'hidden' ? 0 : 1);
    },
  );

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
    if (mode === 'loading') expect(h.health).toHaveBeenCalledExactlyOnceWith({ code: 'MOBILE_VIDEO_START_SLOW', durationMs: 10000 });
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
    expect(h.health).toHaveBeenCalledExactlyOnceWith({ code: 'MOBILE_VIDEO_START_SLOW', durationMs: 10000 });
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
  it('shows only an accessible spinner on sustained loading without polling buffered position', () => {
    const player = render({ visible: true });
    player.duration = 100;
    const bufferedPosition = vi.fn(() => 42.7);
    Object.defineProperty(player, 'bufferedPosition', { get: bufferedPosition });
    act(() => player.emit('statusChange', { status: 'loading' }));
    act(() => vi.advanceTimersByTime(399));
    expect(hint()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(hint()?.querySelectorAll('[data-testid="spinner"]')).toHaveLength(1);
    expect(hint()?.getAttribute('role')).toBe('progressbar');
    expect(hint()?.getAttribute('aria-label')).toBe('files.preview.videoBuffering');
    expect(hint()?.textContent).toBe('');
    act(() => vi.advanceTimersByTime(3000));
    expect(bufferedPosition).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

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
    expect(hint()?.textContent).toBe('');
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
