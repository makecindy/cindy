// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { onRequestRightSidebarVisibility } from '@/features/right-sidebar/lib/sidebarCommands';
import { routeSidebarCommand } from '@/features/right-sidebar/lib/detachedSidebarRouting';
import { openMediaPreview } from '@/features/right-sidebar/lib/openMediaPreview';
import { MediaPreviewTabBody } from '@/features/right-sidebar/plugins/media-preview/MediaPreviewTabBody';
import type { TabKindHostContext } from '@/features/right-sidebar/types';
import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import { buildRemoteMediaUrl } from '../../../../shared/remoteMediaUrl';
import { ChatImageView } from '../ChatImageView';
import { ImageGalleryContext } from '../ImageGalleryContext';
import { ImageLightbox } from '../ImageLightbox';
import { VideoLightbox } from '../VideoLightbox';
import { FileSidebarAction, isDirectSidebarFileCandidate } from '../FileSidebarAction';
import { isDroppedFilePreviewSupported } from '@/features/right-sidebar/plugins/file-browser/dropExternalFile';
import { DisableAutoSidebarPreviewProvider } from '../SidebarPreviewAction';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { FileLightbox } from '../FileLightbox';
import { ModelLightbox } from '../ModelLightbox';
import { TextLightbox } from '../TextLightbox';
import {
  _resetMediaPreviewOpenPreferenceForTests,
  MEDIA_PREVIEW_OPEN_STORAGE_KEY,
} from '@/hooks/useMediaPreviewOpenPreference';

vi.mock('@google/model-viewer', () => {
  if (!customElements.get('model-viewer')) customElements.define('model-viewer', class extends HTMLElement {});
  return {};
});

vi.mock('@/features/right-sidebar/lib/detachedSidebarRouting', () => ({
  routeSidebarCommand: vi.fn(async () => 'attached'),
}));

const image = { kind: 'image' as const, src: 'cindy-media://blobs/first.png', name: 'first.png' };
const second = { ...image, src: 'cindy-media://blobs/second.png', name: 'second.png' };
const video = { kind: 'video' as const, src: 'xdt-video://blobs/clip.webm', name: 'clip.webm', time: 12.375 };
const sidebarLabel = () => i18n.t('chat.markdownRenderer.openInSidebarBrowser');

afterEach(() => {
  cleanup();
  _resetStore();
  localStorage.clear();
  _resetMediaPreviewOpenPreferenceForTests();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('keeps left click modal and moves the selected gallery image to the host sidebar, releasing chat', async () => {
  const show = vi.fn();
  const unsubscribe = onRequestRightSidebarVisibility(show);
  try {
    render(
      <SessionNavigationModeProvider mode="sidebar-embedded" sidebarTargetSessionId="host">
        <div data-scroll-container>
          <ImageGalleryContext.Provider value={[image, second]}>
            <ChatImageView variant="user-attached" sessionId="child" src={image.src} filename={image.name} />
          </ImageGalleryContext.Provider>
          <textarea aria-label="Draft" />
        </div>
      </SessionNavigationModeProvider>,
      { wrapper: Tooltip.Provider },
    );
    const chat = document.querySelector<HTMLElement>('[data-scroll-container]')!;
    fireEvent.click(screen.getByAltText(image.name));
    expect(chat.style.overflowY).toBe('hidden');
    expect(show).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    fireEvent.click(screen.getByRole('button', { name: sidebarLabel() }));
    await waitFor(() => expect(document.querySelector('[data-preview-scrim]')).toBeNull());
    expect(chat.style.overflowY).toBe('');
    const draft = screen.getByRole('textbox');
    draft.focus();
    expect(document.activeElement).toBe(draft);
    expect(show).toHaveBeenCalledWith('open', { sessionId: 'host', userInitiated: true });
    expect(getBucket('host').tabs).toMatchObject([{ kind: 'media-preview', state: second }]);
    expect(getBucket('child').tabs).toHaveLength(0);
  } finally {
    unsubscribe();
  }
});

it('opens a resolved original directly from the image menu, keeping distinct images in separate tabs', async () => {
  render(
    <ChatImageView variant="tool-output" sessionId="s" src={image.src} filename={second.name}
      resolveImage={async () => second.src} />,
    { wrapper: Tooltip.Provider },
  );
  fireEvent.contextMenu(screen.getByAltText(second.name));
  fireEvent.click(await screen.findByRole('menuitem', { name: sidebarLabel() }));
  await waitFor(() => expect(getBucket('s').tabs).toMatchObject([{ state: second }]));
  expect(document.querySelector('[data-preview-scrim]')).toBeNull();
  await openMediaPreview('s', image);
  await openMediaPreview('s', second);
  const bucket = getBucket('s');
  expect(bucket.tabs.map(tab => tab.state)).toEqual([second, image]);
  expect(bucket.activeTabId).toBe(bucket.tabs[0].id);
});

it('leaves the lightbox open when routing fails and sends only a cached reference to a detached sidebar', async () => {
  const cacheMediaForSession = vi.fn(async () => ({ url: image.src }));
  vi.stubGlobal('electronAPI', { cacheMediaForSession });
  const error = vi.spyOn(toast, 'error').mockReturnValue('error');
  vi.mocked(routeSidebarCommand).mockResolvedValueOnce('stale-context').mockResolvedValueOnce('routed');
  const onClose = vi.fn();
  render(<ImageLightbox sessionId="s" src="data:image/png;base64,AA==" filename={image.name} onClose={onClose} />,
    { wrapper: Tooltip.Provider });
  const open = screen.getByRole('button', { name: sidebarLabel() });
  fireEvent.click(open);
  await waitFor(() => expect(error).toHaveBeenCalledWith(i18n.t('rightSidebar.tabs.addFailed')));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(open);
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(routeSidebarCommand).toHaveBeenLastCalledWith({ type: 'open-media-preview', sessionId: 's', preview: image });
  expect(getBucket('s').tabs).toHaveLength(0);
});

it('hands off the current video frame and pauses the sidebar player when it becomes hidden', async () => {
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const onClose = vi.fn();
  const view = render(<VideoLightbox sessionId="s" src={video.src} filename={video.name} onClose={onClose} />,
    { wrapper: Tooltip.Provider });
  const original = document.querySelector('video')!;
  original.currentTime = video.time;
  fireEvent.click(screen.getByRole('button', { name: sidebarLabel() }));
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(video.time));
  expect(getBucket('s').tabs).toMatchObject([{ state: video }]);
  view.unmount();
  const ctx = {} as TabKindHostContext;
  const tab = render(<MediaPreviewTabBody state={video} ctx={ctx} />);
  const player = tab.container.querySelector('video')!;
  fireEvent.loadedMetadata(player);
  expect(player.currentTime).toBe(video.time);
  expect(player.controls).toBe(true);
  expect(player.autoplay).toBe(false);
  pause.mockClear();
  tab.rerender(<MediaPreviewTabBody state={video} ctx={ctx} shellVisible={false} />);
  expect(pause).toHaveBeenCalledOnce();
});

it('does not offer a sidebar action outside a session or while editing annotations', () => {
  const view = render(<ImageLightbox src={image.src} onClose={vi.fn()} />, { wrapper: Tooltip.Provider });
  expect(screen.queryByRole('button', { name: sidebarLabel() })).toBeNull();
  view.rerender(<ImageLightbox src={image.src} sessionId="s" annotationEdit={{ onSave: vi.fn() }} onClose={vi.fn()} />);
  expect(screen.queryByRole('button', { name: sidebarLabel() })).toBeNull();
  view.rerender(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'local' }, disableFileSidebar: true }}>
      <ImageLightbox src={image.src} sessionId="s" onClose={vi.fn()} />
      <FileSidebarAction filePath="/work/plan.md" name="plan.md" localPath="/work/plan.md" onOpened={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  expect(screen.queryByRole('button', { name: sidebarLabel() })).toBeNull();
});

it('keeps distinct frames of the same video available in separate tabs', async () => {
  await openMediaPreview('s', video);
  await openMediaPreview('s', { ...video, time: 18 });
  expect(getBucket('s').tabs.map(tab => tab.state)).toEqual([video, { ...video, time: 18 }]);
});

it('opens an interactive model in the sidebar with its poster and keeps the poster visible if loading fails', async () => {
  const src = 'cindy-media://blobs/sample.glb';
  const poster = 'cindy-media://blobs/sample-poster.webp';
  const close = vi.fn();
  const view = render(<ModelLightbox sessionId="s" filename="sample.glb" source={{ kind: 'blob', url: src, poster }} onClose={close} />,
    { wrapper: Tooltip.Provider });
  fireEvent.click(screen.getByRole('button', { name: sidebarLabel() }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  view.unmount();
  const state = { kind: 'model' as const, src, name: 'sample.glb', poster };
  expect(getBucket('s').tabs).toMatchObject([{ state }]);
  const ctx = {} as TabKindHostContext;
  const tab = render(<MediaPreviewTabBody state={state} ctx={ctx} />);
  await waitFor(() => {
    const viewer = tab.container.querySelector('model-viewer[camera-controls]');
    expect(viewer?.getAttribute('src')).toBe(src);
    expect(viewer?.getAttribute('poster')).toBe(poster);
  });
  fireEvent(tab.container.querySelector('model-viewer')!, new Event('error'));
  await waitFor(() => {
    expect(tab.container.querySelector(`img[src="${poster}"]`)).not.toBeNull();
    expect(screen.getByRole('status').textContent).toContain(i18n.t('chat.media.modelLoadFailed'));
  });
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.retry') }));
  await waitFor(() => expect(tab.container.querySelector('model-viewer[camera-controls]')).not.toBeNull());
  tab.rerender(<MediaPreviewTabBody state={state} ctx={ctx} active={false} />);
  expect(tab.container.querySelector('model-viewer')).toBeNull();
});

it('preserves the audio position without playing or looping on its own', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const state = { kind: 'audio' as const, src: 'xdt-audio://local/?path=sound.wav', name: 'sound.wav', time: 4 };
  const view = render(<VideoLightbox sessionId="s" src={state.src} filename={state.name} kind="audio" onClose={vi.fn()} />,
    { wrapper: Tooltip.Provider });
  document.querySelector('audio')!.currentTime = state.time;
  fireEvent.click(screen.getByRole('button', { name: sidebarLabel() }));
  await waitFor(() => expect(getBucket('s').tabs).toMatchObject([{ state }]));
  view.unmount();
  const tab = render(<MediaPreviewTabBody state={state} ctx={{} as TabKindHostContext} />);
  const player = tab.container.querySelector('audio')!;
  fireEvent.loadedMetadata(player);
  expect(player.currentTime).toBe(state.time);
  expect(player.autoplay || player.loop).toBe(false);
});

it.each(['plan.md', 'main.ts', 'notes.txt', 'table.csv', 'budget.xlsx', 'brief.docx', 'brief.pdf', 'flow.drawio', 'index.html'])(
  'opens %s in the correct session file browser', async (name) => {
    const close = vi.fn();
    const filePath = '/work/docs/' + name;
    render(
      <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'device', deviceId: 'device' } }}>
        <FileSidebarAction filePath={filePath} name={name} localPath={'/cache/' + name} onOpened={close} />
      </ChatSessionFileProvider>, { wrapper: Tooltip.Provider },
    );
    fireEvent.click(screen.getByRole('button', { name: sidebarLabel() }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(getBucket('s').tabs).toMatchObject([{ kind: 'file-browser', state: { selectedFilePath: 'docs/' + name } }]);
  },
);

it('uses the local copy of an out-of-project remote document and keeps the modal if routing fails', async () => {
  const close = vi.fn();
  vi.spyOn(toast, 'error').mockReturnValue('error');
  vi.mocked(routeSidebarCommand).mockResolvedValueOnce('stale-context').mockResolvedValueOnce('routed');
  render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'ssh', remoteHostId: 'ssh' } }}>
      <FileSidebarAction filePath="/remote/plan.xlsx" name="plan.xlsx" localPath="/cache/plan.xlsx" onOpened={close} />
    </ChatSessionFileProvider>, { wrapper: Tooltip.Provider },
  );
  const button = screen.getByRole('button', { name: sidebarLabel() });
  fireEvent.click(button);
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(routeSidebarCommand).toHaveBeenLastCalledWith({
    type: 'open-file-browser', targetKind: 'external-file', sessionId: 's', absPath: '/cache/plan.xlsx',
  });
});

it.each(['installer.exe', 'bundle.cindy', 'script.cmd', 'archive.zip'])('omits the action on unsupported %s', name => {
  render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'local' } }}>
      <FileSidebarAction filePath={'/other/' + name} name={name} localPath={'/other/' + name} onOpened={vi.fn()} />
    </ChatSessionFileProvider>, { wrapper: Tooltip.Provider },
  );
  expect(screen.queryByRole('button', { name: sidebarLabel() })).toBeNull();
});

it('treats .docx as a direct sidebar candidate and a supported dropped file', () => {
  expect(isDirectSidebarFileCandidate('/work/docs/brief.docx')).toBe(true);
  expect(isDirectSidebarFileCandidate('/work/docs/BRIEF.DOCX')).toBe(true);
  expect(isDirectSidebarFileCandidate('/work/docs/brief.doc')).toBe(false);
  expect(isDroppedFilePreviewSupported('/cache/brief.docx')).toBe(true);
});

it('opens a docx directly in the sidebar file browser when preference is sidebar', async () => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const closeDoc = vi.fn();
  render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'local' } }}>
      <TextLightbox filePath="/work/docs/brief.docx" fileName="brief.docx" onClose={closeDoc} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );
  await waitFor(() => expect(closeDoc).toHaveBeenCalledOnce());
  expect(getBucket('s').tabs).toMatchObject([
    { kind: 'file-browser', state: { selectedFilePath: 'docs/brief.docx' } },
  ]);
  expect(document.querySelector('[data-preview-scrim]')).toBeNull();
});

it('opens images directly in the sidebar when preference is sidebar and exposes popup preview in context menu', async () => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  render(
    <ChatImageView variant="user-attached" sessionId="s" src={image.src} filename={image.name} />,
    { wrapper: Tooltip.Provider },
  );
  fireEvent.click(screen.getByAltText(image.name));
  await waitFor(() => expect(getBucket('s').tabs).toMatchObject([{ kind: 'media-preview', state: image }]));
  expect(document.querySelector('[data-preview-scrim]')).toBeNull();

  fireEvent.contextMenu(screen.getByAltText(image.name));
  fireEvent.click(await screen.findByRole('menuitem', { name: i18n.t('chat.markdownRenderer.openInPopupPreview') }));
  expect(document.querySelector('[data-preview-scrim]')).not.toBeNull();
});

it('keeps modal preview when auto-sidebar is disabled, forceModal is set, or routing fails', async () => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const view = render(
    <DisableAutoSidebarPreviewProvider>
      <ImageLightbox sessionId="s" src={image.src} filename={image.name} onClose={vi.fn()} />
    </DisableAutoSidebarPreviewProvider>,
    { wrapper: Tooltip.Provider },
  );
  expect(document.querySelector('[data-preview-scrim]')).not.toBeNull();
  view.unmount();

  const error = vi.spyOn(toast, 'error').mockReturnValue('error');
  vi.mocked(routeSidebarCommand).mockResolvedValueOnce('stale-context');
  render(<ImageLightbox sessionId="s" src={image.src} filename={image.name} onClose={vi.fn()} />, {
    wrapper: Tooltip.Provider,
  });
  await waitFor(() => expect(error).toHaveBeenCalledOnce());
  expect(document.querySelector('[data-preview-scrim]')).not.toBeNull();
});

it('auto-opens video, audio, 3D model, and previewable files in sidebar when preference is sidebar', async () => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const closeVideo = vi.fn();
  const v = render(
    <VideoLightbox sessionId="s" src={video.src} filename={video.name} initialTime={video.time} onClose={closeVideo} />,
    { wrapper: Tooltip.Provider },
  );
  await waitFor(() => expect(closeVideo).toHaveBeenCalledWith(video.time));
  v.unmount();

  const closeAudio = vi.fn();
  const a = render(
    <VideoLightbox sessionId="s" src="xdt-audio://local/?path=beat.wav" filename="beat.wav" kind="audio" onClose={closeAudio} />,
    { wrapper: Tooltip.Provider },
  );
  await waitFor(() => expect(closeAudio).toHaveBeenCalledOnce());
  a.unmount();

  const closeModel = vi.fn();
  const m = render(
    <ModelLightbox sessionId="s" filename="cube.glb" source={{ kind: 'blob', url: 'cindy-media://blobs/cube.glb' }} onClose={closeModel} />,
    { wrapper: Tooltip.Provider },
  );
  await waitFor(() => expect(closeModel).toHaveBeenCalledOnce());
  m.unmount();

  const closeDoc = vi.fn();
  const d = render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'local' } }}>
      <TextLightbox filePath="/work/docs/spec.pdf" fileName="spec.pdf" onClose={closeDoc} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );
  await waitFor(() => expect(closeDoc).toHaveBeenCalledOnce());
  d.unmount();

  expect(getBucket('s').tabs).toMatchObject([
    { kind: 'media-preview', state: video },
    { kind: 'media-preview', state: { kind: 'audio', src: 'xdt-audio://local/?path=beat.wav', name: 'beat.wav' } },
    { kind: 'media-preview', state: { kind: 'model', src: 'cindy-media://blobs/cube.glb', name: 'cube.glb' } },
    { kind: 'file-browser', state: { selectedFilePath: 'docs/spec.pdf' } },
  ]);
});

it('retains modal preview for line-qualified text references even when preference is sidebar', async () => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const closeDoc = vi.fn();
  render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'local' } }}>
      <TextLightbox filePath="/work/src/app.ts" fileName="app.ts" initialLine={42} onClose={closeDoc} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );
  await waitFor(() => expect(document.querySelector('[data-text-lightbox-overlay]')).not.toBeNull());
  expect(closeDoc).not.toHaveBeenCalled();
  expect(getBucket('s').tabs).toEqual([]);
});

it('shows a one-time actionable toast to open preview settings on first manual sidebar open', async () => {
  const info = vi.spyOn(toast, 'info').mockReturnValue('tip');
  window.location.hash = '#/chat/s';

  const first = render(
    <ImageLightbox sessionId="s" src={image.src} filename={image.name} onClose={vi.fn()} />,
    { wrapper: Tooltip.Provider },
  );
  fireEvent.click(screen.getByRole('button', { name: sidebarLabel() }));
  await waitFor(() => expect(info).toHaveBeenCalledOnce());
  const [message, options] = info.mock.calls[0] as [string, { action?: { label: string; onClick: () => void } }];
  expect(message).toBe(i18n.t('chat.markdownRenderer.sidebarPreviewSettingHint'));
  expect(options.action?.label).toBe(i18n.t('chat.markdownRenderer.openPreviewSettings'));
  options.action?.onClick();
  expect(window.location.hash).toBe('#/settings?tab=personalization&section=settings.linkOpen.preview.label');
  first.unmount();

  render(
    <ImageLightbox sessionId="s" src="cindy-media://blobs/second.png" filename="second.png" onClose={vi.fn()} />,
    { wrapper: Tooltip.Provider },
  );
  fireEvent.click(screen.getByRole('button', { name: sidebarLabel() }));
  await waitFor(() => expect(getBucket('s').tabs).toHaveLength(2));
  expect(info).toHaveBeenCalledOnce();
});

const remoteClip = (name: string, scheme = 'xdt-file') => buildRemoteMediaUrl(
  { kind: 'device', deviceId: 'studio' }, `${scheme}://local/?path=${encodeURIComponent('/work/' + name)}`,
);

function stubRemoteFiles() {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const fileBrowser = {
    chatFetch: vi.fn(async (): Promise<unknown> => ({ ok: true, cachePath: '/cache/copy', stale: false, size: 1 })),
    chatCancel: vi.fn(async () => {}),
    onTransferProgress: () => () => {},
    onEvent: () => () => {},
  };
  vi.stubGlobal('electronAPI', { platform: 'darwin', fileBrowser });
  return fileBrowser;
}

it.each([
  ['video', 'clip.mp4', 'xdt-file'],
  ['audio', 'beat.wav', 'xdt-audio'],
])('streams a %s file from another computer straight into the sidebar', async (kind, name, scheme) => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const files = stubRemoteFiles();
  const close = vi.fn();
  render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'device', deviceId: 'studio' } }}>
      <FileLightbox filePath={'/work/' + name} onClose={close} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(getBucket('s').tabs).toMatchObject([{ kind: 'media-preview', state: { kind, name, src: remoteClip(name, scheme) } }]);
  expect(files.chatFetch).not.toHaveBeenCalled();
});

it.each(['error', 'timeout'])('downloads a sidebar video only after playback fails to start (%s)', async (reason) => {
  vi.useFakeTimers();
  try {
    const files = stubRemoteFiles();
    let finish: (value: unknown) => void = () => {};
    files.chatFetch.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const state = { kind: 'video' as const, src: remoteClip('clip.mp4'), name: 'clip.mp4' };
    const ctx = { workdir: '/work' } as TabKindHostContext;
    const tab = render(<MediaPreviewTabBody state={state} ctx={ctx} shellVisible={false} />);
    const player = () => tab.container.querySelector('video');
    expect(player()?.getAttribute('src')).toBe(state.src);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(files.chatFetch).not.toHaveBeenCalled();
    tab.rerender(<MediaPreviewTabBody state={state} ctx={ctx} />);
    if (reason === 'error') fireEvent.error(player()!);
    else act(() => void vi.advanceTimersByTime(8_000));
    expect(files.chatFetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      origin: { kind: 'device', deviceId: 'studio' }, workdir: '/work', absPath: '/work/clip.mp4',
    }));
    expect(player()).toBeNull();
    expect(tab.container.querySelector('[data-remote-file-waiting]')).not.toBeNull();
    await act(async () => finish({ ok: true, cachePath: '/cache/clip.mp4', stale: false, size: 1 }));
    expect(player()?.getAttribute('src')).toContain(encodeURIComponent('/cache/clip.mp4'));
    expect(files.chatCancel).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps a started sidebar video streaming, and cancels an unfinished download when the tab closes', () => {
  vi.useFakeTimers();
  try {
    const files = stubRemoteFiles();
    files.chatFetch.mockReturnValue(new Promise(() => {}));
    const state = { kind: 'video' as const, src: remoteClip('clip.mp4'), name: 'clip.mp4' };
    const ctx = { workdir: '/work' } as TabKindHostContext;
    const started = render(<MediaPreviewTabBody state={state} ctx={ctx} />);
    fireEvent.loadedData(started.container.querySelector('video')!);
    act(() => void vi.advanceTimersByTime(60_000));
    fireEvent.error(started.container.querySelector('video')!);
    expect(screen.getByRole('status').textContent).toContain(i18n.t('chat.media.videoUnavailable'));
    expect(files.chatFetch).not.toHaveBeenCalled();
    started.unmount();
    const blocked = render(<MediaPreviewTabBody state={state} ctx={ctx} />);
    fireEvent.error(blocked.container.querySelector('video')!);
    blocked.unmount();
    expect(files.chatCancel).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
