// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as videoDownloads from '@/device-link/peerVideoDownload';
import { withMediaTransferStage } from '@/session/attachmentFailure';
import { VideoDownloadButton } from '@/session/VideoDownloadButton';
const h = vi.hoisted(() => ({ download: vi.fn(), share: vi.fn(), alert: vi.fn(), generation: 0, focused: true }));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused }));
vi.mock('react-native', () => ({
  Pressable: ({ children, onPress, disabled }: any) => el('button', { onClick: onPress, disabled }, children),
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
  expect(h.alert).toHaveBeenCalledWith('files.preview.streamingNotDownloadable');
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

it.each([
  ['prepare', withMediaTransferStage(new Error('META_FAILED'), 'prepare'), 'files.preview.prepareFailed'],
  ['upload', withMediaTransferStage(new Error('HOST_EXPORT_FAILED'), 'upload'), 'files.preview.uploadFailed'],
  ['offline', withMediaTransferStage(new Error('NOT_CONNECTED'), 'prepare'), 'message.lightbox.deviceOffline'],
  ['agent-net', withMediaTransferStage(new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE'), 'upload'), 'message.lightbox.agentNetUnavailable'],
  ['missing', withMediaTransferStage(new Error('MEDIA_SOURCE_MISSING'), 'prepare'), 'files.presentation.preview.failure.notFound'],
] as const)('alerts the specific reason key for %s resolve errors', async (_label, error, key) => {
  const resolveOriginal = vi.fn(async () => { throw error; });
  act(() => root.render(el(VideoDownloadButton, { source: 'http://127.0.0.1/preview', mimeType: 'video/mp4', resolveOriginal })));
  await click();
  expect(h.alert).toHaveBeenCalledWith(key);
  expect(h.share).not.toHaveBeenCalled();
});

it('alerts download stage failure when local fetch returns null and suppresses cancellation alerts', async () => {
  h.download.mockResolvedValueOnce(null);
  render('https://media.invalid/clip.mp4');
  await click();
  expect(h.alert).toHaveBeenCalledWith('files.preview.downloadStageFailed');
  h.alert.mockClear();
  const resolveOriginal = vi.fn(async () => { throw new Error('FILE_PEER_CANCELLED'); });
  act(() => root.render(el(VideoDownloadButton, { source: 'http://127.0.0.1/preview', mimeType: 'video/mp4', resolveOriginal })));
  await click();
  expect(h.alert).not.toHaveBeenCalled();
});
