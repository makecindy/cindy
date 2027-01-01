// @vitest-environment jsdom
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { ChatVideoView } from '../ChatVideoView';
import { VideoLightbox } from '../VideoLightbox';
import { registerMedia, __resetMediaBusForTests } from '@/lib/mediaPlaybackBus';
import { stripMediaReloadMark } from '../../../../shared/mediaReload';
import {
  buildRemoteMediaUrl,
  parseRemoteMediaManualRetry,
  stripRemoteMediaRetry,
} from '../../../../shared/remoteMediaUrl';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useRemoteMediaUrl', () => ({ useRemoteMediaUrl: (url: string) => url }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
let visibility: IntersectionObserverCallback;
let observe: ReturnType<typeof vi.fn>;
let pause: ReturnType<typeof vi.spyOn>;
let load: ReturnType<typeof vi.spyOn>;
const showModalDescriptor = Object.getOwnPropertyDescriptor(
  HTMLDialogElement.prototype,
  'showModal',
);
beforeEach(() => {
  observe = vi.fn();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        visibility = callback;
      }
      observe = observe;
      unobserve() {}
      disconnect() {}
    },
  );
  pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  __resetMediaBusForTests();
  vi.restoreAllMocks();
  if (showModalDescriptor)
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModalDescriptor);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(document, 'fullscreenElement');
  vi.unstubAllGlobals();
});
const props = {
  filename: 'Clip',
  variant: 'tool-output' as const,
  src: 'xdt-file://local/?path=%2Fclip.mp4',
};
it.each(['inline', 'lightbox'] as const)(
  '%s keeps its fullscreen context menu above the video',
  async (kind) => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('electronAPI', undefined);
    const copy = vi.fn().mockResolvedValue({ success: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { copyMediaToClipboard: copy },
    });
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const show = vi.fn(function (this: HTMLDialogElement) {
      this.open = true;
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value: show,
    });
    const src = 'cindy-media://blobs/test.mp4';
    const view = render(
      kind === 'inline' ? (
        <ChatVideoView {...props} src={src} />
      ) : (
        <VideoLightbox src={src} onClose={vi.fn()} />
      ),
      { wrapper: Tooltip.Provider },
    );
    const video = document.querySelector('video')!;
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      value: video,
      writable: true,
    });
    fireEvent.contextMenu(video, { clientX: 120, clientY: 100 });
    const menu = view.getByRole('menu');
    const host = document.querySelector('dialog[open]');
    expect(host?.contains(menu)).toBe(true);
    expect(show).toHaveBeenCalled();
    fireEvent.click(view.getByRole('menuitem', { name: 'chat.media.copyVideo' }));
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith({ url: src }));
    expect(document.querySelector('dialog')).toBeNull();
    expect(document.fullscreenElement).toBe(video);
    fireEvent.contextMenu(video);
    fireEvent(document.querySelector('dialog')!, new Event('cancel', { cancelable: true }));
    expect(document.querySelector('dialog')).toBeNull();
    fireEvent.contextMenu(video);
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
    fireEvent(document, new Event('fullscreenchange'));
    expect(view.queryByRole('menu')).toBeNull();
    expect(document.querySelector('dialog')).toBeNull();
    fireEvent.contextMenu(video);
    expect(view.getByRole('menu')).toBeTruthy();
    expect(document.querySelector('dialog')).toBeNull();
    fireEvent.keyDown(view.getByRole('menu'), { key: 'Escape' });
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: video });
    fireEvent.contextMenu(video);
    expect(document.querySelector('dialog')).not.toBeNull();
    view.unmount();
    expect(view.queryByRole('menu')).toBeNull();
    expect(document.querySelector('dialog')).toBeNull();
  },
);
it('provides inline browser transport controls without a click-to-lightbox wrapper', () => {
  const view = render(<ChatVideoView {...props} />, { wrapper: Tooltip.Provider });
  const video = view.container.querySelector('video')!;
  expect(video.controls).toBe(true);
  expect(video.playsInline).toBe(true);
  fireEvent.click(video);
  expect(view.container.querySelectorAll('video')).toHaveLength(1);
  expect(view.queryByRole('dialog')).toBeNull();
  expect(view.queryByRole('button', { name: 'Clip' })).toBeNull();
});
it('a patched source recovers from a previous decoding error', () => {
  const view = render(<ChatVideoView {...props} />, { wrapper: Tooltip.Provider });
  fireEvent.error(view.container.querySelector('video')!);
  expect(view.container.querySelector('video')).toBeNull();
  view.rerender(<ChatVideoView {...props} src="https://media.test/recovered.mp4" />);
  expect(view.container.querySelector('video')?.src).toBe('https://media.test/recovered.mp4');
});
it('retries a failed source when the network returns', () => {
  const view = render(<ChatVideoView {...props} />, { wrapper: Tooltip.Provider });
  fireEvent.error(view.container.querySelector('video')!);
  fireEvent(window, new Event('online'));
  const src = view.container.querySelector('video')!.src;
  expect(src).not.toBe(props.src);
  expect(stripMediaReloadMark(src)).toBe(props.src);
});
it('reports a playback failure without claiming the file is missing and lets the user retry', () => {
  const view = render(<ChatVideoView {...props} />, { wrapper: Tooltip.Provider });
  fireEvent.error(view.container.querySelector('video')!);
  expect(view.getByText('chat.media.videoUnavailable')).toBeTruthy();
  expect(view.queryByText('chat.media.videoMissing')).toBeNull();
  fireEvent.click(view.getByRole('button', { name: 'chat.errorBanner.retry' }));
  const src = view.container.querySelector('video')!.src;
  expect(src).not.toBe(props.src);
  expect(stripMediaReloadMark(src)).toBe(props.src);
});
it('offers reveal-in-folder on the failure placeholder for local media', async () => {
  const reveal = vi.fn().mockResolvedValue({ success: true });
  vi.stubGlobal('electronAPI', { showItemInFolder: reveal });
  const src = 'cindy-media://blobs/hevc.mp4';
  const view = render(<ChatVideoView {...props} src={src} />, { wrapper: Tooltip.Provider });
  fireEvent.error(view.container.querySelector('video')!);
  fireEvent.click(view.getByRole('button', { name: 'chat.media.revealVideo' }));
  await vi.waitFor(() => expect(reveal).toHaveBeenCalledWith({ url: src }));
});
it('does not offer reveal-in-folder for remote sources that failed', () => {
  const view = render(<ChatVideoView {...props} src="https://media.test/x.mp4" />, {
    wrapper: Tooltip.Provider,
  });
  fireEvent.error(view.container.querySelector('video')!);
  expect(view.queryByRole('button', { name: 'chat.media.revealVideo' })).toBeNull();
});
it('pauses video when its message leaves view', () => {
  const view = render(<ChatVideoView {...props} />, { wrapper: Tooltip.Provider });
  const video = view.container.querySelector('video')!;
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => video });
  visibility(
    [{ isIntersecting: false }] as IntersectionObserverEntry[],
    {} as IntersectionObserver,
  );
  expect(pause).not.toHaveBeenCalled();
  vi.spyOn(document, 'fullscreenElement', 'get').mockReturnValue(null);
  visibility(
    [{ isIntersecting: false }] as IntersectionObserverEntry[],
    {} as IntersectionObserver,
  );
  expect(pause).toHaveBeenCalledOnce();
});
it.each([false, true])('rechecks visibility after fullscreen exits (visible: %s)', (visible) => {
  const view = render(<ChatVideoView {...props} />, { wrapper: Tooltip.Provider });
  const video = view.container.querySelector('video')!;
  Object.defineProperty(document, 'fullscreenElement', {
    configurable: true,
    get: () => video,
  });
  fireEvent(document, new Event('fullscreenchange'));
  visibility(
    [{ isIntersecting: false }] as IntersectionObserverEntry[],
    {} as IntersectionObserver,
  );
  expect(pause).not.toHaveBeenCalled();
  observe.mockImplementation(() => {
    visibility(
      [{ isIntersecting: visible }] as IntersectionObserverEntry[],
      {} as IntersectionObserver,
    );
  });
  vi.spyOn(document, 'fullscreenElement', 'get').mockReturnValue(null);
  fireEvent(document, new Event('fullscreenchange'));
  expect(pause).toHaveBeenCalledTimes(visible ? 0 : 1);
});
it('coordinates inline videos and audio through playback and retry', () => {
  const view = render(
    <>
      <ChatVideoView {...props} />
      <ChatVideoView {...props} filename="Second" />
    </>,
    { wrapper: Tooltip.Provider },
  );
  const [first, second] = view.container.querySelectorAll('video');
  Object.defineProperty(first, 'paused', { configurable: true, value: false });
  fireEvent.play(second);
  expect(pause.mock.contexts).toContain(first);
  const audio = document.createElement('audio');
  const unregister = registerMedia(audio);
  Object.defineProperty(audio, 'paused', { configurable: true, value: false });
  fireEvent.play(second);
  expect(pause.mock.contexts).toContain(audio);
  fireEvent.error(second);
  fireEvent(window, new Event('online'));
  const retried = view.container.querySelectorAll('video')[1];
  pause.mockClear();
  Object.defineProperty(retried, 'paused', { configurable: true, value: false });
  fireEvent.play(audio);
  expect(pause.mock.contexts).toContain(retried);
  expect(pause.mock.contexts).not.toContain(second);
  unregister();
});
it('audio previews play once and stop when the preview unmounts', () => {
  const view = render(
    <VideoLightbox src="xdt-audio://local/?path=%2Fsong.mp3" kind="audio" onClose={vi.fn()} />,
    { wrapper: Tooltip.Provider },
  );
  const audio = document.querySelector('audio')!;
  expect(audio.loop).toBe(false);
  view.unmount();
  expect(pause.mock.contexts).toContain(audio);
});

it('saves the inline media through the host without opening the viewer', async () => {
  const saveMediaAs = vi.fn().mockResolvedValue({ canceled: false, savedPath: '/clip.mp4' });
  vi.stubGlobal('electronAPI', { saveMediaAs });
  const view = render(<ChatVideoView {...props} />, { wrapper: Tooltip.Provider });
  fireEvent.click(view.getByRole('button', { name: 'chat.media.saveAs' }));
  await vi.waitFor(() => expect(saveMediaAs).toHaveBeenCalledWith({ url: props.src }));
  expect(view.container.querySelectorAll('video')).toHaveLength(1);
});

it('releases the video source once through close and unmount', () => {
  vi.useFakeTimers();
  try {
    const view = render(<VideoLightbox {...props} onClose={() => view.unmount()} />, {
      wrapper: Tooltip.Provider,
    });
    const video = document.querySelector('video')!;
    fireEvent.click(view.getByRole('button', { name: 'chat.lightbox.close' }));
    expect(pause.mock.contexts).toContain(video);
    expect(video.getAttribute('src')).toBeNull();
    expect(load.mock.contexts).toEqual([video]);
    act(() => vi.advanceTimersByTime(200));
    expect(video.isConnected).toBe(false);
    expect(load.mock.contexts).toEqual([video]);
  } finally {
    vi.useRealTimers();
  }
});

it('stops and releases an inline video when its message unmounts', () => {
  const view = render(<ChatVideoView {...props} />);
  const video = view.container.querySelector('video')!;
  Object.defineProperty(video, 'paused', { configurable: true, value: false });
  pause.mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, 'paused', { configurable: true, value: true });
  });
  view.unmount();
  expect(video.paused).toBe(true);
  expect(video.getAttribute('src')).toBeNull();
  expect(load.mock.contexts).toEqual([video]);
});

it.each(['video', 'audio'] as const)('loads preview %s only after the element is mounted', (kind) => {
  const sourceAssignments: boolean[] = [];
  const setAttribute = Element.prototype.setAttribute;
  vi.spyOn(HTMLMediaElement.prototype, 'setAttribute').mockImplementation(function (
    this: HTMLMediaElement,
    name: string,
    value: string,
  ) {
    if (name === 'src') sourceAssignments.push(this.isConnected);
    setAttribute.call(this, name, value);
  });
  const view = render(<VideoLightbox {...props} kind={kind} onClose={vi.fn()} />, {
    wrapper: Tooltip.Provider,
  });

  expect(sourceAssignments).toEqual([true]);
  expect(document.querySelector(kind)?.getAttribute('src')).toBe(props.src);
  view.unmount();
});

it('releases the video source when a collection preview swaps it out', () => {
  const view = render(<VideoLightbox {...props} onClose={vi.fn()} />, {
    wrapper: Tooltip.Provider,
  });
  const video = document.querySelector('video')!;
  view.unmount();
  expect(video.getAttribute('src')).toBeNull();
  expect(load).toHaveBeenCalledOnce();
});
it('keeps the resume position when the source is released', () => {
  vi.useFakeTimers();
  try {
    const onClose = vi.fn();
    const view = render(<VideoLightbox {...props} onClose={onClose} />, {
      wrapper: Tooltip.Provider,
    });
    const video = document.querySelector('video')!;
    const played = { current: 42 };
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => played.current,
      set: (value: number) => {
        played.current = value;
      },
    });
    load.mockImplementation(() => {
      played.current = 0;
    });
    fireEvent.click(view.getByRole('button', { name: 'chat.lightbox.close' }));
    act(() => vi.advanceTimersByTime(200));
    expect(onClose).toHaveBeenCalledWith(42);
  } finally {
    vi.useRealTimers();
  }
});

it('restores the source when React replays the release effect', () => {
  const view = render(
    <StrictMode>
      <VideoLightbox {...props} onClose={vi.fn()} />
    </StrictMode>,
  );
  const video = document.querySelector('video')!;
  expect(load).toHaveBeenCalledOnce();
  expect(video.getAttribute('src')).toBe(props.src);
  view.unmount();
  expect(video.getAttribute('src')).toBeNull();
});

it('appends a fresh manual retry token in VideoLightbox for remote media while keeping canonical save URL', async () => {
  const saveMediaAs = vi.fn().mockResolvedValue({ canceled: false });
  vi.stubGlobal('electronAPI', { saveMediaAs });
  const remoteSrc = buildRemoteMediaUrl(
    { kind: 'device', deviceId: 'dev-1' },
    `cindy-media://blobs/${'b'.repeat(64)}.mp4`,
  );
  const view = render(<VideoLightbox src={remoteSrc} onClose={vi.fn()} />, {
    wrapper: Tooltip.Provider,
  });
  const video = document.querySelector('video')!;
  expect(video.getAttribute('src')).toBe(remoteSrc);
  fireEvent.error(video);
  fireEvent.click(view.getByRole('button', { name: 'attachmentPreview.retry' }));
  const retriedSrc = document.querySelector('video')?.getAttribute('src') ?? '';
  expect(parseRemoteMediaManualRetry(retriedSrc)).toBeTruthy();
  expect(stripRemoteMediaRetry(retriedSrc)).toBe(remoteSrc);
  fireEvent.click(view.getByRole('button', { name: 'chat.media.saveAs' }));
  await vi.waitFor(() => expect(saveMediaAs).toHaveBeenCalledWith({ url: remoteSrc }));
  view.unmount();
});

it.each([
  ['a cover for a video on another computer', buildRemoteMediaUrl({ kind: 'device', deviceId: 'studio' }, props.src), true],
  ['no cover over SSH', buildRemoteMediaUrl({ kind: 'ssh', remoteHostId: 'host', workdir: '/' }, props.src), false],
  ['no cover for a video on this computer', props.src, false],
])('requests %s', (_case, src, covered) => {
  const { container } = render(<ChatVideoView {...props} src={src} />, { wrapper: Tooltip.Provider });
  expect(container.querySelector('video')!.getAttribute('poster')).toBe(covered ? `${src}?video-cover=1` : null);
});
