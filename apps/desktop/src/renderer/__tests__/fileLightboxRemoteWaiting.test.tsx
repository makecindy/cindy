// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FileLightbox } from '@/components/chat/FileLightbox';
import { i18n } from '@/i18n';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { buildRemoteMediaUrl } from '../../shared/remoteMediaUrl';

type Progress = Parameters<Parameters<Window['electronAPI']['fileBrowser']['onTransferProgress']>[0]>[0];

const MB = 1024 * 1024;
const WORKDIR = '/remote/workdir';
const device = { kind: 'device', deviceId: 'device-1' } as const;
const listeners = new Set<(event: Progress) => void>();
const chatFetch = vi.fn();
const chatCancel = vi.fn();

function open(filePath: string, origin: SessionFileOrigin = device) {
  return render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: WORKDIR, origin }}>
      <FileLightbox filePath={filePath} forceModal onClose={() => {}} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );
}

function report(received: number, total: number) {
  const { requestId } = chatFetch.mock.lastCall![0];
  act(() => {
    for (const listener of listeners)
      listener({ workdir: WORKDIR, relPath: '', requestId, received, total, phase: 'download' });
  });
}

const remoteUrl = (path: string) =>
  buildRemoteMediaUrl(device, `xdt-file://local/?path=${encodeURIComponent(path)}`);
const meter = () => screen.queryByRole('progressbar');
const player = () => document.querySelector('video');

beforeEach(() => {
  vi.useFakeTimers();
  listeners.clear();
  chatFetch.mockReset().mockReturnValue(new Promise(() => {}));
  chatCancel.mockReset().mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      fileBrowser: {
        chatFetch,
        chatCancel,
        onTransferProgress: (listener: (event: Progress) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onEvent: () => () => {},
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('shows percent, size, speed and time left while a remote file is fetched, and cancels on close', () => {
  const view = open('/remote/workdir/report.zip');
  report(10 * MB, 40 * MB);
  act(() => void vi.advanceTimersByTime(1000));
  report(12 * MB, 40 * MB);
  expect(meter()?.getAttribute('aria-valuenow')).toBe('30');
  const text = meter()?.getAttribute('aria-valuetext') ?? '';
  expect(text).toContain('12 MB / 40 MB');
  expect(text).toContain('2.0 MB/s');
  expect(text).toContain('14');
  const { requestId } = chatFetch.mock.lastCall![0];
  view.unmount();
  expect(chatCancel).toHaveBeenCalledExactlyOnceWith(requestId);
  expect(listeners.size).toBe(0);
});

it('does not cancel a fetch that already finished', async () => {
  chatFetch.mockResolvedValue({ ok: false, code: 'FETCH_FAILED' });
  const view = open('/remote/workdir/report.zip');
  await act(async () => {});
  expect(screen.getByText(i18n.t('logic.errors.openFileFailed'))).toBeTruthy();
  view.unmount();
  expect(chatCancel).not.toHaveBeenCalled();
});

it('plays a video from another computer without downloading it first', () => {
  open('/remote/workdir/trailer.mp4');
  expect(player()?.getAttribute('src')).toBe(remoteUrl('/remote/workdir/trailer.mp4'));
  expect(document.querySelector('[data-remote-file-waiting] img')?.getAttribute('src'))
    .toBe(`${remoteUrl('/remote/workdir/trailer.mp4')}?video-cover=1`);
  fireEvent.loadedData(player()!);
  expect(document.querySelector('[data-remote-file-waiting]')).toBeNull();
  act(() => void vi.advanceTimersByTime(60_000));
  expect(player()).not.toBeNull();
  expect(chatFetch).not.toHaveBeenCalled();
});

it.each([
  ['a preview image', 'photo.png', device, '?preview=1024'],
  ['only the file icon for a vector image', 'logo.svg', device, null],
  ['only the file icon over SSH', 'photo.png', { kind: 'ssh', remoteHostId: 'host-1' } as const, null],
])('shows %s while a remote picture downloads', (_case, name, origin, suffix) => {
  const path = `/remote/workdir/${name}`;
  open(path, origin);
  report(10 * MB, 40 * MB);
  const cover = document.querySelector<HTMLImageElement>('[data-remote-file-waiting] img');
  expect(cover?.getAttribute('src') ?? null).toBe(suffix && remoteUrl(path) + suffix);
  if (cover) fireEvent.load(cover);
  expect(cover?.classList.contains('invisible') ?? false).toBe(false);
  expect(meter()?.getAttribute('aria-valuenow')).toBe('25');
});

it.each([
  ['fails before the first frame', () => void fireEvent.error(player()!)],
  ['shows no frame in time', () => act(() => void vi.advanceTimersByTime(8_000))],
])('falls back to a download with visible progress when playback %s', (_case, breakPlayback) => {
  open('/remote/workdir/trailer.mp4');
  breakPlayback();
  expect(player()).toBeNull();
  report(10 * MB, 40 * MB);
  expect(meter()?.getAttribute('aria-valuenow')).toBe('25');
});

it('does not start a fallback download when playback errors after the preview was closed', () => {
  open('/remote/workdir/trailer.mp4');
  const video = player()!;
  act(() => void vi.advanceTimersByTime(200));
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.error(video);
  act(() => void vi.advanceTimersByTime(8_000));
  expect(chatFetch).not.toHaveBeenCalled();
});

it.each<SessionFileOrigin>([
  { kind: 'ssh', remoteHostId: 'host-1' },
  { kind: 'device', deviceId: 'device-1', ssh: { sessionId: 's', remoteHostId: 'host-1' } },
])('downloads videos with visible progress where direct playback is unavailable ($kind)', (origin) => {
  open('/remote/workdir/trailer.mp4', origin);
  expect(player()).toBeNull();
  report(10 * MB, 40 * MB);
  expect(meter()?.getAttribute('aria-valuenow')).toBe('25');
});
