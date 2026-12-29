// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as videoDownloads from '@/device-link/peerVideoDownload';
import { VideoDownloadButton, type VideoDownloadState } from '@/session/VideoDownloadButton';
const h = vi.hoisted(() => ({ download: vi.fn(), share: vi.fn(), alert: vi.fn(), generation: 0, focused: true }));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused }));
vi.mock('react-native', () => ({
  Pressable: ({ children, onPress, disabled, accessibilityState }: any) => el('button', { onClick: onPress, disabled, 'aria-busy': !!accessibilityState?.busy }, children),
  ActivityIndicator: () => el('span', null, 'busy'), Alert: { alert: h.alert },
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.generation }) }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: h.download }));
vi.mock('expo-sharing', () => ({ shareAsync: h.share }));
vi.mock('@/session/fileBrowserActions', () => ({ shareMimeForFileName: (name: string) => name.endsWith('.mov') ? 'video/quicktime' : 'video/mp4' }));
vi.mock('@/session/filePreview', async () => ({ formatByteSize: (await import('@cindy/maker-shared/file-preview')).formatByteSize }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => el('span', null, children) }));
vi.mock('lucide-react-native', () => ({ Download: () => null }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
let root: Root;
let container: HTMLDivElement;
function render(source: string | null = 'file:///clip.mov', active = true, mimeType?: string) {
  act(() => root.render(el(VideoDownloadButton, { source, active, mimeType })));
}
async function click() { await act(async () => container.querySelector('button')!.click()); }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div'); root = createRoot(container);
  h.generation = 0; h.focused = true; h.download.mockReset().mockResolvedValue('file:///share/video.mov');
  h.share.mockReset().mockResolvedValue(undefined); h.alert.mockReset();
});
afterEach(() => act(() => root.unmount()));
it('exports a local copy with the video format and disables unresolved media', async () => {
  render(null); expect(container.querySelector('button')!.disabled).toBe(true);
  render(); await click();
  expect(h.download).toHaveBeenCalledWith('file:///clip.mov', 'video/quicktime', 'video.mov', expect.any(AbortSignal), expect.any(Function));
  expect(h.share).toHaveBeenCalledWith('file:///share/video.mov', { mimeType: 'video/quicktime' });
});
it('exports an extensionless stream using its explicit WebM type', async () => {
  render('http://127.0.0.1:10000/opaque', true, 'video/webm'); await click();
  expect(h.download).toHaveBeenCalledWith('http://127.0.0.1:10000/opaque', 'video/webm', 'video.webm', expect.any(AbortSignal), expect.any(Function));
  expect(h.share).toHaveBeenCalledWith('file:///share/video.mov', { mimeType: 'video/webm' });
});
it('preserves the MIME and extension declared by a data-video source', async () => {
  render('data:video/quicktime;base64,AAAA'); await click();
  expect(h.download).toHaveBeenCalledWith('data:video/quicktime;base64,AAAA', 'video/quicktime', 'video.mov', expect.any(AbortSignal), expect.any(Function));
  expect(h.share).toHaveBeenCalledWith('file:///share/video.mov', { mimeType: 'video/quicktime' });
});
it.each([
  ['https://media.invalid/stream.M3U8?token=private', undefined],
  ['https://media.invalid/stream.mpd', undefined],
  ['https://media.invalid/playback', 'application/vnd.apple.mpegurl; charset=utf-8'],
])('does not share a streaming manifest as an MP4: %s', async (source, mimeType) => {
  render(source, true, mimeType); await click();
  expect(h.download).not.toHaveBeenCalled();
  expect(h.share).not.toHaveBeenCalled();
  expect(h.alert).toHaveBeenCalledWith('files.preview.downloadFailed');
  render('https://media.invalid/clip.mp4'); await click();
  expect(h.share).toHaveBeenCalledOnce();
});
it.each(['hidden', 'source', 'account', 'blur', 'unmount'])('cancels %s exports and ignores late completion', async reason => {
  let finish!: (uri: string) => void;
  h.download.mockImplementation(() => new Promise(r => { finish = r; }));
  render(); await click(); await click();
  expect(h.download).toHaveBeenCalledOnce();
  const signal = h.download.mock.calls[0][3];
  if (reason === 'hidden') render(undefined, false);
  if (reason === 'source') render('file:///other.mp4');
  if (reason === 'account') { h.generation++; render(); }
  if (reason === 'blur') { h.focused = false; render(); }
  if (reason === 'unmount') act(() => root.render(null));
  expect(signal.aborted).toBe(true);
  await act(async () => finish('file:///late.mov'));
  expect(h.share).not.toHaveBeenCalled(); expect(h.alert).not.toHaveBeenCalled();
});
it('shows real transfer progress and allows retry after download failure', async () => {
  let finish!: (uri: null) => void;
  h.download.mockImplementationOnce(() => new Promise(r => { finish = r; }));
  render('https://media.invalid/clip.mp4'); await click();
  act(() => h.download.mock.calls[0][4](50, 100));
  expect(container.textContent).toContain('50%');
  await act(async () => finish(null));
  expect(h.alert).toHaveBeenCalled(); expect(h.share).not.toHaveBeenCalled();
  await click(); expect(h.share).toHaveBeenCalledOnce();
});

it('keeps the percent but waits for a fresh speed sample when transfer progress resumes', async () => {
  let now = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  let finish!: (uri: string) => void;
  h.download.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  try {
    render('https://media.invalid/clip.mp4'); await click();
    const sample = h.download.mock.calls[0][4];
    act(() => sample(0, 4096));
    now = 1000;
    act(() => sample(1024, 4096));
    expect(container.textContent).toContain('25% · 1.0 KB/s');
    now = 61_000;
    act(() => sample(1024, 4096));
    expect(container.querySelector('button')!.textContent).toBe('25%');
    now = 61_500;
    act(() => sample(1536, 4096));
    expect(container.textContent).toContain('37% · 1.0 KB/s');
  } finally {
    clock.mockRestore();
    await act(async () => finish?.('file:///share/video.mp4'));
  }
});

it('downloads the original while playing a preview and releases the stream on failure', async () => {
  const release = vi.fn();
  const resolveOriginal = vi.fn(async () => ({ url: 'http://127.0.0.1/original', release }));
  act(() => root.render(el(VideoDownloadButton, { source: 'http://127.0.0.1/preview', mimeType: 'video/mp4', resolveOriginal })));
  h.download.mockRejectedValueOnce(new Error('unavailable'));
  await click();
  expect(h.download).toHaveBeenCalledWith('http://127.0.0.1/original', 'video/mp4', 'video.mp4', expect.any(AbortSignal), expect.any(Function));
  expect(release).toHaveBeenCalledOnce();
  expect(h.share).not.toHaveBeenCalled();
});

it('uses the original video cache to fill a download while showing a preview', async () => {
  const release = vi.fn();
  const original = 'http://127.0.0.1/original';
  const resolveOriginal = vi.fn(async () => ({ url: original, release }));
  const fill = vi.fn(async () => 'file:///share/full.mp4');
  const lookup = vi.spyOn(videoDownloads, 'peerVideoDownload').mockImplementation(uri => uri === original ? fill : undefined);
  try {
    act(() => root.render(el(VideoDownloadButton, { source: 'http://127.0.0.1/preview', mimeType: 'video/mp4', resolveOriginal })));
    await click();
    expect(fill).toHaveBeenCalledOnce();
    expect(h.share).toHaveBeenCalledWith('file:///share/full.mp4', { mimeType: 'video/mp4' });
    expect(h.download).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  } finally { lookup.mockRestore(); }
});

it('stops displaying transfer progress at native share handoff while keeping download disabled', async () => {
  let finishDownload!: (uri: string) => void;
  let finishShare!: () => void;
  h.download.mockImplementationOnce(() => new Promise(resolve => { finishDownload = resolve; }));
  h.share.mockImplementationOnce(() => new Promise<void>(resolve => { finishShare = resolve; }));
  render();
  await click();
  const sample = h.download.mock.calls[0][4];
  expect(container.querySelector('button')!.getAttribute('aria-busy')).toBe('true');
  act(() => sample(50, 100));
  expect(container.textContent).toContain('50%');
  await act(async () => finishDownload('file:///share/video.mov'));
  expect(h.share).toHaveBeenCalledOnce();
  const button = container.querySelector('button')!;
  expect(button.disabled).toBe(true);
  expect(button.getAttribute('aria-busy')).toBe('false');
  expect(button.textContent).toBe('message.richAnswer.downloadVideo');
  act(() => sample(100, 100));
  expect(button.textContent).toBe('message.richAnswer.downloadVideo');
  await click();
  expect(h.download).toHaveBeenCalledOnce();
  await act(async () => finishShare());
  expect(button.disabled).toBe(false);
  await click();
  expect(h.download).toHaveBeenCalledTimes(2);
  expect(h.share).toHaveBeenCalledTimes(2);
});

it('exposes non-transferring disabled state to custom controls while native sharing is pending and recovers on rejection', async () => {
  let finishDownload!: (uri: string) => void;
  let failShare!: (error: Error) => void;
  let state!: VideoDownloadState;
  h.download.mockImplementationOnce(() => new Promise(resolve => { finishDownload = resolve; }));
  h.share.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { failShare = reject; }));
  act(() => root.render(el(VideoDownloadButton, { source: 'file:///clip.mov', render: (current: VideoDownloadState) => {
    state = current;
    return el('button', { disabled: current.disabled, onClick: () => void current.download() });
  } })));
  await click();
  const sample = h.download.mock.calls[0][4];
  act(() => sample(50, 100));
  expect(state).toMatchObject({ busy: true, progress: '50%', disabled: true });
  await act(async () => finishDownload('file:///share/video.mov'));
  expect(h.share).toHaveBeenCalledOnce();
  expect(state).toMatchObject({ busy: false, progress: '', disabled: true });
  act(() => sample(70, 100));
  expect(state).toMatchObject({ busy: false, progress: '', disabled: true });
  await act(async () => failShare(new Error('synthetic native failure')));
  expect(h.alert).toHaveBeenCalledExactlyOnceWith('files.preview.downloadFailed');
  expect(state).toMatchObject({ busy: false, progress: '', disabled: false });
});

it('ignores transfer callbacks from a failed earlier download while a new download is preparing', async () => {
  let fail!: (uri: null) => void;
  let finish!: (uri: string) => void;
  h.download.mockImplementationOnce(() => new Promise(resolve => { fail = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render();
  await click();
  const late = h.download.mock.calls[0][4];
  await act(async () => fail(null));
  expect(h.alert).toHaveBeenCalledOnce();
  await click();
  expect(container.textContent).toContain('message.renderer.loading');
  act(() => late(90, 100));
  expect(container.textContent).toContain('message.renderer.loading');
  act(() => h.download.mock.calls[1][4](25, 100));
  expect(container.textContent).toContain('25%');
  await act(async () => finish('file:///share/video.mov'));
  expect(h.share).toHaveBeenCalledOnce();
});

it('does not let an old native share completion clear a new download after source replacement', async () => {
  let finishShare!: () => void;
  let finishDownload!: (uri: string) => void;
  h.share.mockImplementationOnce(() => new Promise<void>(resolve => { finishShare = resolve; }));
  render();
  await click();
  expect(h.share).toHaveBeenCalledOnce();
  const oldProgress = h.download.mock.calls[0][4];
  const oldSignal = h.download.mock.calls[0][3];
  render('file:///other.mp4');
  expect(oldSignal.aborted).toBe(true);
  h.download.mockImplementationOnce(() => new Promise(resolve => { finishDownload = resolve; }));
  await click();
  expect(container.textContent).toContain('message.renderer.loading');
  act(() => oldProgress(100, 100));
  await act(async () => finishShare());
  expect(container.textContent).toContain('message.renderer.loading');
  expect(container.querySelector('button')!.disabled).toBe(true);
  await act(async () => finishDownload('file:///share/other.mp4'));
  expect(container.querySelector('button')!.disabled).toBe(false);
  expect(h.share).toHaveBeenCalledTimes(2);
});
