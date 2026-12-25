// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioAttachmentPlayer } from '@/session/AudioAttachmentPlayer';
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
  alert: vi.fn(),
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
    if (props.onLayout) runtime.nodes.set('fixture.layout', props);
    return <div data-testid={props.testID} aria-label={props.accessibilityLabel}>{props.children as ReactNode}</div>;
  };
  return { ActivityIndicator: () => <span data-fixture-spinner />, Pressable: view, ScrollView: view, View: view, Modal: view,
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
vi.mock('@/session/PreviewNativeChrome', () => ({
  get NATIVE_PREVIEW_CHROME() { return runtime.os === 'ios'; },
  NativePreviewButton: () => null, NativePreviewGroup: () => null, NativePreviewHeader: () => null,
  NativePreviewLabel: () => null,
  NativePreviewLoadingPill: ({ label, testID }: { label: string; testID?: string }) => <span data-testid={testID}>{label}</span>,
}));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/PreviewChrome', async (load) => ({
  ...await load<typeof import('@/session/PreviewChrome')>(),
  PreviewHeader: (props: Record<string, unknown>) => {
    runtime.nodes.set('preview.header', props);
    return <div data-testid="fixture.header">{props.accessory as ReactNode}</div>;
  },
}));
vi.mock('@/session/nativeInformationalAlert', () => ({ presentNativeInformationalAlert: runtime.alert }));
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
    runtime.nodes.clear();
    container = document.createElement('div');
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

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
    expect(runtime.shareCopy.mock.calls[0]?.slice(0, 4)).toEqual([tone.url, tone.mimeType, name, expect.any(AbortSignal)]);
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
    expect(runtime.shareCopy.mock.calls[0]?.slice(0, 4)).toEqual([
      'https://cdn.example/original.webm',
      'video/webm',
      'clip.webm',
      expect.any(AbortSignal),
    ]);
    expect(runtime.share).toHaveBeenCalledWith('file:///tmp/clip.webm', { mimeType: 'video/webm' });
    expect(releaseOriginal).toHaveBeenCalledTimes(1);
  });

  it.each(['android', 'ios'])('reports the bytes copied for a generated document on %s without a second export', async os => {
    vi.useFakeTimers();
    runtime.os = os;
    const preview = { url: 'https://fixture.invalid/preview.pdf', mimeType: 'application/pdf' };
    const original = { url: 'https://fixture.invalid/original.pdf', mimeType: 'application/pdf' };
    let resolvedOriginal!: (value: typeof original) => void;
    const resolveForShare = vi.fn(() => new Promise<typeof original>(resolve => { resolvedOriginal = resolve; }));
    let copied!: (value: string) => void;
    runtime.shareCopy.mockImplementationOnce(() => new Promise<string>(resolve => { copied = resolve; }));
    let leftShareSheet!: () => void;
    runtime.share.mockImplementationOnce(() => new Promise<void>(resolve => { leftShareSheet = resolve; }));
    await act(async () => root.render(<RemoteAttachmentPreview name="Generated.pdf"
      resolve={async () => preview} resolveForShare={resolveForShare} onClose={vi.fn()} />));
    const resize = (width: number) => act(() => runtime.nodes.get('fixture.layout')?.onLayout({ nativeEvent: { layout: { width } } }));
    const headerStatus = () => container.querySelector('[data-testid="fixture.header"] [data-testid="message.attachmentPreviewShareProgress"]');
    resize(768);
    const share = runtime.nodes.get('preview.header')!.actions[0].onPress;
    await act(async () => { share(); share(); });
    expect(resolveForShare).toHaveBeenCalledOnce();
    expect(runtime.shareCopy).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(179));
    expect(container.textContent).not.toContain('message.renderer.loading');
    act(() => vi.advanceTimersByTime(1));
    expect(container.textContent).toContain('message.renderer.loading');
    expect(container.textContent).not.toContain('%');
    expect(runtime.nodes.get('preview.header')!.actions[0].disabled).toBe(true);

    await act(async () => resolvedOriginal(original));
    const download = runtime.shareCopy.mock.calls[0]!;
    expect(download.slice(0, 4)).toEqual([original.url, original.mimeType, 'Generated.pdf', expect.any(AbortSignal)]);
    const progress = download[4] as (loaded: number, total: number) => void;
    expect(progress).toBeTypeOf('function');
    act(() => progress(10, 0));
    expect(container.textContent).not.toContain('%');
    act(() => progress(0, 100));
    expect(container.textContent).toContain('0%');
    act(() => progress(25, 100));
    expect(container.textContent).toContain('25%');
    const wideStatus = headerStatus()?.textContent;
    resize(320);
    const narrowStatus = headerStatus()?.textContent;
    const narrowLabel = headerStatus()?.getAttribute('aria-label');
    act(() => progress(31, -1));
    const compactSpinner = !!headerStatus()?.querySelector('[data-fixture-spinner]');
    resize(768);
    expect(container.textContent).toContain('message.renderer.loading');
    expect(container.textContent).not.toContain('25%');
    act(() => progress(100, 100));
    expect(container.textContent).toContain('100%');
    expect(runtime.shareCopy).toHaveBeenCalledOnce();
    expect(runtime.share).not.toHaveBeenCalled();

    await act(async () => copied('file:///fixture/generated-share.pdf'));
    expect(container.textContent).not.toContain('100%');
    expect(container.textContent).not.toContain('message.renderer.loading');
    expect(runtime.share).toHaveBeenCalledExactlyOnceWith('file:///fixture/generated-share.pdf', { mimeType: original.mimeType });
    expect(runtime.nodes.get('preview.header')!.actions[0].disabled).toBe(true);
    await act(async () => leftShareSheet());
    expect(runtime.nodes.get('preview.header')!.actions[0].disabled).toBe(false);
    expect(wideStatus).toContain('25%');
    expect(narrowStatus).toBe('25%');
    expect(narrowLabel).toContain('25%');
    expect(compactSpinner).toBe(true);
    expect(headerStatus()).toBeNull();
  });

  it('closes an active share and ignores its late progress when another document is reopened', async () => {
    vi.useFakeTimers();
    runtime.os = 'android';
    const fixture = (name: string) => ({ url: `https://fixture.invalid/${name}.pdf`, mimeType: 'application/pdf' });
    let copiedFirst!: (value: string) => void;
    let copiedSecond!: (value: string) => void;
    runtime.shareCopy
      .mockImplementationOnce(() => new Promise<string>(resolve => { copiedFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<string>(resolve => { copiedSecond = resolve; }));
    const open = async (file: string) => act(async () => root.render(<RemoteAttachmentPreview name={file + '.pdf'}
      resolve={async () => fixture(file)} onClose={() => root.render(null)} />));
    await open('first');
    await act(async () => runtime.nodes.get('preview.header')!.actions[0].onPress());
    const [, , , firstSignal, firstProgress] = runtime.shareCopy.mock.calls[0]!;
    expect(firstProgress).toBeTypeOf('function');
    act(() => { firstProgress(43, 100); vi.advanceTimersByTime(180); });
    expect(container.textContent).toContain('43%');
    await act(async () => runtime.nodes.get('preview.header')!.onClose());
    expect(firstSignal.aborted).toBe(true);
    expect(container.textContent).toBe('');

    await open('second');
    await act(async () => runtime.nodes.get('preview.header')!.actions[0].onPress());
    const [, , , secondSignal, secondProgress] = runtime.shareCopy.mock.calls[1]!;
    act(() => { secondProgress(12, 100); vi.advanceTimersByTime(180); });
    act(() => firstProgress(91, 100));
    await act(async () => copiedFirst('file:///fixture/no-share.pdf'));
    expect(secondSignal.aborted).toBe(false);
    expect(container.textContent).toContain('12%');
    expect(container.textContent).not.toContain('91%');
    expect(runtime.share).not.toHaveBeenCalled();
    expect(runtime.alert).not.toHaveBeenCalled();

    await act(async () => copiedSecond('file:///fixture/second-share.pdf'));
    expect(runtime.share).toHaveBeenCalledExactlyOnceWith('file:///fixture/second-share.pdf', { mimeType: 'application/pdf' });
    expect(container.textContent).not.toContain('12%');
  });

  it('clears a failed progress sample and retries an unsupported document without inventing percentages', async () => {
    vi.useFakeTimers();
    runtime.os = 'android';
    const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    let failed!: (value: null) => void;
    let copiedSmall!: (value: string) => void;
    runtime.shareCopy
      .mockImplementationOnce(() => new Promise<null>(resolve => { failed = resolve; }))
      .mockImplementationOnce(() => new Promise<string>(resolve => { copiedSmall = resolve; }));
    await act(async () => root.render(<RemoteAttachmentPreview name="Generated.xlsx"
      resolve={async () => ({ url: 'file:///fixture/Generated.xlsx', mimeType })} onClose={vi.fn()} />));
    await act(async () => node('attachmentPreviewShare').onPress());
    const onProgress = runtime.shareCopy.mock.calls[0]?.[4] as (loaded: number, total: number) => void;
    expect(onProgress).toBeTypeOf('function');
    act(() => { onProgress(55, 100); vi.advanceTimersByTime(180); });
    expect(container.textContent).toContain('55%');
    expect(container.querySelectorAll('[data-fixture-spinner]')).toHaveLength(1);
    await act(async () => failed(null));
    expect(runtime.alert).toHaveBeenCalledExactlyOnceWith('files.preview.downloadFailed');
    expect(container.textContent).not.toContain('55%');
    expect(runtime.share).not.toHaveBeenCalled();
    expect(node('attachmentPreviewShare').disabled).toBe(false);
    await act(async () => node('attachmentPreviewShare').onPress());
    expect(runtime.shareCopy).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('message.renderer.loading');
    expect(container.textContent).not.toContain('%');
    act(() => onProgress(80, 100));
    expect(container.textContent).not.toContain('80%');
    await act(async () => copiedSmall('file:///fixture/small-share.xlsx'));
    expect(runtime.share).toHaveBeenCalledExactlyOnceWith('file:///fixture/small-share.xlsx', { mimeType });
    act(() => vi.advanceTimersByTime(180));
    expect(container.textContent).not.toContain('message.renderer.loading');
  });

  it('removes download status before the system sheet rejects sharing', async () => {
    vi.useFakeTimers();
    runtime.os = 'ios';
    let copied!: (value: string) => void;
    let rejectShare!: (reason: Error) => void;
    runtime.shareCopy.mockImplementationOnce(() => new Promise<string>(resolve => { copied = resolve; }));
    runtime.share.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectShare = reject; }));
    const resolve = async () => ({ url: 'https://fixture.invalid/preview.pdf', mimeType: 'application/pdf' });
    await act(async () => root.render(<RemoteAttachmentPreview name="Generated.pdf" resolve={resolve} onClose={vi.fn()} />));
    await act(async () => runtime.nodes.get('preview.header')!.actions[0].onPress());
    const progress = runtime.shareCopy.mock.calls[0]?.[4] as (loaded: number, total: number) => void;
    expect(progress).toBeTypeOf('function');
    act(() => { progress(15, 100); vi.advanceTimersByTime(180); });
    expect(container.textContent).toContain('15%');
    await act(async () => copied('file:///fixture/share.pdf'));
    act(() => progress(100, 100));
    expect(container.textContent).not.toContain('%');
    await act(async () => rejectShare(new Error('synthetic platform share failure')));
    expect(runtime.alert).toHaveBeenCalledExactlyOnceWith('files.browser.shareFailed');
    expect(runtime.nodes.get('preview.header')!.actions[0].disabled).toBe(false);
    expect(container.textContent).not.toContain('message.renderer.loading');
  });
});
