// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InlinePreviewCovered } from '@/session/messageHistoryActivity';
import { VideoPrefetchDeferred } from '@/session/videoPrefetch';
import { InlineVideoPlayer } from '@/session/InlineVideoPlayer';
const h = vi.hoisted(() => ({ platform: '', focused: true, state: null as null | ((value: string) => void), player: null as any, download: null as any }));
vi.mock('@/session/VideoDownloadButton', () => ({ VideoDownloadButton: (props: any) => { h.download = props; return null; } }));
vi.mock('react-native', () => ({
  get Platform() { return { OS: h.platform }; },
  View: ({ children }: any) => el('div', null, children),
  Pressable: ({ children, onPress, disabled, testID }: any) => el('button', { onClick: onPress, disabled, 'data-testid': testID }, children),
  ActivityIndicator: () => el('span', null, 'loading'),
  StyleSheet: { absoluteFill: {} },
  AppState: { currentState: 'active', addEventListener: (_event: string, handler: (value: string) => void) => {
    h.state = handler;
    return { remove() { h.state = null; } };
  } },
}));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused }));
vi.mock('@/session/NativeVideoPlayer', () => ({ NativeVideoPlayer: (props: any) => { h.player = props; return el('video', { src: props.url, style: Object.assign({}, ...props.style) }); } }));
vi.mock('@/session/remoteMedia', () => ({ isDirectPreviewableMediaUrl: (url: string) => /^https:/.test(url) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => el('span', null, children) }));
vi.mock('lucide-react-native', () => ({ Maximize2: () => null, Play: () => el('span', { 'data-testid': 'play-icon' }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
let root: Root;
let container: HTMLDivElement;
const url = 'cindy-media://blobs/clip.mp4';
const onOpen = vi.fn();
const result = { url: 'https://media.test/clip.mp4', mimeType: 'video/mp4', previewable: true, ossKey: '', size: 12, expiresAt: '9999-12-31' };
function render(resolve: any, visible = true, source = url, width = 300) {
  act(() => root.render(el(InlineVideoPlayer, { url: source, label: 'Clip', width, visible, resolve, onOpen })));
}
async function click() { await act(async () => container.querySelector('button')!.click()); }
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); container = document.createElement('div'); root = createRoot(container); h.platform = ''; h.focused = true; h.player = null; h.download = null; onOpen.mockClear(); });
afterEach(() => act(() => root.unmount()));

it('starts playback in the message and offers export without opening the gallery', async () => {
  const resolve = vi.fn().mockResolvedValue(result);
  await act(async () => render(resolve));
  expect(container.querySelector('video')?.src).toBe(result.url);
  expect(container.querySelector('[data-testid="play-icon"]')).not.toBeNull();
  expect(h.player).toMatchObject({ autoPlay: false, nativeControls: false });
  await click();
  expect(onOpen).not.toHaveBeenCalled();
  expect(h.player).toMatchObject({ autoPlay: true, nativeControls: true });
  expect(container.querySelector('[data-testid="play-icon"]')).toBeNull();
  expect(resolve).toHaveBeenCalledOnce();
  expect(h.download.source).toBe(result.url);
});
it('prepares managed media while visible and resolves file paths only after a play tap', async () => {
  const resolve = vi.fn().mockResolvedValue(result);
  render(resolve, false);
  expect(resolve).not.toHaveBeenCalled();
  await act(async () => render(resolve));
  expect(resolve).toHaveBeenCalledWith({ kind: 'video', url, previewable: false }, expect.objectContaining({ front: false }));
  render(resolve, false);
  expect(h.player.visible).toBe(false);
  act(() => root.render(null));
  render(resolve, true, 'xdt-file://open?path=%2Foutside%2Fclip.mp4');
  expect(resolve).toHaveBeenCalledOnce();
  await click();
  expect(onOpen).not.toHaveBeenCalled();
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(resolve.mock.calls[1][1]).toMatchObject({ front: true, prefetch: false });
  expect(h.player).toMatchObject({ autoPlay: true, nativeControls: true });
});
it('protects a resolved cover until its decoder fails or the row unmounts', async () => {
  const release = vi.fn();
  const protectLocalFile = vi.fn(() => release);
  const resolve = vi.fn().mockResolvedValue({ ...result, protectLocalFile });
  await act(async () => render(resolve));
  expect(protectLocalFile).toHaveBeenCalledOnce();
  render(resolve, false);
  expect(release).not.toHaveBeenCalled();
  act(() => h.player.onError('missing'));
  expect(release).toHaveBeenCalledOnce();
  act(() => root.render(null));
  await act(async () => render(resolve));
  act(() => root.render(null));
  expect(release).toHaveBeenCalledTimes(2);
});
it('fits native dimensions and bounds portrait covers without stretching', async () => {
  const resolve = vi.fn().mockResolvedValue(result);
  await act(async () => render(resolve, true, url, 800));
  act(() => h.player.onVideoSize({ width: 960, height: 720 }));
  expect(container.querySelector('video')?.style.width).toBe('480px');
  expect(container.querySelector('video')?.style.height).toBe('360px');
  render(resolve);
  act(() => h.player.onVideoSize({ width: 1080, height: 1920 }));
  expect(container.querySelector('video')?.style.height).toBe('400px');
  expect(container.querySelector('video')?.style.width).toBe('225px');
});
it('keeps the gallery reachable after preview failure without an automatic retry loop', async () => {
  const resolve = vi.fn().mockResolvedValue(result);
  await act(async () => render(resolve));
  act(() => h.player.onError('expired'));
  expect(container.querySelector('video')).toBeNull();
  expect(container.querySelector('[data-testid="play-icon"]')).not.toBeNull();
  await click();
  expect(onOpen).toHaveBeenCalledOnce();
  expect(resolve).toHaveBeenCalledOnce();
});
it('cancels a hidden pending play and requires a fresh tap when the row returns', async () => {
  let finish!: (value: typeof result) => void;
  const resolve = vi.fn().mockImplementationOnce((_media: unknown, _options: { signal: AbortSignal }) => new Promise(r => { finish = r; }))
    .mockResolvedValue(result);
  render(resolve); await click();
  expect(onOpen).not.toHaveBeenCalled();
  render(resolve, false);
  expect(resolve.mock.calls[0][1].signal.aborted).toBe(true);
  await act(async () => finish(result));
  expect(container.querySelector('video')).toBeNull();
  await act(async () => render(resolve));
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(h.player).toMatchObject({ autoPlay: false, nativeControls: false });
  await click();
  expect(h.player).toMatchObject({ autoPlay: true, nativeControls: true });
});
it('rejects a non-video response and previews direct video without remote file access', async () => {
  const closeUnusedStream = vi.fn();
  const resolve = vi.fn().mockResolvedValue({ ...result, mimeType: 'text/html', previewable: false, closeUnusedStream });
  await act(async () => render(resolve));
  expect(closeUnusedStream).toHaveBeenCalledOnce();
  expect(container.querySelector('video')).toBeNull();
  await click(); expect(onOpen).toHaveBeenCalledOnce();
  act(() => root.render(null));
  render(resolve, true, result.url);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(container.querySelector('video')?.src).toBe(result.url);
  expect(h.player.autoPlay).toBe(false);
});

it.each(['video/webm', 'video/quicktime'])('passes %s to the inline download action', async mimeType => {
  await act(async () => render(vi.fn().mockResolvedValue({ ...result, mimeType, url: 'http://127.0.0.1:10000/opaque' })));
  expect(h.download).toMatchObject({ source: 'http://127.0.0.1:10000/opaque', mimeType });
});

it('keeps a deferred preview playable in place without automatically starting a full transfer', async () => {
  const resolve = vi.fn().mockRejectedValueOnce(new VideoPrefetchDeferred()).mockResolvedValue(result);
  await act(async () => render(resolve));
  expect(resolve).toHaveBeenCalledOnce();
  expect(container.textContent).not.toContain('loading');
  expect(h.player).toBeNull();
  await click();
  expect(onOpen).not.toHaveBeenCalled();
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(resolve.mock.calls[1][1]).toMatchObject({ front: true, prefetch: false });
  expect(h.player).toMatchObject({ autoPlay: true, url: result.url });
});

it('promotes a pending preview on play without repeating the resolution', async () => {
  const promote = vi.fn();
  const resolve = vi.fn((_media, opts) => {
    opts.onQueued(promote);
    return new Promise(() => {});
  });
  render(resolve);
  expect(resolve.mock.calls[0][1]).toMatchObject({ front: false, prefetch: true });
  await click();
  expect(promote).toHaveBeenCalledOnce();
  expect(resolve).toHaveBeenCalledOnce();
});

it('releases hidden unplayed streams and preserves playback after the user has started it', async () => {
  const release = vi.fn();
  const resolve = vi.fn().mockResolvedValue({ ...result, isAvailable: () => true, protectLocalFile: () => release });
  await act(async () => render(resolve));
  render(resolve, false);
  expect(release).toHaveBeenCalledOnce();
  expect(container.querySelector('video')).toBeNull();
  await act(async () => render(resolve));
  expect(resolve).toHaveBeenCalledTimes(2);
  await click();
  render(resolve, false);
  expect(release).toHaveBeenCalledOnce();
  expect(container.querySelector('video')).not.toBeNull();
  act(() => root.render(null));
  expect(release).toHaveBeenCalledTimes(2);
});

it.each(['manual', 'error'])('falls back to original only once and releases the preview (%s)', async mode => {
  h.platform = 'ios';
  const release = vi.fn();
  const resolve = vi.fn().mockResolvedValueOnce({ ...result, url: 'http://127.0.0.1/preview',
    playbackPreview: 'mobile', isAvailable: () => true, protectLocalFile: () => release }).mockResolvedValue(result);
  await act(async () => render(resolve));
  expect(resolve.mock.calls[0][0]).toMatchObject({ adaptivePlayback: true });
  await click();
  const original = container.querySelector<HTMLButtonElement>('[data-testid="message.originalQuality"]');
  expect(original).not.toBeNull();
  const download = await h.download.resolveOriginal(new AbortController().signal);
  expect(download.url).toBe(result.url);
  await act(async () => { if (mode === 'manual') original!.click(); else h.player.onError(); });
  expect(resolve.mock.calls.slice(1).map(call => call[0].adaptivePlayback)).toEqual([undefined, undefined]);
  expect(release).toHaveBeenCalledOnce();
  expect(h.player).toMatchObject({ url: result.url, autoPlay: true });
  expect(container.querySelector('[data-testid="message.originalQuality"]')).toBeNull();
  expect(h.download.resolveOriginal).toBeUndefined();
});

it.each(['swap', 'caught up', 'left', 'unavailable'])('moves a stalled start to a smaller video only while it still helps (%s)', async mode => {
  h.platform = 'ios';
  const release = vi.fn(), closeUnusedStream = vi.fn();
  let deliver!: (value: unknown) => void;
  const resolve = vi.fn().mockResolvedValueOnce({ ...result, protectLocalFile: () => release })
    .mockImplementationOnce(() => new Promise(done => { deliver = done; })).mockResolvedValue(result);
  await act(async () => render(resolve));
  await click();
  const slow = { needed: () => mode !== 'caught up', playRequested: () => true, startAt: () => 41.5 };
  act(() => { h.player.onSlowStart(slow); h.player.onSlowStart(slow); });
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(resolve.mock.calls[1][0]).toMatchObject({ url, adaptivePlayback: 'stalled' });
  expect(h.player.url).toBe(result.url);
  if (mode === 'left') render(resolve, false);
  await act(async () => deliver({ ...result, url: 'http://127.0.0.1/small', closeUnusedStream,
    ...(mode === 'unavailable' ? {} : { playbackPreview: 'mobile' }) }));
  const original = container.querySelector<HTMLButtonElement>('[data-testid="message.originalQuality"]');
  if (mode !== 'swap') {
    expect(h.player.url).toBe(result.url);
    expect(original).toBeNull();
    expect(closeUnusedStream).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    if (mode === 'left') return;
    await act(async () => { await h.player.onSlowStart({ ...slow, needed: () => true }); });
    expect(resolve).toHaveBeenCalledTimes(mode === 'caught up' ? 3 : 2);
    return;
  }
  expect(h.player).toMatchObject({ url: 'http://127.0.0.1/small', autoPlay: true, startAt: 41.5 });
  expect(release).toHaveBeenCalledOnce();
  await act(async () => original!.click());
  expect(h.player).toMatchObject({ url: result.url, autoPlay: true, startAt: 0 });
  act(() => h.player.onSlowStart(slow));
  expect(resolve).toHaveBeenCalledTimes(3);
});

it('uses a preview that finishes preparing after a mid-play stall replaces the earlier startup wait', async () => {
  h.platform = 'ios';
  const closeUnusedStream = vi.fn();
  let deliver!: (value: unknown) => void;
  const resolve = vi.fn().mockResolvedValueOnce(result)
    .mockImplementationOnce(() => new Promise(done => { deliver = done; }));
  await act(async () => render(resolve));
  await click();
  let waitingAtStart = true;
  const startupWait = { needed: () => waitingAtStart, playRequested: () => true, startAt: () => 0 };
  act(() => { h.player.onSlowStart(startupWait); });
  expect(resolve).toHaveBeenCalledTimes(2);
  waitingAtStart = false;
  const stalledMidPlay = { needed: () => true, playRequested: () => true, startAt: () => 41.5 };
  act(() => { h.player.onSlowStart(stalledMidPlay); });
  expect(resolve).toHaveBeenCalledTimes(2);
  await act(async () => deliver({ ...result, url: 'http://127.0.0.1/small', playbackPreview: 'mobile', closeUnusedStream }));
  expect(h.player).toMatchObject({ url: 'http://127.0.0.1/small', autoPlay: true, startAt: 41.5 });
  expect(closeUnusedStream).not.toHaveBeenCalled();
});

it.each(['focus', 'background'])('keeps a started stream paused across %s changes', async mode => {
  const release = vi.fn();
  const resolve = vi.fn().mockResolvedValue({ ...result, isAvailable: () => true, protectLocalFile: () => release });
  await act(async () => render(resolve));
  await click();
  const player = container.querySelector('video');
  const setActive = (active: boolean) => {
    if (mode === 'background') act(() => h.state!(active ? 'active' : 'background'));
    else { h.focused = active; render(resolve); }
  };
  setActive(false);
  expect(h.player.visible).toBe(false);
  expect(release).not.toHaveBeenCalled();
  setActive(true);
  expect(container.querySelector('video')).toBe(player);
  expect(h.player.nativeControls).toBe(true);
  expect(resolve).toHaveBeenCalledOnce();
  act(() => root.render(null));
  expect(release).toHaveBeenCalledOnce();
});

it('keeps the active fullscreen video and its stream when rotation moves the message out of view', async () => {
  const release = vi.fn();
  const resolve = vi.fn().mockResolvedValue({ ...result, isAvailable: () => true, protectLocalFile: () => release });
  await act(async () => render(resolve));
  await click();
  const element = container.querySelector('video');
  act(() => h.player.onFullscreenChange(true));
  render(resolve, false, url, 780);
  expect(h.player.visible).toBe(true);
  expect(container.querySelector('video')).toBe(element);
  expect(release).not.toHaveBeenCalled();
  expect(resolve).toHaveBeenCalledOnce();
  act(() => h.player.onFullscreenChange(false));
  expect(h.player.visible).toBe(false);
  act(() => root.render(null));
  expect(release).toHaveBeenCalledOnce();
});

it('stops unresolved inline video requests under the gallery and waits until it closes to prepare', async () => {
  const resolve = vi.fn().mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(result);
  const show = (covered: boolean) => act(async () => root.render(el(InlinePreviewCovered.Provider, { value: covered },
    el(InlineVideoPlayer, { url, label: 'Clip', width: 300, visible: true, resolve, onOpen }))));
  await show(true);
  expect(resolve).not.toHaveBeenCalled();
  await show(false);
  expect(resolve).toHaveBeenCalledOnce();
  await show(true);
  expect(resolve.mock.calls[0][1].signal.aborted).toBe(true);
  await show(false);
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(h.player.url).toBe(result.url);
  await show(true);
  expect(h.player.visible).toBe(false);
  await show(false);
  expect(resolve).toHaveBeenCalledTimes(2);
});

it('opens the attachment gallery from a dedicated button without starting inline audio', async () => {
  const resolve = vi.fn().mockResolvedValue(result);
  await act(async () => render(resolve));
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="message.inlineVideoPreview"]')!.click());
  expect(onOpen).toHaveBeenCalledOnce();
  expect(h.player.autoPlay).toBe(false);
});

it.each(['focus', 'background'])('retries a failed inactive preview once on return from %s', async mode => {
  h.platform = 'ios';
  const release = vi.fn();
  const resolve = vi.fn().mockResolvedValueOnce({ ...result, url: 'http://127.0.0.1/preview',
    playbackPreview: 'mobile', isAvailable: () => true, protectLocalFile: () => release }).mockResolvedValue(result);
  const activate = (active: boolean) => {
    if (mode === 'background') h.state!(active ? 'active' : 'background');
    else { h.focused = active; render(resolve); }
  };
  await act(async () => render(resolve));
  await click();
  await act(async () => activate(false));
  await act(async () => h.player.onError());
  expect(resolve).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  await act(async () => activate(true));
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(resolve.mock.calls[1][0].adaptivePlayback).toBeUndefined();
  expect(resolve.mock.calls[1][1].front).toBe(true);
  expect(h.player).toMatchObject({ url: result.url, autoPlay: true });
  await act(async () => h.player.onError());
  expect(resolve).toHaveBeenCalledTimes(2);
});
