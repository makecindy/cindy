// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';

afterEach(cleanup);

const videoMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock('../ChatVideoView', () => ({
  ChatVideoView: ({
    src,
    filename,
    sessionId,
  }: {
    src: string;
    filename: string;
    variant: string;
    sessionId?: string;
  }) => {
    const [instance] = useState(() => ++videoMounts.count);
    const displaySrc = useRemoteMediaUrl(src, sessionId);
    return <video data-testid="markdown-video" data-src={displaySrc} data-instance={instance} aria-label={filename} />;
  },
}));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const REMOTE_SESSION_FILE = {
  sessionId: 's1',
  workingDir: '/remote/proj',
  origin: { kind: 'device', deviceId: 'dev-1' },
  localConfirmed: false,
} as const;
const sessionFile = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../ChatSessionFileContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ChatSessionFileContext')>()),
  useChatSessionFile: () => sessionFile.current ?? REMOTE_SESSION_FILE,
}));

import { parseRemoteMediaUrl } from '../../../../shared/remoteMediaUrl';
import { useRemoteMediaUrl } from '@/hooks/useRemoteMediaUrl';
import { _clearSmartResolveCache, toLocalFileUrl } from '@/lib/localPathResolver';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { _clearStreamingMediaKeys } from '../useWorkspaceMediaPath';

afterEach(() => {
  vi.restoreAllMocks();
  sessionFile.current = null;
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  _clearSmartResolveCache();
  _clearStreamingMediaKeys();
});

describe('MarkdownRenderer rich local media', () => {
  const richMedia = (kind: string, src: string) => '```cindy-ui\n' + JSON.stringify({
    version: 1, seq: 1, op: 'create', id: 'media', kind, props: { src },
  }) + '\n```';

  it.each([
    ['试听 100%20.mp3', 'C:/workspace/试听 100%20.mp3'],
    ['C:\\音乐\\主城 A.mp3', 'C:\\音乐\\主城 A.mp3'],
    ['file:///C:/music/a%2520.mp3', 'C:/music/a%20.mp3'],
    ['xdt-file://local/?path=C%3A%2Fmusic%2Fa.mp3', 'C:/music/a.mp3'],
  ])('routes local audio %s through xdt-audio', (src, expectedPath) => {
    const view = render(<MarkdownRenderer workingDir="C:/workspace" content={richMedia('audio', src)} renderRichAnswers />);
    const audio = view.container.querySelector('audio');
    expect(audio?.getAttribute('src')).toBe(`xdt-audio://local/?path=${encodeURIComponent(expectedPath)}`);
  });

  it.each(['xdt-audio://local/?path=%2Fmusic%2Fa.mp3', 'cindy-media://blobs/a.mp3', 'https://example.com/a.mp3'])('preserves playable audio URL %s', src => {
    const view = render(<MarkdownRenderer workingDir="/workspace" content={richMedia('audio', src)} renderRichAnswers />);
    expect(view.container.querySelector('audio')?.getAttribute('src')).toBe(src);
  });

  it('rewrites the corrected audio URL to its source device', () => {
    const view = render(<MarkdownRenderer workingDir="/remote/proj" currentSessionId="s1" content={richMedia('audio', '试听.mp3')} renderRichAnswers />);
    expect(parseRemoteMediaUrl(view.container.querySelector('audio')?.getAttribute('src') ?? '')).toEqual({
      origin: { kind: 'device', deviceId: 'dev-1' },
      origUrl: `xdt-audio://local/?path=${encodeURIComponent('/remote/proj/试听.mp3')}`,
    });
  });

  it('keeps local video on the streaming file protocol', () => {
    render(<MarkdownRenderer workingDir="/workspace" content={richMedia('video', 'clip.mp4')} renderRichAnswers />);
    expect(screen.getByTestId('markdown-video').getAttribute('data-src')).toBe('xdt-file://local/?path=%2Fworkspace%2Fclip.mp4');
  });

  it('does not expose privileged audio in untrusted previews', () => {
    const view = render(<MarkdownRenderer workingDir="/workspace" content={richMedia('audio', '/music/a.mp3')} renderRichAnswers allowPrivilegedLinks={false} />);
    expect(view.container.querySelector('audio')).toBeNull();
  });

  it('only renders public URLs resolved from rich media bindings in group replies', () => {
    const src = 'https://example.com/chart.png';
    const content = '```cindy-ui\n' + [
      { version: 1, seq: 1, op: 'create', id: 'items', kind: 'repeat', props: {
        as: 'item', items: [{ image: src, label: 'Web chart' }, { image: 'file:///private/chart.png', label: 'Private chart' }],
      } },
      { seq: 2, op: 'create', id: 'image', parent: 'items', kind: 'image', props: {
        src: { ref: 'item.image' }, alt: 'Chart',
      } },
    ].map(event => JSON.stringify(event)).join('\n') + '\n```';
    const view = render(<MarkdownRenderer workingDir="" content={content} renderRichAnswers allowPrivilegedLinks={false} />);
    expect([...view.container.querySelectorAll('img')].map(image => image.getAttribute('src'))).toEqual([src]);
  });
});

describe('MarkdownRenderer managed video targets', () => {
  it.each([
    'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp4',
    'xdt-video://lizi-art-media-videos/generated.webm',
  ])('routes managed video %s in Markdown image syntax to the video preview', (src) => {

    render(
      <MarkdownRenderer
        workingDir="C:\workspace"
        content={'![Seedance 雪景版 KV 动态预览](' + src + ')'}
      />,
    );

    const video = screen.getByTestId('markdown-video');
    expect(video.getAttribute('data-src')).toBe(src);
    expect(video.getAttribute('aria-label')).toBe('Seedance 雪景版 KV 动态预览');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('rewrites the video source through the remote media origin in device-link sessions', () => {
    render(
      <MarkdownRenderer
        workingDir="/remote/proj"
        currentSessionId="s1"
        content="![clip](xdt-video://local/generated.mp4)"
      />,
    );

    const video = screen.getByTestId('markdown-video');
    const rewritten = parseRemoteMediaUrl(video.getAttribute('data-src') ?? '');
    expect(rewritten).not.toBeNull();
    expect(rewritten?.origUrl).toBe('xdt-video://local/generated.mp4');
    expect(rewritten?.origin).toEqual({ kind: 'device', deviceId: 'dev-1' });
  });
});

describe('MarkdownRenderer workspace-relative media in local sessions', () => {
  const richNode = (kind: 'video' | 'audio' | 'image', src: string) => '```cindy-ui\n' + JSON.stringify({
    version: 1, seq: 1, op: 'create', id: 'm', kind, props: { src, alt: 'clip' },
  }) + '\n```';
  const richVideo = richNode('video', 'renders/out/clip.mp4');
  const mediaSrc = (container: HTMLElement) => {
    const el = container.querySelector('[data-testid="markdown-video"], img, audio');
    return el?.getAttribute('data-src') ?? el?.getAttribute('src') ?? null;
  };

  type Ownership = { origin: object; localConfirmed: boolean };
  const LOCAL: Ownership = { origin: { kind: 'local' }, localConfirmed: true };

  function mount(
    content: string,
    ownership: Ownership,
    batch: Record<string, unknown> | Promise<Record<string, unknown>>,
  ) {
    sessionFile.current = { sessionId: 's1', workingDir: '/task', ...ownership };
    const resolvePathBatch = vi.fn(async () => batch);
    (window as unknown as { electronAPI: unknown }).electronAPI = { resolvePathBatch };
    const renderWith = (title?: string, isStreaming = false) => (
      <MarkdownRenderer workingDir="/task" currentSessionId="s1" currentSessionTitle={title} isStreaming={isStreaming} renderRichAnswers content={content} />
    );
    const view = render(renderWith());
    return { view, renderWith, resolvePathBatch };
  }
  const unique = (href: string) => ({ [href]: { status: 'unique', candidates: [`/task/film/${href}`], kind: 'file' } });

  it.each([
    ['cindy-ui video', richVideo, 'renders/out/clip.mp4', toLocalFileUrl],
    ['Markdown image', '![sheet](work/sheet.jpg)', 'work/sheet.jpg', toLocalFileUrl],
    ['cindy-ui audio', richNode('audio', 'sfx/hit.wav'), 'sfx/hit.wav',
      (absPath: string) => toLocalFileUrl(absPath).replace(/^xdt-file:/, 'xdt-audio:')],
  ])('plays the unique workspace match for a %s whose joined path is missing', async (_label, content, href, toUrl) => {
    const { view } = mount(content, LOCAL, unique(href));
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toUrl(`/task/film/${href}`)));
  });

  it.each(['./renders/out/clip.mp4', 'renders//out/./clip.mp4', 'film/../renders/out/clip.mp4'])(
    'looks up %s by its normalized path',
    async (href) => {
      const { view, resolvePathBatch } = mount(richNode('video', href), LOCAL, unique('renders/out/clip.mp4'));
      await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4')));
      expect(resolvePathBatch).toHaveBeenCalledWith({ hrefs: ['renders/out/clip.mp4'], workingDir: '/task' });
    },
  );

  it.each(['renders\\out\\clip.mp4'])(
    'loads the found file when %s matches the joined path in another spelling',
    async (href) => {
      const direct = { 'renders/out/clip.mp4': { status: 'unique', candidates: ['/task/renders/out/clip.mp4'], kind: 'file' } };
      const { view } = mount(richNode('video', href), LOCAL, direct);
      await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/renders/out/clip.mp4')));
    },
  );

  it.each(['../clip.mp4', '\\renders\\out\\clip.mp4', '/renders/out/clip.mp4', 'C:\\renders\\out\\clip.mp4'])(
    'does not search for %s', async (href) => {
      const { resolvePathBatch } = mount(richNode('video', href), LOCAL, unique('renders/out/clip.mp4'));
      await act(async () => {});
      expect(resolvePathBatch).not.toHaveBeenCalled();
    },
  );

  it('does not load the joined path before the workspace answer arrives', async () => {
    let answer!: (batch: Record<string, unknown>) => void;
    const { view } = mount(richVideo, LOCAL, new Promise((resolve) => { answer = resolve; }));
    await act(async () => {});
    expect(mediaSrc(view.container)).toBeNull();

    await act(async () => answer(unique('renders/out/clip.mp4')));
    expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4'));
  });

  it('keeps a found file after the shared resolve cache drops it', async () => {
    const { view, renderWith, resolvePathBatch } = mount(richVideo, LOCAL, unique('renders/out/clip.mp4'));
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4')));

    _clearSmartResolveCache();
    view.rerender(renderWith('renamed task'));
    expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4'));
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);
  });

  it('does not look up a found file again on focus after the shared cache drops it', async () => {
    const { view, resolvePathBatch } = mount(richVideo, LOCAL, unique('renders/out/clip.mp4'));
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4')));

    _clearSmartResolveCache();
    later();
    resolvePathBatch.mockResolvedValue(missing);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await act(async () => {});
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);
    expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4'));
  });

  it('keeps the joined path when the workspace has no match', async () => {
    const { view } = mount(richVideo, LOCAL, { 'renders/out/clip.mp4': { status: 'none', candidates: [] } });
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/renders/out/clip.mp4')));
  });

  const missing = { 'renders/out/clip.mp4': { status: 'none', candidates: [] } };
  const later = () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 3_000);
  };
  it.each(['a later mount', 'the end of streaming', 'window focus'] as const)(
    'finds a file written after the first lookup on %s',
    async (boundary) => {
      const { view, renderWith, resolvePathBatch } = mount(richVideo, LOCAL, missing);
      if (boundary === 'the end of streaming') view.rerender(renderWith(undefined, true));
      await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/renders/out/clip.mp4')));

      later();
      resolvePathBatch.mockResolvedValue(unique('renders/out/clip.mp4'));
      if (boundary === 'a later mount') {
        view.unmount();
        const again = render(renderWith());
        await waitFor(() => expect(mediaSrc(again.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4')));
      } else {
        if (boundary === 'window focus') act(() => { window.dispatchEvent(new Event('focus')); });
        else view.rerender(renderWith(undefined, false));
        await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4')));
      }
      expect(resolvePathBatch).toHaveBeenLastCalledWith({ hrefs: ['renders/out/clip.mp4'], workingDir: '/task', revalidateNegative: true });
    },
  );

  it('finds a file written after the first lookup for a cindy-ui image when streaming ends', async () => {
    const image = richNode('image', 'renders/out/still.png');
    const { view, renderWith, resolvePathBatch } = mount(image, LOCAL, { 'renders/out/still.png': { status: 'none', candidates: [] } });
    view.rerender(renderWith(undefined, true));
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/renders/out/still.png')));

    later();
    resolvePathBatch.mockResolvedValue(unique('renders/out/still.png'));
    view.rerender(renderWith(undefined, false));
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/still.png')));
  });

  it('re-checks a Markdown image before a cindy-ui block when the whole reply finishes', async () => {
    const image = '![sheet](work/sheet.jpg)\n\n';
    const { view, resolvePathBatch } = mount(image, LOCAL, { 'work/sheet.jpg': { status: 'none', candidates: [] } });
    const reply = (content: string, isStreaming: boolean) => (
      <MarkdownRenderer workingDir="/task" currentSessionId="s1" isStreaming={isStreaming} renderRichAnswers content={content} />
    );
    view.rerender(reply(image + '```cindy-ui\n', true));
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/work/sheet.jpg')));

    later();
    resolvePathBatch.mockResolvedValue(unique('work/sheet.jpg'));
    view.rerender(reply(image + richNode('video', 'https://example.com/clip.mp4'), false));
    await waitFor(() => expect(view.container.querySelector('img')?.getAttribute('src')).toBe(toLocalFileUrl('/task/film/work/sheet.jpg')));
  });

  it('re-checks several missing media of one task in a single request', async () => {
    const hrefs = ['renders/out/a.mp4', 'renders/out/b.mp4'];
    const content = '```cindy-ui\n' + hrefs.map((src, i) => JSON.stringify({
      ...(i === 0 ? { version: 1 } : {}), seq: i + 1, op: 'create', id: `m${i}`, kind: 'video', props: { src, alt: 'clip' },
    })).join('\n') + '\n```';
    const sources = (container: HTMLElement) =>
      [...container.querySelectorAll('[data-testid="markdown-video"]')].map((el) => el.getAttribute('data-src'));
    const { view, resolvePathBatch } = mount(content, LOCAL, Object.fromEntries(hrefs.map((h) => [h, { status: 'none', candidates: [] }])));
    await waitFor(() => expect(sources(view.container)).toEqual(hrefs.map((h) => toLocalFileUrl(`/task/${h}`))));
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);

    later();
    resolvePathBatch.mockResolvedValue({ ...unique(hrefs[0]), ...unique(hrefs[1]) });
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(sources(view.container)).toEqual(hrefs.map((h) => toLocalFileUrl(`/task/film/${h}`))));
    expect(resolvePathBatch).toHaveBeenCalledTimes(2);
    expect(resolvePathBatch).toHaveBeenLastCalledWith({ hrefs, workingDir: '/task', revalidateNegative: true });
  });

  it.each(['window focus', 'the end of streaming'] as const)(
    'checks again after a lookup that was already running at %s',
    async (boundary) => {
      let answer!: (batch: Record<string, unknown>) => void;
      const { view, renderWith, resolvePathBatch } = mount(richVideo, LOCAL, new Promise((resolve) => { answer = resolve; }));
      if (boundary === 'the end of streaming') view.rerender(renderWith(undefined, true));
      await act(async () => {});
      expect(resolvePathBatch).toHaveBeenCalledTimes(1);

      later();
      if (boundary === 'window focus') act(() => { window.dispatchEvent(new Event('focus')); });
      else view.rerender(renderWith(undefined, false));
      resolvePathBatch.mockResolvedValue(unique('renders/out/clip.mp4'));
      await act(async () => answer(missing));

      await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4')));
      expect(resolvePathBatch).toHaveBeenCalledTimes(2);
      expect(resolvePathBatch).toHaveBeenLastCalledWith({ hrefs: ['renders/out/clip.mp4'], workingDir: '/task', revalidateNegative: true });
    },
  );

  it('checks again when the lookup and window focus share the same millisecond', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let answer!: (batch: Record<string, unknown>) => void;
    const { view, resolvePathBatch } = mount(richVideo, LOCAL, new Promise((resolve) => { answer = resolve; }));
    await act(async () => {});
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);

    act(() => { window.dispatchEvent(new Event('focus')); });
    resolvePathBatch.mockResolvedValue(unique('renders/out/clip.mp4'));
    await act(async () => answer(missing));

    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4')));
    expect(resolvePathBatch).toHaveBeenLastCalledWith({ hrefs: ['renders/out/clip.mp4'], workingDir: '/task', revalidateNegative: true });
  });

  it('reloads the player when a missing file appears at the joined path itself', async () => {
    const { view, resolvePathBatch } = mount(richVideo, LOCAL, missing);
    const player = () => view.container.querySelector('[data-testid="markdown-video"]');
    await waitFor(() => expect(player()?.getAttribute('data-src')).toBe(toLocalFileUrl('/task/renders/out/clip.mp4')));
    const before = player()?.getAttribute('data-instance');

    later();
    resolvePathBatch.mockResolvedValue({ 'renders/out/clip.mp4': { status: 'unique', candidates: ['/task/renders/out/clip.mp4'], kind: 'file' } });
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(player()?.getAttribute('data-instance')).not.toBe(before));
    expect(player()?.getAttribute('data-src')).toBe(toLocalFileUrl('/task/renders/out/clip.mp4'));
  });

  it('re-checks a Markdown image at the end of streaming across the remount that comes with it', async () => {
    const { view, renderWith, resolvePathBatch } = mount('![sheet](work/sheet.jpg)', LOCAL, { 'work/sheet.jpg': { status: 'none', candidates: [] } });
    view.rerender(renderWith(undefined, true));
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/work/sheet.jpg')));

    resolvePathBatch.mockResolvedValue(unique('work/sheet.jpg'));
    view.rerender(renderWith(undefined, false));
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/work/sheet.jpg')));
  });

  it('does not search again for a unique match', async () => {
    const { view, resolvePathBatch } = mount(richVideo, LOCAL, unique('renders/out/clip.mp4'));
    await waitFor(() => expect(mediaSrc(view.container)).toBe(toLocalFileUrl('/task/film/renders/out/clip.mp4')));
    later();
    act(() => { window.dispatchEvent(new Event('focus')); });
    await act(async () => {});
    expect(resolvePathBatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a remote session', { origin: { kind: 'device', deviceId: 'dev-1' }, localConfirmed: false }, 'renders/out/clip.mp4'],
    ['a session whose device ownership is not resolved yet', { origin: { kind: 'local' }, localConfirmed: false }, 'renders/out/clip.mp4'],
    ['a path containing %', LOCAL, 'renders/out/clip%20final.mp4'],
  ])('does not search the local disk for %s', async (_label, ownership, href) => {
    const { view, resolvePathBatch } = mount(richNode('video', href), ownership, {});
    await act(async () => {});
    const src = mediaSrc(view.container) ?? '';
    expect(parseRemoteMediaUrl(src)?.origUrl ?? src).toBe(toLocalFileUrl(`/task/${href}`));
    expect(resolvePathBatch).not.toHaveBeenCalled();
  });
});

describe('MarkdownRenderer file://host targets in device sessions', () => {
  const share = '\\\\nas\\share\\';
  const richNode = (kind: 'video' | 'audio', src: string) => '```cindy-ui\n' + JSON.stringify({
    version: 1, seq: 1, op: 'create', id: 'm', kind, props: { src, alt: 'clip' },
  }) + '\n```';
  const renderInDevice = (content: string) => {
    sessionFile.current = { ...REMOTE_SESSION_FILE, workingDir: 'C:\\proj' };
    return render(<MarkdownRenderer workingDir="C:\proj" currentSessionId="s1" renderRichAnswers content={content} />);
  };

  it.each(['file://nas/share/report.pdf', 'file:////nas/share/report.pdf'])('does not pre-check shared link %s and stats it on click', async (href) => {
    const chatStat = vi.fn(async () => ({ verdict: 'unknown' }));
    (window as unknown as { electronAPI: unknown }).electronAPI = { fileBrowser: { chatStat } };
    renderInDevice('[report](' + href + ') `file://nas/share/a.png`');
    await act(async () => {});
    expect(chatStat).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('link', { name: 'report' }));
    await waitFor(() => expect(chatStat).toHaveBeenCalledWith(expect.objectContaining({ absPath: `${share}report.pdf` })));
  });

  it.each([
    ['Markdown image', '![a](file://nas/share/a.png)', 'img', toLocalFileUrl(`${share}a.png`)],
    ['slash-share image', '![a](file:////nas/share/a.png)', 'img', toLocalFileUrl(`${share}a.png`)],
    ['slash-share video', richNode('video', 'file:////nas/share/clip.mp4'), '[data-testid="markdown-video"]', toLocalFileUrl(`${share}clip.mp4`)],
    ['cindy-ui video', richNode('video', 'file://nas/share/clip.mp4'), '[data-testid="markdown-video"]', toLocalFileUrl(`${share}clip.mp4`)],
    ['cindy-ui audio', richNode('audio', 'file://nas/share/a.mp3'), 'audio',
      toLocalFileUrl(`${share}a.mp3`).replace(/^xdt-file:/, 'xdt-audio:')],
  ])('does not route a file://host %s through the remote media fetch', (_label, content, selector, expected) => {
    const element = renderInDevice(content).container.querySelector(selector);
    expect(element?.getAttribute('data-src') ?? element?.getAttribute('src')).toBe(expected);
  });
});

describe('MarkdownRenderer allowlisted images', () => {
  it('renders only images the resolver maps and never loads remote or inline data images', () => {
    const resolved = 'data:image/png;base64,UEtH';
    const { container } = render(
      <MarkdownRenderer
        workingDir=""
        allowPrivilegedLinks={false}
        resolveImageSrc={(src) => (src === 'assets/shot.png' ? resolved : null)}
        content={'![ok](assets/shot.png) ![remote](https://tracker.example/p.png) ![inline](data:image/png;base64,AAAA)'}
      />,
    );
    expect([...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([resolved]);
  });
});

describe('MarkdownRenderer hostless media ownership', () => {
  const mediaKinds = [
    ['Markdown image', 'image', 'png'],
    ['rich image', 'image', 'png'],
    ['rich audio', 'audio', 'mp3'],
    ['rich video', 'video', 'mp4'],
  ] as const;
  const scenarios = (['xdt-image', 'xdt-file'] as const).flatMap(scheme =>
    mediaKinds.map(([label, kind, extension]) => [`${scheme} ${label}`, kind, extension, scheme] as const));
  const contentFor = (label: string, kind: string, extension: string, scheme: string, directory = '/tmp') => {
    const src = `${scheme}://${directory}/My%20Pictures/100%.${extension}`;
    return label.endsWith('Markdown image') ? `![image](<${src}>)` : '```cindy-ui\n' + JSON.stringify({
      version: 1, seq: 1, op: 'create', id: 'm', kind, props: { src },
    }) + '\n```';
  };
  const loadedSource = (container: HTMLElement) => {
    const media = container.querySelector('[data-testid="markdown-video"], img, audio');
    return media?.getAttribute('data-src') ?? media?.getAttribute('src') ?? null;
  };

  it.each(scenarios)('does not load %s locally while device identity is pending', (label, kind, extension, scheme) => {
    sessionFile.current = { sessionId: 's1', workingDir: '/task', origin: { kind: 'local' }, localConfirmed: false };
    const content = contentFor(label, kind, extension, scheme);
    const view = render(<MarkdownRenderer workingDir="/task" currentSessionId="s1" currentSessionTitle="pending" content={content} renderRichAnswers />);
    expect(loadedSource(view.container)).toBeNull();

    sessionFile.current = { ...REMOTE_SESSION_FILE, workingDir: '/task' };
    view.rerender(<MarkdownRenderer workingDir="/task" currentSessionId="s1" currentSessionTitle="device registered" content={content} renderRichAnswers />);
    expect(parseRemoteMediaUrl(loadedSource(view.container) ?? '')).toEqual({
      origin: { kind: 'device', deviceId: 'dev-1' },
      origUrl: `${kind === 'audio' ? 'xdt-audio' : 'xdt-file'}://local/?path=${encodeURIComponent(`/tmp/My%20Pictures/100%.${extension}`)}`,
    });
  });

  it.each(scenarios)('routes %s to the SSH host inside and outside its workdir', (label, kind, extension, scheme) => {
    const origin = { kind: 'ssh', remoteHostId: 'remote', workdir: '/task' } as const;
    sessionFile.current = { sessionId: 's1', workingDir: '/task', origin, localConfirmed: false };
    const view = render(
      <Tooltip.Provider>
        <MarkdownRenderer workingDir="/task" currentSessionId="s1" content={contentFor(label, kind, extension, scheme)} renderRichAnswers />
      </Tooltip.Provider>,
    );
    expect(parseRemoteMediaUrl(loadedSource(view.container) ?? '')).toEqual({
      origin,
      origUrl: `${kind === 'audio' ? 'xdt-audio' : 'xdt-file'}://local/?path=${encodeURIComponent(`/tmp/My%20Pictures/100%.${extension}`)}`,
    });
    view.rerender(
      <Tooltip.Provider>
        <MarkdownRenderer workingDir="/task" currentSessionId="s1" content={contentFor(label, kind, extension, scheme, '/task')} renderRichAnswers />
      </Tooltip.Provider>,
    );
    expect(parseRemoteMediaUrl(loadedSource(view.container) ?? '')).toEqual({
      origin,
      origUrl: `${kind === 'audio' ? 'xdt-audio' : 'xdt-file'}://local/?path=${encodeURIComponent(`/task/My%20Pictures/100%.${extension}`)}`,
    });
  });

  it.each(scenarios)('keeps confirmed-local %s and non-session previews working', (label, kind, extension, scheme) => {
    const expected = `${kind === 'audio' ? 'xdt-audio' : 'xdt-file'}://local/?path=${encodeURIComponent(`/tmp/My%20Pictures/100%.${extension}`)}`;
    const content = contentFor(label, kind, extension, scheme);
    sessionFile.current = { sessionId: 's1', workingDir: '/task', origin: { kind: 'local' }, localConfirmed: true };
    const view = render(<MarkdownRenderer workingDir="/task" currentSessionId="s1" content={content} renderRichAnswers />);
    expect(loadedSource(view.container)).toBe(expected);
    view.unmount();
    sessionFile.current = { sessionId: undefined, workingDir: '', origin: { kind: 'local' }, localConfirmed: false };
    const preview = render(<MarkdownRenderer workingDir="/task" content={content} renderRichAnswers />);
    expect(loadedSource(preview.container)).toBe(expected);
  });
});

describe('MarkdownRenderer direct audio ownership', () => {
  const audioUrl = (directory = '/tmp') => `xdt-audio://local/?path=${encodeURIComponent(`${directory}/100%.mp3`)}`;
  const contentFor = (entrance: string, src: string) => entrance === 'Markdown audio link'
    ? `[listen](${src})`
    : '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'a', kind: 'audio', props: { src } }) + '\n```';
  const audioSrc = (container: HTMLElement) => container.querySelector('audio')?.getAttribute('src') ?? null;
  const entrances = ['Markdown audio link', 'rich audio'];

  it.each(entrances)('blocks pending %s and recovers on device identity injection', entrance => {
    sessionFile.current = { sessionId: 's1', workingDir: '/task', origin: { kind: 'local' }, localConfirmed: false };
    const content = contentFor(entrance, audioUrl());
    const view = render(<MarkdownRenderer workingDir="/task" currentSessionId="s1" currentSessionTitle="pending" content={content} renderRichAnswers />);
    expect(audioSrc(view.container)).toBeNull();
    sessionFile.current = { ...REMOTE_SESSION_FILE, workingDir: '/task' };
    view.rerender(<MarkdownRenderer workingDir="/task" currentSessionId="s1" currentSessionTitle="device registered" content={content} renderRichAnswers />);
    expect(parseRemoteMediaUrl(audioSrc(view.container) ?? '')).toEqual({
      origin: { kind: 'device', deviceId: 'dev-1' }, origUrl: audioUrl(),
    });
  });

  it.each(entrances)('routes SSH %s audio to the same host inside and outside its workdir', entrance => {
    const origin = { kind: 'ssh', remoteHostId: 'remote', workdir: '/task' } as const;
    sessionFile.current = { sessionId: 's1', workingDir: '/task', origin, localConfirmed: false };
    const view = render(<MarkdownRenderer workingDir="/task" currentSessionId="s1" content={contentFor(entrance, audioUrl())} renderRichAnswers />);
    expect(parseRemoteMediaUrl(audioSrc(view.container) ?? '')).toEqual({ origin, origUrl: audioUrl() });
    view.rerender(<MarkdownRenderer workingDir="/task" currentSessionId="s1" content={contentFor(entrance, audioUrl('/task'))} renderRichAnswers />);
    expect(parseRemoteMediaUrl(audioSrc(view.container) ?? '')).toEqual({ origin, origUrl: audioUrl('/task') });
  });

  it.each(entrances)('keeps confirmed-local and non-session %s playable, but rejects untrusted previews', entrance => {
    const content = contentFor(entrance, audioUrl());
    sessionFile.current = { sessionId: 's1', workingDir: '/task', origin: { kind: 'local' }, localConfirmed: true };
    const view = render(<MarkdownRenderer workingDir="/task" currentSessionId="s1" content={content} renderRichAnswers />);
    expect(audioSrc(view.container)).toBe(audioUrl());
    view.unmount();
    sessionFile.current = { origin: { kind: 'local' }, localConfirmed: false };
    const preview = render(<MarkdownRenderer workingDir="/task" content={content} renderRichAnswers />);
    expect(audioSrc(preview.container)).toBe(audioUrl());
    preview.rerender(<MarkdownRenderer workingDir="/task" content={content} renderRichAnswers allowPrivilegedLinks={false} />);
    expect(audioSrc(preview.container)).toBeNull();
  });
});
