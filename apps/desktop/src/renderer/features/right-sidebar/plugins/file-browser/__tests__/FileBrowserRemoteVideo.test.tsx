// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { getToastSnapshot, toast } from '@/lib/toast';
import { rewriteToRemoteMedia } from '../../../../../../shared/remoteMediaUrl';
import { FileBrowserBody } from '../FileBrowserBody';

vi.mock('@/features/cc-agent/workdir-browse/hooks/useConfirmSwitchAwayIfDirty', () => ({
  useConfirmSwitchAwayIfDirty: () => async () => true,
}));

const SIZE = 8 * 1024 * 1024;
const DEVICE = 'studio';
const SHARED = sharedTaskHostPeer('11111111-1111-4111-8111-111111111111', DEVICE);
type Push = { deviceId: string; channel: string; payload: { workdir: string; relPath: string; type: string } };

const owner = getDataOwnerGeneration();
const fetchRemote = vi.fn();
const openPath = vi.fn(async () => ({ success: true }));
const showItemInFolder = vi.fn(async () => ({ success: true }));
const warnings = () => getToastSnapshot().filter(item => !item.exiting && item.variant === 'warning');
let pushes: Set<(event: Push) => void>;
let progress: Set<(event: { requestId: string; received: number; total: number; phase: 'download' }) => void>;
let mtimeMs: number;
let online: boolean;
let code: 'BINARY_FILE' | 'OVERSIZE';
let run = 0;

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const player = () => document.querySelector('video');
const waiting = () => document.querySelector('[data-remote-file-waiting]');
const button = (key: string) => screen.getByRole<HTMLButtonElement>('button', { name: i18n.t(key) });

beforeEach(() => {
  vi.useFakeTimers();
  setDataOwnerGeneration('remote-video-test');
  pushes = new Set();
  progress = new Set();
  mtimeMs = 1;
  online = true;
  code = 'BINARY_FILE';
  fetchRemote.mockReset().mockReturnValue(new Promise(() => {}));
  openPath.mockClear();
  showItemInFolder.mockClear();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const stat = (relPath: string) => ({ type: 'file', relPath, size: SIZE, mtimeMs });
  const readFile = async ({ relPath }: { relPath: string }) => ({ ok: false, code, stat: stat(relPath) });
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    openPath,
    showItemInFolder,
    fileBrowser: {
      listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(), onEvent: () => () => {},
      readFile, stat: async ({ relPath }: { relPath: string }) => stat(relPath), fetchRemote,
      onTransferProgress: (listener: never) => {
        progress.add(listener);
        return () => progress.delete(listener);
      },
    },
    deviceLink: {
      subscribe: vi.fn(), unsubscribe: vi.fn(), onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
      onRemotePush: (listener: (event: Push) => void) => {
        pushes.add(listener);
        return () => pushes.delete(listener);
      },
      invoke: async (_device: string, _channel: string, [request]: [{ op: string; relPath: string }]) => {
        if (!online) throw new Error('[DEVICE_LINK_NOT_CONNECTED] offline');
        if (request.op === 'readFile') return readFile(request);
        return request.op === 'stat' ? stat(request.relPath) : [];
      },
    },
    search: { onEvent: () => () => {} },
  });
});

afterEach(() => {
  cleanup();
  toast.dismissAll();
  vi.runAllTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
});

async function openVideo({ relPath = 'trailer.mp4', deviceId = DEVICE as string | null, remoteHostId = null as string | null } = {}) {
  const workdir = `/remote-video-${++run}`;
  const ctx = {
    sessionId: '', tabId: 'video', remoteHostId, deviceLinkDeviceId: deviceId, workdir,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
  };
  const tab = (active: boolean, selectedFilePath = relPath) => <FileBrowserBody ctx={ctx} state={{ selectedFilePath }} active={active} />;
  const view = render(tab(true));
  await settle();
  return {
    select: async (path: string) => {
      view.rerender(tab(true, path));
      await settle();
    },
    url: (revision = mtimeMs, path = relPath) => rewriteToRemoteMedia(
      `xdt-file://local/?path=${encodeURIComponent(`${workdir}/${path}`)}&v=${revision}-${SIZE}&baseDir=${encodeURIComponent(workdir)}`, DEVICE),
    show: async (active: boolean) => {
      view.rerender(tab(active));
      await settle();
    },
    change: async () => {
      const payload = { workdir, relPath, type: 'change' };
      for (const push of pushes) push({ deviceId: DEVICE, channel: 'maker:file-browser:event', payload });
      await settle();
    },
  };
}

it.each(['BINARY_FILE', 'OVERSIZE'] as const)('plays a video from another computer without downloading it first (%s)', async reason => {
  code = reason;
  const file = await openVideo();
  expect(player()?.getAttribute('src')).toBe(file.url());
  expect(waiting()).not.toBeNull();
  fireEvent.loadedData(player()!);
  expect(waiting()).toBeNull();
  await settle(60_000);
  expect(player()?.getAttribute('src')).toBe(file.url());
  expect(fetchRemote).not.toHaveBeenCalled();
});

it('keeps playing through a recheck or a dropped connection, and loads a regenerated video afresh', async () => {
  const file = await openVideo();
  const first = player()!;
  fireEvent.loadedData(first);
  first.currentTime = 9;
  fireEvent.focus(window);
  await settle();
  online = false;
  fireEvent.focus(window);
  await settle();
  online = true;
  await file.show(false);
  await file.show(true);
  await file.change();
  expect(player()).toBe(first);
  expect(first.currentTime).toBe(9);

  mtimeMs = 2;
  await file.change();
  expect(player()).not.toBe(first);
  expect(player()?.getAttribute('src')).toBe(file.url(2));
  expect(first.hasAttribute('src')).toBe(false);
  expect(fetchRemote).not.toHaveBeenCalled();
});

it.each([
  ['fails before the first frame', async () => { fireEvent.error(player()!); await settle(); }],
  ['shows no frame in time', () => settle(8_000)],
])('downloads the video once when playback %s', async (_case, breakPlayback) => {
  await openVideo();
  await breakPlayback();
  expect(player()).toBeNull();
  expect(fetchRemote).toHaveBeenCalledTimes(1);
  fetchRemote.mockResolvedValue({ ok: true, cachePath: '/cache/trailer.mp4' });
  fireEvent.focus(window);
  await settle();
  expect(player()?.getAttribute('src')).toContain(encodeURIComponent('/cache/trailer.mp4'));
});

it('does not count time spent in the background as a failed start', async () => {
  const file = await openVideo();
  await file.show(false);
  await settle(60_000);
  await file.show(true);
  expect(player()?.getAttribute('src')).toBe(file.url());
  expect(fetchRemote).not.toHaveBeenCalled();
});

it('offers to resume from the same position when playback breaks midway', async () => {
  const file = await openVideo();
  fireEvent.loadedData(player()!);
  player()!.currentTime = 42;
  fireEvent.error(player()!);
  expect(screen.getByText(i18n.t('chat.media.videoUnavailable'))).toBeTruthy();
  fireEvent.click(button('attachmentPreview.retry'));
  expect(player()?.getAttribute('src')).toMatch(new RegExp(`^${file.url()}\\?retry=`));
  fireEvent.loadedMetadata(player()!);
  expect(player()?.currentTime).toBe(42);
  expect(fetchRemote).not.toHaveBeenCalled();
});

it('fetches a copy for the system app while the video keeps playing', async () => {
  const copy = Promise.withResolvers<unknown>();
  fetchRemote.mockReturnValue(copy.promise);
  await openVideo();
  const video = player()!;
  fireEvent.loadedData(video);
  const open = button('ccAgent.workdirBrowse.unrenderable.openInSystem');
  fireEvent.click(open);
  const { requestId } = fetchRemote.mock.lastCall![0];
  act(() => progress.forEach(report => report({ requestId, received: SIZE / 2, total: SIZE, phase: 'download' })));
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
  expect(open.disabled).toBe(true);
  copy.resolve({ ok: true, cachePath: '/cache/trailer.mp4' });
  await settle();
  expect(openPath).toHaveBeenCalledExactlyOnceWith('/cache/trailer.mp4');
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(player()).toBe(video);
});

it('does not treat the time spent fetching a copy for the system app as a failed start', async () => {
  const copy = Promise.withResolvers<unknown>();
  fetchRemote.mockReturnValue(copy.promise);
  const file = await openVideo();
  fireEvent.click(button('ccAgent.workdirBrowse.unrenderable.openInSystem'));
  expect(fetchRemote).toHaveBeenCalledTimes(1);
  await settle(60_000);
  expect(player()?.getAttribute('src')).toBe(file.url());
  expect(fetchRemote).toHaveBeenCalledTimes(1);
  copy.resolve({ ok: true, cachePath: '/cache/trailer.mp4' });
  await settle();
  expect(openPath).toHaveBeenCalledExactlyOnceWith('/cache/trailer.mp4');
  expect(player()?.getAttribute('src')).toBe(file.url());
  await settle(7_000);
  expect(fetchRemote).toHaveBeenCalledTimes(1);
  await settle(1_000);
  expect(fetchRemote).toHaveBeenCalledTimes(2);
  expect(player()?.getAttribute('src')).toContain(encodeURIComponent('/cache/trailer.mp4'));
});

it.each([
  ['openInSystem', true],
  ['revealFolder', true],
  ['openInSystem', false],
  ['revealFolder', false],
] as const)('uses the requested copy and warns only for a stale result (%s, stale=%s)', async (action, stale) => {
  const cachePath = '/cache/trailer.mp4';
  fetchRemote.mockResolvedValue({ ok: true, cachePath, stale });
  await openVideo();
  const video = player()!;
  fireEvent.loadedData(video);
  fireEvent.click(button(`ccAgent.workdirBrowse.unrenderable.${action}`));
  await settle();
  expect(fetchRemote).toHaveBeenCalledTimes(1);
  if (action === 'openInSystem') {
    expect(openPath).toHaveBeenCalledExactlyOnceWith(cachePath);
    expect(showItemInFolder).not.toHaveBeenCalled();
  } else {
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith({ filePath: cachePath });
    expect(openPath).not.toHaveBeenCalled();
  }
  expect(warnings().map(item => item.message)).toEqual(stale ? [i18n.t('chat.remoteFile.staleCopy')] : []);
  expect(player()).toBe(video);
});

it.each(['FILE_PEER_CANCELLED', 'transfer failed'])('does not use or warn about a copy after %s', async message => {
  fetchRemote.mockResolvedValue({ ok: false, message });
  await openVideo();
  const video = player()!;
  fireEvent.loadedData(video);
  fireEvent.click(button('ccAgent.workdirBrowse.unrenderable.openInSystem'));
  await settle();
  expect(openPath).not.toHaveBeenCalled();
  expect(showItemInFolder).not.toHaveBeenCalled();
  expect(warnings()).toEqual([]);
  expect(player()).toBe(video);
});

it('ignores a stale copy that arrives after switching videos', async () => {
  const copy = Promise.withResolvers<unknown>();
  fetchRemote.mockReturnValue(copy.promise);
  const file = await openVideo();
  fireEvent.loadedData(player()!);
  fireEvent.click(button('ccAgent.workdirBrowse.unrenderable.revealFolder'));
  expect(fetchRemote).toHaveBeenCalledTimes(1);
  await file.select('next.mp4');
  expect(player()?.getAttribute('src')).toBe(file.url(mtimeMs, 'next.mp4'));
  copy.resolve({ ok: true, cachePath: '/cache/old.mp4', stale: true });
  await settle();
  expect(showItemInFolder).not.toHaveBeenCalled();
  expect(openPath).not.toHaveBeenCalled();
  expect(warnings()).toEqual([]);
});

it.each([
  ['an SSH host', { deviceId: null, remoteHostId: 'host' }],
  ['a shared task', { deviceId: SHARED }],
  ['another computer when the file is not a video', { relPath: 'bundle.zip' }],
])('still downloads first from %s', async (_case, source) => {
  await openVideo(source);
  expect(player()).toBeNull();
  expect(fetchRemote).toHaveBeenCalledTimes(1);
});
