// @vitest-environment jsdom
import { act, useEffect, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioAttachmentPlayer } from '@/session/AudioAttachmentPlayer';
import type { AudioPlayerScrubberProps } from '@/session/AudioPlayerScrubber';
import { RemoteAttachmentPreview } from '@/session/RemoteAttachmentPreview';
import { hasActiveNativeModal } from '@/session/nativeModalPresentation';
import type { AudioPlaybackControls } from '@/session/mediaPlayerWebView';
import type { MobileMediaPlayerStatus } from '@/session/mediaPlayerWebViewHtml';

const runtime = vi.hoisted(() => ({
  mode: 'light' as 'light' | 'dark',
  os: 'ios',
  nodes: new Map<string, Record<string, any>>(),
  player: { play: vi.fn(), pause: vi.fn(), seek: vi.fn(), skip: vi.fn(), rate: vi.fn(), mute: vi.fn() },
  status: undefined as ((event: MobileMediaPlayerStatus) => void) | undefined,
  statusBar: vi.fn(),
  share: vi.fn(),
  shareCopy: vi.fn(),
  nativeTimeline: false,
  screenReader: false,
  slider: null as null | {
    enabled?: boolean;
    onEditingChanged?(active: boolean): void;
    onValueChange(value: number): void;
    onValueChangeFinished?(): void;
  },
  sliderMounted: vi.fn(),
}));

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const colors = () => runtime.mode === 'light' ? tokens.lightColors : tokens.darkColors;
  return {
    ...tokens,
    useTheme: () => ({ colors: colors(), mode: runtime.mode }),
    useThemedStyles: (makeStyles: (theme: ReturnType<typeof colors>) => unknown) => makeStyles(colors()),
  };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('lucide-react-native', () => ({
  Airplay: () => null, AudioLines: () => null, Pause: () => null, Play: () => null,
  RotateCcw: () => null, RotateCw: () => null, Volume2: () => null, VolumeX: () => null,
}));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ children, ...props }: { children: ReactNode; testID: string }) => {
    runtime.nodes.set(props.testID, props);
    return children;
  },
  usesNativePullDownMenu: () => false,
}));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', async () => ({
  AnchoredPullDownMenu: (await import('@/platform/chrome')).NativePullDownMenu,
}));
vi.mock('react-native', () => {
  const view = (props: Record<string, any>) => {
    if (props.testID) runtime.nodes.set(props.testID, props);
    return <div>{props.children as ReactNode}</div>;
  };
  return { ActivityIndicator: () => null, Pressable: view, ScrollView: view, View: view, Modal: view,
    StatusBar: (props: unknown) => { runtime.statusBar(props); return null; },
    Platform: { get OS() { return runtime.os; } },
    Alert: { alert: vi.fn() },
    StyleSheet: { create: (styles: unknown) => styles } };
});
vi.mock('@/components/AppText', () => ({
  Text: (props: Record<string, any>) => {
    if (props.testID) runtime.nodes.set(props.testID, props);
    return <span>{props.children as ReactNode}</span>;
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }),
}));
vi.mock('expo-file-system', () => ({ File: class { exists = false; } }));
vi.mock('expo-sharing', () => ({ shareAsync: runtime.share }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: runtime.shareCopy }));
vi.mock('@/session/usePreviewChromeFrame', () => ({ usePreviewChromeFrame: () => ({ documentContentTop: 0 }) }));
vi.mock('@/session/PreviewChrome', () => ({
  PreviewFooter: () => null,
  PreviewHeader: (props: Record<string, unknown>) => { runtime.nodes.set('preview.header', props); return null; },
}));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/BotGroupTextAttachmentPreview', () => ({
  BotGroupTextAttachmentPreview: () => null, botGroupTextAttachmentPreviewKind: () => null,
}));
vi.mock('@/session/PdfDocumentPreview', () => ({ PdfDocumentPreview: () => null }));
vi.mock('@/session/ModelDocumentPreview', () => ({ ModelDocumentPreview: () => null }));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: () => null }));
vi.mock('@/session/mediaPlayerWebView', () => ({
  RemoteMediaPlayerWebView: ({ audioControlsRef, onStatusChange }: {
    audioControlsRef: Ref<AudioPlaybackControls>;
    onStatusChange(event: MobileMediaPlayerStatus): void;
  }) => {
    useImperativeHandle(audioControlsRef, () => runtime.player);
    runtime.status = onStatusChange;
    return null;
  },
}));

vi.mock('@/hooks/useScreenReaderEnabled', () => ({ useScreenReaderEnabled: () => runtime.screenReader }));
vi.mock('@/session/AudioPlayerScrubber', async (importOriginal) => {
  const fallback = (await importOriginal<typeof import('@/session/AudioPlayerScrubber')>()).AudioPlayerScrubber;
  const { AudioPlayerScrubber: android } = await import('@/session/AudioPlayerScrubber.android');
  const { AudioPlayerScrubber: ios } = await import('@/session/AudioPlayerScrubber.ios');
  return {
    AudioPlayerScrubber: (props: AudioPlayerScrubberProps) => {
      const Scrubber = runtime.nativeTimeline ? (runtime.os === 'android' ? android : ios) : fallback;
      return <Scrubber {...props} />;
    },
  };
});
vi.mock('@expo/ui/jetpack-compose', () => ({
  Host: ({ children }: { children: ReactNode }) => children,
  Slider: (props: NonNullable<typeof runtime.slider>) => {
    useEffect(() => { runtime.sliderMounted(); }, []);
    runtime.slider = props;
    return null;
  },
}));
vi.mock('@expo/ui/swift-ui', async () => await import('@expo/ui/jetpack-compose'));
vi.mock('@expo/ui/jetpack-compose/modifiers', () => ({ fillMaxWidth: vi.fn(), semantics: vi.fn(), testID: vi.fn() }));
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  accessibilityLabel: vi.fn(), accessibilityValue: vi.fn(), disabled: vi.fn(), frame: vi.fn(), tint: vi.fn(),
}));

const tone = { url: 'data:audio/wav;base64,AA==', mimeType: 'audio/wav' };
const touch = (locationX: number) => ({ nativeEvent: { locationX } });
const node = (name: string) => runtime.nodes.get(`message.${name}`)!;

describe('full-screen audio attachment controls', () => {
  let root: Root;
  let container: HTMLDivElement;
  const onStatusChange = vi.fn();
  const onRetry = vi.fn();
  const render = (options?: Partial<Parameters<typeof AudioAttachmentPlayer>[0]>, key = 0) => {
    act(() => root.render(<AudioAttachmentPlayer key={key} name="Short.wav" source={tone} readFailed={false}
      onStatusChange={onStatusChange} onRetry={onRetry} {...options} />));
  };
  const emit = (state: MobileMediaPlayerStatus['state'], detail?: Partial<MobileMediaPlayerStatus>) => {
    act(() => runtime.status?.({ type: 'xdt-media-player/status', state, ...detail }));
  };
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.clearAllMocks();
    runtime.mode = 'light';
    runtime.os = 'ios';
    runtime.nativeTimeline = false;
    runtime.screenReader = false;
    runtime.slider = null;
    runtime.nodes.clear();
    container = document.createElement('div');
    root = createRoot(container);
  });
  afterEach(() => act(() => root.unmount()));

  it('waits for real readiness and follows play, buffering, pause and end events', () => {
    render({ source: null });
    expect(node('audioToggle').disabled).toBe(true);
    expect(node('audioDuration').children).toBe('––:––');
    render();
    expect(node('audioToggle').disabled).toBe(true);
    emit('ready', { currentTime: 0, duration: 62 });
    expect(node('audioDuration').children).toBe('01:02');
    node('audioToggle').onPress();
    expect(runtime.player.play).toHaveBeenCalledOnce();
    expect(node('audioToggle').accessibilityLabel).toBe('message.renderer.playAudio');
    emit('playing', { currentTime: 5, duration: 62 });
    expect(node('audioElapsed').children).toBe('00:05');
    emit('waiting', { paused: false, currentTime: 5, duration: 62 });
    expect(node('audioToggle').accessibilityLabel).toBe('message.attachmentPreview.pauseAudio');
    node('audioToggle').onPress();
    expect(runtime.player.pause).toHaveBeenCalledOnce();
    emit('paused', { currentTime: 5, duration: 62 });
    expect(node('audioToggle').accessibilityLabel).toBe('message.renderer.playAudio');
    emit('ended', { currentTime: 62, duration: 62 });
    expect(node('audioElapsed').children).toBe('01:02');
    node('audioToggle').onPress();
    expect(runtime.player.play).toHaveBeenCalledTimes(2);
  });

  it('can start playback when iOS has loaded metadata and is waiting for play', () => {
    render();
    emit('waiting', { paused: true, duration: 3.75, canSeek: true, canStart: true });
    expect(node('audioToggle').disabled).toBe(false);
    expect(node('audioToggle').accessibilityLabel).toBe('message.renderer.playAudio');
    node('audioToggle').onPress();
    expect(runtime.player.play).toHaveBeenCalledOnce();
    expect(node('audioToggle').accessibilityLabel).toBe('message.renderer.playAudio');
    emit('playing', { paused: false, currentTime: 1, duration: 3.75 });
    expect(node('audioElapsed').children).toBe('00:01');
  });

  it('previews a forward and backward drag and sends a single seek when released', () => {
    render();
    act(() => node('audioProgress').onLayout({ nativeEvent: { layout: { width: 212 } } }));
    emit('paused', { currentTime: 22, duration: 100, canSeek: false });
    expect(node('audioProgress').onStartShouldSetResponder()).toBe(false);
    emit('paused', { currentTime: 22, duration: 100, canSeek: true });
    expect(node('audioProgress').onStartShouldSetResponder()).toBe(true);
    act(() => node('audioProgress').onResponderGrant(touch(94)));
    act(() => node('audioProgress').onResponderMove(touch(156)));
    expect(node('audioElapsed').children).toBe('01:15');
    expect(runtime.player.seek).not.toHaveBeenCalled();
    act(() => node('audioProgress').onResponderRelease(touch(156)));
    expect(runtime.player.seek).toHaveBeenNthCalledWith(1, 75);
    expect(node('audioElapsed').children).toBe('01:15');
    emit('paused', { currentTime: 22, duration: 100, canSeek: true });
    expect(node('audioElapsed').children).toBe('01:15');
    emit('paused', { currentTime: 75, duration: 100, canSeek: true });
    expect(node('audioElapsed').children).toBe('01:15');
    emit('playing', { currentTime: 76, duration: 100, canSeek: true });
    expect(node('audioElapsed').children).toBe('01:16');
    act(() => node('audioProgress').onResponderGrant(touch(25)));
    act(() => node('audioProgress').onResponderRelease(touch(-10)));
    expect(runtime.player.seek).toHaveBeenNthCalledWith(2, 0);
    act(() => node('audioProgress').onResponderGrant(touch(25)));
    act(() => node('audioProgress').onResponderTerminate());
    expect(runtime.player.seek).toHaveBeenCalledTimes(2);
    act(() => node('audioProgress').onAccessibilityAction({ nativeEvent: { actionName: 'increment' } }));
    expect(runtime.player.seek).toHaveBeenNthCalledWith(3, 10);
  });

  it.each([
    { os: 'android', lateValue: false }, { os: 'android', lateValue: true },
    { os: 'ios', lateValue: false }, { os: 'ios', lateValue: true },
  ])('cancels a $os native drag in one loss and recovery batch (extra value: $lateValue)', async ({ os, lateValue }) => {
    runtime.nativeTimeline = true;
    runtime.os = os;
    await act(async () => root.render(<RemoteAttachmentPreview name="Short.wav" mediaKind="audio"
      resolve={async () => tone} onClose={vi.fn()} />));
    const report = (canSeek: boolean) => runtime.status?.({
      type: 'xdt-media-player/status', state: 'paused', canSeek, currentTime: 20, duration: 100,
    });
    const start = () => runtime.slider!.onEditingChanged?.(true);
    const finish = () => os === 'android'
      ? runtime.slider!.onValueChangeFinished?.() : runtime.slider!.onEditingChanged?.(false);
    act(() => report(true));
    act(() => { start(); runtime.slider!.onValueChange(80); });
    expect(node('audioElapsed').children).toBe('01:20');
    act(() => {
      report(false);
      if (lateValue) runtime.slider!.onValueChange(85);
      report(true);
    });
    expect(runtime.sliderMounted).toHaveBeenCalledTimes(1);
    act(finish);
    expect(runtime.player.seek).not.toHaveBeenCalled();
    expect(node('audioElapsed').children).toBe('00:20');
    act(() => { start(); runtime.slider!.onValueChange(45); finish(); });
    expect(runtime.player.seek).toHaveBeenCalledExactlyOnceWith(45);
    expect(node('audioElapsed').children).toBe('00:45');
    act(() => node('audioBackTen').onPress());
    act(() => node('audioForwardTen').onPress());
    expect(runtime.player.skip.mock.calls).toEqual([[-10], [10]]);
    expect(runtime.player.seek).toHaveBeenCalledExactlyOnceWith(45);
  });

  it('accepts an iOS accessibility adjustment immediately after a batched drag interruption', () => {
    runtime.nativeTimeline = true;
    runtime.screenReader = true;
    render();
    const status = { type: 'xdt-media-player/status', state: 'paused', currentTime: 20, duration: 100 } as const;
    emit('paused', { ...status, canSeek: true });
    act(() => { runtime.slider!.onEditingChanged?.(true); runtime.slider!.onValueChange(80); });
    act(() => {
      runtime.status?.({ ...status, canSeek: false });
      runtime.status?.({ ...status, canSeek: true });
    });
    act(() => { runtime.slider!.onValueChange(20); runtime.slider!.onValueChange(22); });
    expect(runtime.player.seek).toHaveBeenCalledExactlyOnceWith(22);
    act(() => runtime.slider!.onEditingChanged?.(false));
    expect(runtime.player.seek).toHaveBeenCalledExactlyOnceWith(22);
    expect(runtime.sliderMounted).toHaveBeenCalledTimes(1);
  });

  it('drops optimistic time if seekability vanishes in the same batch as a valid release', () => {
    runtime.nativeTimeline = true;
    runtime.os = 'android';
    render();
    const status = { type: 'xdt-media-player/status', state: 'paused', currentTime: 20, duration: 100 } as const;
    emit('paused', { ...status, canSeek: true });
    act(() => {
      runtime.slider!.onValueChange(45);
      runtime.slider!.onValueChangeFinished?.();
      runtime.status?.({ ...status, canSeek: false });
      runtime.status?.({ ...status, canSeek: true });
    });
    expect(runtime.player.seek).toHaveBeenCalledExactlyOnceWith(45);
    expect(node('audioElapsed').children).toBe('00:20');
  });

  it('drops an interrupted responder release and still accepts a fresh responder gesture', () => {
    render();
    act(() => node('audioProgress').onLayout({ nativeEvent: { layout: { width: 212 } } }));
    const status = { type: 'xdt-media-player/status', state: 'paused', currentTime: 20, duration: 100 } as const;
    emit('paused', { ...status, canSeek: true });
    act(() => node('audioProgress').onResponderGrant(touch(156)));
    act(() => {
      runtime.status?.({ ...status, canSeek: false });
      runtime.status?.({ ...status, canSeek: true });
    });
    act(() => node('audioProgress').onResponderRelease(touch(156)));
    expect(runtime.player.seek).not.toHaveBeenCalled();
    act(() => {
      node('audioProgress').onResponderGrant(touch(96));
      node('audioProgress').onResponderRelease(touch(96));
    });
    expect(runtime.player.seek).toHaveBeenCalledExactlyOnceWith(45);
  });

  it('drops the requested position when a skip button is pressed before the transport reports it', () => {
    render();
    act(() => node('audioProgress').onLayout({ nativeEvent: { layout: { width: 212 } } }));
    emit('paused', { currentTime: 22, duration: 100, canSeek: true });
    act(() => node('audioProgress').onResponderGrant(touch(156)));
    act(() => node('audioProgress').onResponderRelease(touch(156)));
    expect(node('audioElapsed').children).toBe('01:15');
    act(() => node('audioForwardTen').onPress());
    expect(runtime.player.skip.mock.calls).toEqual([[10]]);
    expect(node('audioElapsed').children).toBe('00:22');
    act(() => node('audioProgress').onResponderGrant(touch(156)));
    act(() => node('audioProgress').onResponderRelease(touch(156)));
    expect(node('audioElapsed').children).toBe('01:15');
    act(() => node('audioBackTen').onPress());
    expect(runtime.player.skip.mock.calls).toEqual([[10], [-10]]);
    expect(node('audioElapsed').children).toBe('00:22');
  });

  it('drops the requested position when the transport never reports it', () => {
    vi.useFakeTimers();
    try {
      render();
      act(() => node('audioProgress').onLayout({ nativeEvent: { layout: { width: 212 } } }));
      emit('paused', { currentTime: 22, duration: 100, canSeek: true });
      act(() => node('audioProgress').onResponderGrant(touch(156)));
      act(() => node('audioProgress').onResponderRelease(touch(156)));
      expect(runtime.player.seek).toHaveBeenLastCalledWith(75);
      expect(node('audioElapsed').children).toBe('01:15');
      act(() => vi.advanceTimersByTime(1499));
      expect(node('audioElapsed').children).toBe('01:15');
      act(() => vi.advanceTimersByTime(1));
      expect(node('audioElapsed').children).toBe('00:22');
    } finally {
      vi.useRealTimers();
    }
  });

  it('distinguishes file-read and playback failures, then returns to real readiness on retry', () => {
    render({ source: null, readFailed: true });
    expect(container.textContent).toContain('files.preview.readFailed');
    node('attachmentPreviewRetry').onPress();
    expect(onRetry).toHaveBeenCalledOnce();
    render({}, 1);
    emit('error');
    emit('waiting', { paused: true });
    expect(container.textContent).toContain('message.renderer.mediaError');
    expect(onStatusChange).toHaveBeenCalledWith(expect.objectContaining({ state: 'error' }));
    node('attachmentPreviewRetry').onPress();
    expect(onRetry).toHaveBeenCalledTimes(2);
    render({}, 2);
    expect(node('audioToggle').disabled).toBe(true);
    emit('ready', { duration: 5, canSeek: true });
    expect(node('audioToggle').disabled).toBe(false);
  });

  it('keeps ±10, mute and rate tied to the same transport, and exposes the iOS route only when available', () => {
    render();
    expect(node('audioBackTen').disabled).toBe(true);
    expect(node('audioRoute').pointerEvents).toBe('none');
    emit('ready', { canSeek: true, duration: 60, muted: false, rate: 1, canRoute: true });
    expect(node('audioBackTen').disabled).toBe(false);
    node('audioBackTen').onPress();
    node('audioForwardTen').onPress();
    expect(runtime.player.skip.mock.calls).toEqual([[-10], [10]]);
    expect(node('audioRoute').pointerEvents).toBe('auto');
    node('audioMute').onPress();
    expect(runtime.player.mute).toHaveBeenCalledWith(true);
    node('audioSpeedMenu').onAction('1.5');
    expect(runtime.player.rate).toHaveBeenCalledWith(1.5);
    emit('ready', { canSeek: true, duration: 60, muted: true, rate: 1.5, canRoute: true });
    expect(node('audioSpeed').accessibilityValue.text).toBe('1.5×');
    expect(node('audioMute').accessibilityLabel).toBe('message.attachmentPreview.audioUnmute');
    node('audioMute').onPress();
    expect(runtime.player.mute).toHaveBeenLastCalledWith(false);
    runtime.os = 'android';
    render();
    expect(node('audioRoute').pointerEvents).toBe('none');
    expect(node('audioToggle').android_ripple).toMatchObject({ foreground: true });
  });

  it('keeps a single bounded title with its full accessibility label in either theme', () => {
    render();
    const light = node('audioTitle').style.color;
    expect(container.textContent?.match(/Short\.wav/g)).toHaveLength(1);
    runtime.mode = 'dark';
    const name = '很长的音频附件标题 · 这一行可以自动换行 · 完整文件名仍然保留.wav';
    render({ name });
    expect(node('audioTitle')).toMatchObject({ numberOfLines: 3, accessibilityLabel: name });
    expect(node('audioTitle').style.color).not.toBe(light);
    expect(container.textContent).toContain(name);
  });

  it('uses the attachment resolver again on playback retry and preserves file export', async () => {
    const onClose = vi.fn();
    const resolve = vi.fn(async (_signal: AbortSignal, force?: boolean) => force ? tone : { ...tone, url: 'data:audio/wav;base64,YmFk' });
    const name = 'Remote.wav';
    runtime.shareCopy.mockResolvedValue('file:///fixture/Remote.wav');
    await act(async () => root.render(<RemoteAttachmentPreview name={name} resolve={resolve} onClose={onClose} />));
    expect(resolve).toHaveBeenNthCalledWith(1, expect.any(AbortSignal), false);
    const header = runtime.nodes.get('preview.header')!;
    expect(header).toMatchObject({ name, showTitle: false, onClose });
    expect(header.actions[0]).toMatchObject({ key: 'share', disabled: false });

    emit('error');
    expect(container.textContent).toContain('message.renderer.mediaError');
    await act(async () => node('attachmentPreviewRetry').onPress());
    expect(resolve).toHaveBeenNthCalledWith(2, expect.any(AbortSignal), true);
    emit('ready', { duration: 5, canSeek: true });
    expect(node('audioToggle').disabled).toBe(false);
    await act(async () => runtime.nodes.get('preview.header')!.actions[0].onPress());
    expect(runtime.shareCopy).toHaveBeenCalledWith(tone.url, tone.mimeType, name, expect.any(AbortSignal));
    expect(runtime.share).toHaveBeenCalledWith('file:///fixture/Remote.wav', { mimeType: tone.mimeType });
  });

  it('keeps status bar text legible in both Android audio preview themes', async () => {
    runtime.os = 'android';
    const props = { name: 'Remote.wav', mediaKind: 'audio' as const, resolve: async () => tone, onClose: vi.fn() };
    const renderPreview = () => act(async () => root.render(<RemoteAttachmentPreview {...props} />));
    await renderPreview();
    expect(runtime.statusBar).toHaveBeenLastCalledWith({ barStyle: 'dark-content' });
    runtime.mode = 'dark';
    await renderPreview();
    expect(runtime.statusBar).toHaveBeenLastCalledWith({ barStyle: 'light-content' });
  });

  it.each([
    { os: 'ios', name: 'Remote.pdf', mimeType: 'application/pdf' },
    { os: 'android', name: 'Remote.mp4', mimeType: 'video/mp4' },
  ])('keeps the timeline covered while $name is mounted on $os', async ({ os, name, mimeType }) => {
    runtime.os = os;
    const resolve = vi.fn(async () => ({ url: 'file:///fixture/' + name, mimeType }));
    expect(hasActiveNativeModal()).toBe(false);
    act(() => root.render(<RemoteAttachmentPreview name={name} resolve={resolve} onClose={vi.fn()} />));
    expect(resolve).toHaveBeenCalledOnce();
    expect(hasActiveNativeModal()).toBe(true);
    await act(async () => {});
    expect(hasActiveNativeModal()).toBe(true);
    act(() => root.render(null));
    expect(hasActiveNativeModal()).toBe(false);
  });

  it('uses resolveForShare to export original .webm bytes instead of transcoded MP4 playback bytes', async () => {
    runtime.os = 'ios';
    const releaseOriginal = vi.fn();
    const resolve = vi.fn(async () => ({
      url: 'https://cdn.example/compat.mp4',
      mimeType: 'video/mp4',
      size: 50_000,
    }));
    const resolveForShare = vi.fn(async () => ({
      url: 'https://cdn.example/original.webm',
      mimeType: 'video/webm',
      size: 40_000,
      protectLocalFile: () => releaseOriginal,
    }));
    runtime.shareCopy.mockResolvedValue('file:///tmp/clip.webm');

    await act(async () =>
      root.render(
        <RemoteAttachmentPreview
          name="clip.webm"
          resolve={resolve}
          resolveForShare={resolveForShare}
          onClose={vi.fn()}
        />,
      ),
    );
    await act(async () => runtime.nodes.get('preview.header')!.actions[0].onPress());

    expect(resolveForShare).toHaveBeenCalledTimes(1);
    expect(runtime.shareCopy).toHaveBeenCalledWith(
      'https://cdn.example/original.webm',
      'video/webm',
      'clip.webm',
      expect.any(AbortSignal),
    );
    expect(runtime.share).toHaveBeenCalledWith('file:///tmp/clip.webm', { mimeType: 'video/webm' });
    expect(releaseOriginal).toHaveBeenCalledTimes(1);
  });

  it('closes an unused audio stream when unmounted before resolution settles and releases on retry and close', async () => {
    runtime.os = 'android';
    const closeUnused = vi.fn();
    let resolvePending!: (value: { url: string; mimeType: string; closeUnusedStream: () => void }) => void;
    const pendingResolve = vi.fn(() => new Promise<{ url: string; mimeType: string; closeUnusedStream: () => void }>((res) => {
      resolvePending = res;
    }));
    act(() => root.render(<RemoteAttachmentPreview name="Pending.mp3" mediaKind="audio" resolve={pendingResolve} onClose={vi.fn()} />));
    act(() => root.render(null));
    await act(async () => {
      resolvePending({ url: `http://127.0.0.1:41238/${'e'.repeat(43)}`, mimeType: 'audio/mpeg', closeUnusedStream: closeUnused });
    });
    expect(closeUnused).toHaveBeenCalledOnce();

    const releaseFirst = vi.fn();
    const releaseSecond = vi.fn();
    const resolveLoopback = vi.fn(async (_signal: AbortSignal, force?: boolean) => force
      ? { url: `http://127.0.0.1:41239/${'f'.repeat(43)}`, mimeType: 'audio/mpeg', protectLocalFile: () => releaseSecond }
      : { url: `http://127.0.0.1:41238/${'e'.repeat(43)}`, mimeType: 'audio/mpeg', protectLocalFile: () => releaseFirst });
    await act(async () => root.render(<RemoteAttachmentPreview name="Desktop.mp3" mediaKind="audio" resolve={resolveLoopback} onClose={vi.fn()} />));
    emit('error');
    await act(async () => node('attachmentPreviewRetry').onPress());
    expect(releaseFirst).toHaveBeenCalledOnce();
    expect(releaseSecond).not.toHaveBeenCalled();
    emit('ready', { duration: 12, canSeek: true });
    expect(node('audioToggle').disabled).toBe(false);
    await act(async () => root.render(null));
    expect(releaseSecond).toHaveBeenCalledOnce();
  });
});
