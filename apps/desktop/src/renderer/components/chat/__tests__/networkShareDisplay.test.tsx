// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../ImageLightbox', () => ({
  ImageLightbox: ({ src, sessionId }: { src: string; sessionId?: string }) => (
    <span data-testid="lightbox" data-src={src} data-session={sessionId} />
  ),
}));
vi.mock('../lazyPreviewLightboxes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lazyPreviewLightboxes')>()),
  TextLightbox: ({ filePath }: { filePath: string }) => (
    <span data-testid="file-preview" data-path={filePath} data-origin={useChatSessionFile().origin.kind} />
  ),
}));

import { EditorView } from '@codemirror/view';
import { NETWORK_FILE_KEY_PARAM } from '../../../../shared/networkPath';
import { parseRemoteMediaUrl, rewriteToRemoteMediaOrigin, type RemoteMediaOrigin } from '../../../../shared/remoteMediaUrl';
import {
  _clearSmartResolveCache,
  normalizeMarkdownImageSrc,
  resolveLocalPathSmartCached,
  toLocalFileUrl,
  withOpenedShareKey,
  withWorkingShareKey,
} from '@/lib/localPathResolver';
import { toast } from '@/lib/toast';
import { Tooltip } from '@/components/ui/tooltip';
import { MarkdownImageLightboxHost } from '@/components/markdown/MarkdownImageLightboxHost';
import {
  imageBaseDirFacet,
  imageRemoteOriginFacet,
  markdownImageDecorationField,
  resolveImageSrcToUrl,
} from '@/components/markdown/markdownImageLivePreview';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { MediaPreviewTabBody } from '@/features/right-sidebar/plugins/media-preview/MediaPreviewTabBody';
import type { TabKindHostContext } from '@/features/right-sidebar/types';
import { parseSidebarMediaPreview } from '../../../../shared/sidebarMediaPreview';
import { ChatSessionFileProvider, useChatSessionFile } from '../ChatSessionFileContext';
import type { ToolAudioTrack } from '../AgentActionRow';
import { ChatAudioCard } from '../ChatAudioCard';
import { ChatSoundEffectCard } from '../ChatSoundEffectCard';
import { GeneratedFilesCard, _clearLocalGeneratedFileStatCache } from '../GeneratedFilesCard';
import { MarkdownRenderer, QuestionReferenceText } from '../MarkdownRenderer';

const KEY = 'issued-key';
const LOCAL: SessionFileOrigin = { kind: 'local' };

function install(platform = 'win32') {
  const api = {
    platform,
    networkFileKey: platform === 'win32' ? KEY : '',
    resolvePathBatch: vi.fn(async (_params: { hrefs: string[] }) => ({})),
    resolvePath: vi.fn(async ({ href }: { href: string }) => ({ status: 'unique', candidates: [decodeURIComponent(href)], kind: 'file' })),
    fsBrowse: { statPath: vi.fn(async (path: string) => ({ kind: 'file', resolvedPath: path, birthtimeMs: 10, mtimeMs: 10 })) },
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = api;
  return api;
}

function show(content: string, workingDir = 'C:\\proj', origin: SessionFileOrigin = LOCAL) {
  return render(
    <ChatSessionFileProvider value={{ sessionId: 's1', workingDir, origin, localConfirmed: origin.kind === 'local' }}>
      <MarkdownRenderer workingDir={workingDir} currentSessionId="s1" renderRichAnswers content={content} />
    </ChatSessionFileProvider>,
  );
}

let editor: EditorView | null = null;

function showDocument(doc: string, baseDir = 'C:\\docs', remoteOrigin: RemoteMediaOrigin | null = null) {
  render(<MarkdownImageLightboxHost sessionId="s1" />);
  editor = new EditorView({
    doc,
    parent: document.body,
    extensions: [
      imageBaseDirFacet.of(baseDir), imageRemoteOriginFacet.of(remoteOrigin), markdownImageDecorationField,
    ],
  });
  return editor.dom;
}

const rich = (kind: string, src: string) =>
  '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'm', kind, props: { src } }) + '\n```';
const loaded = (container: HTMLElement) =>
  [...container.querySelectorAll('img[src], audio[src], video[src], source[src]')].map((el) => el.getAttribute('src'));
const keyedUrl = (path: string, scheme = 'xdt-file') =>
  `${scheme}://local/?path=${encodeURIComponent(path)}&${NETWORK_FILE_KEY_PARAM}=${KEY}`;

async function expectOpened(path: string) {
  if (/\.png$/.test(path)) {
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe(keyedUrl(path.replace(/\\/g, '/')));
  } else {
    expect((await screen.findByTestId('file-preview')).dataset.path).toBe(path);
  }
}

const MIXED_ADDRESSES = [
  ['xdt-file:////nas/share/a.png?path=C:/proj/safe.png', '//nas/share/a.png'],
  ['xdt-image:////nas/share/a.png?path=C:/proj/safe.png', '//nas/share/a.png'],
  ['xdt-file:///%2Fnas/share/a.png?path=C%3A%2Fproj%2Fsafe.png', '//nas/share/a.png'],
  ['xdt-file:////nas/share/a.png?v=1&path=C:/proj/safe.png#path=x', '//nas/share/a.png'],
  ['xdt-file:////nas/share/a.png?path=C:/proj/safe.png&network-key=guess', '//nas/share/a.png'],
  ['xdt-file:///C:/proj/safe.png?path=//nas/share/a.png', 'C:/proj/safe.png'],
  ['xdt-file:///?path=//nas/share/a.png', '//nas/share/a.png'],
  ['xdt-file://local/?path=C:/proj/safe.png&path=//nas/share/a.png', 'C:/proj/safe.png'],
  ['xdt-file://local/?path=//nas/share/a.png&path=C:/proj/safe.png', '//nas/share/a.png'],
  ['xdt-file://other/x.png?path=%2F%2Fnas%2Fshare%2Fa.png', '//nas/share/a.png'],
  ['xdt-file://local/?path=/\t/nas/share/a.png', '//nas/share/a.png'],
] as const;

const SPELLINGS = [
  '//nas/share/a.png',
  '\\\\nas\\share\\a.png',
  '/\\nas/share\\a.png',
  '\\/nas\\share/a.png',
  'file://nas/share/a.png',
  'file:////nas/share/a.png',
  'file:///%5C%5Cnas/share/a.png',
  '\\\\?\\UNC\\nas\\share\\a.png',
  '//./UNC/nas/share/a.png',
  '\\??\\UNC\\nas\\share\\a.png',
  '//na%73/share/a.png',
];

const DOCUMENT_PATHS: Record<string, string> = {
  'file:///%5C%5Cnas/share/a.png': '///nas/share/a.png',
  '\\\\?\\UNC\\nas\\share\\a.png': '//?/UNC/nas/share/a.png',
  '//./UNC/nas/share/a.png': '//./UNC/nas/share/a.png',
  '\\??\\UNC\\nas\\share\\a.png': '/??/UNC/nas/share/a.png',
};

afterEach(() => {
  editor?.destroy();
  editor = null;
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  _clearSmartResolveCache();
  _clearLocalGeneratedFileStatCache();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('messages that mention a Windows network share', () => {
  it.each([...SPELLINGS, '%5C%5Cnas%5Cshare%5Ca.png', '%2F%2Fnas%2Fshare%2Fa.png', '/%5Cnas/share/a.png'])(
    'does not ask main about the link %s', async (href) => {
      const api = install();
      await expect(resolveLocalPathSmartCached(href, 'C:\\proj')).resolves.toMatchObject({ status: 'none' });
      expect(api.resolvePathBatch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ...SPELLINGS,
    ...['//nas/share/a.png', '\\\\nas\\share\\a.png', '//?/UNC/nas/share/a.png'].flatMap((path) =>
      ['xdt-file', 'xdt-image', 'xdt-audio', 'xdt-video'].flatMap((scheme) => [
        `${scheme}://local/?path=${encodeURIComponent(path)}`,
        `${scheme}://local/?path=${encodeURIComponent(path)}&${NETWORK_FILE_KEY_PARAM}=guess`,
        `${scheme}:///${path}`,
      ])),
  ])('gives %s no loadable media address', (src) => {
    install();
    expect(normalizeMarkdownImageSrc(src, 'C:\\proj', true)).toBeUndefined();
  });

  it.each([
    ['image', '![a](//nas/share/a.png)', '//nas/share/a.png'],
    ['image URL', '![a](xdt-file://local/?path=//nas/share/a.png)', '//nas/share/a.png'],
    ['audio link', '[a](xdt-audio://local/?path=//nas/share/a.mp3)', '//nas/share/a.mp3'],
    ['rich image', rich('image', '//nas/share/a.png'), '//nas/share/a.png'],
    ['rich audio', rich('audio', '//nas/share/a.mp3'), '//nas/share/a.mp3'],
    ['rich video', rich('video', '//nas/share/a.mp4'), '//nas/share/a.mp4'],
    ['inline code', '`//nas/share/a.txt`', '//nas/share/a.txt'],
  ])('shows %s as a link and reads it only on click', async (_label, content, path) => {
    const api = install();
    const { container } = show(content);
    await act(async () => {});
    expect(loaded(container)).toEqual([]);
    expect(api.resolvePathBatch).not.toHaveBeenCalled();
    expect(api.resolvePath).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('link', { name: path }));
    if (path.endsWith('.txt')) {
      await waitFor(() => expect(api.resolvePath).toHaveBeenCalledWith({ href: path, workingDir: 'C:\\proj', refresh: true }));
    }
    await expectOpened(path);
  });

  it.each(MIXED_ADDRESSES)('does not load %s by itself', (src) => {
    install();
    expect(normalizeMarkdownImageSrc(src, 'C:\\proj', true)).toBeUndefined();
    expect(normalizeMarkdownImageSrc(src, 'C:\\proj', true, { kind: 'device', deviceId: 'dev-1' })).toBeUndefined();
    expect(resolveImageSrcToUrl(src, 'C:\\proj')).toBeNull();
  });

  it.each(MIXED_ADDRESSES.filter(([src]) => !src.includes('\t')))('shows %s as a link that opens the path it names', async (src, path) => {
    install();
    const { container } = show(rich('image', src));
    await act(async () => {});
    expect(loaded(container)).toEqual([]);
    expect(container.innerHTML).not.toContain(KEY);

    fireEvent.click(screen.getByRole('link', { name: path }));
    const opened = (await screen.findByTestId('lightbox')).dataset.src;
    expect(opened).toBe(path.startsWith('//') ? keyedUrl(path) : `xdt-file://local/?path=${encodeURIComponent(path)}`);
  });

  it('checks an address the browser cannot parse as a URL', () => {
    install();
    const NativeURL = URL;
    vi.stubGlobal('URL', class extends NativeURL {
      constructor(url: string, base?: string) {
        if (/^xdt-[a-z]+:\/\/\//.test(url)) throw new TypeError('Invalid URL');
        super(url, base);
      }
    });
    try {
      for (const scheme of ['xdt-file', 'xdt-image', 'xdt-audio']) {
        expect(normalizeMarkdownImageSrc(`${scheme}:///%2Fnas/share/a.png`, 'C:\\proj', true)).toBeUndefined();
        expect(normalizeMarkdownImageSrc(`${scheme}:///%2Fnas/share/a.png`, '//nas/share/task', true))
          .toBe(keyedUrl('//nas/share/a.png', scheme === 'xdt-audio' ? scheme : 'xdt-file'));
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('checks a local path after its parent segments are resolved', () => {
    install();
    expect(normalizeMarkdownImageSrc('/x/../??/UNC/nas/share/a.png', 'C:\\proj', true)).toBeUndefined();
    expect(resolveImageSrcToUrl('/x/../??/UNC/nas/share/a.png', 'C:\\proj')).toBeNull();
  });

  it('keeps the key out of a link until it is clicked', async () => {
    install();
    const { container } = show('[photo](xdt-file:////nas/share/a.png?path=C:/proj/safe.png)');
    await act(async () => {});
    expect(loaded(container)).toEqual([]);
    expect(container.innerHTML).not.toContain(KEY);
    fireEvent.click(screen.getByRole('link', { name: 'photo' }));
    await expectOpened('//nas/share/a.png');
  });

  it('issues no key for an address that also names another share', () => {
    install();
    for (const src of [
      'xdt-file:////nas/share/a.png?path=//nas2/share/b.png',
      'xdt-file://local/?path=//nas/share/a.png&path=//nas2/share/b.png',
      'xdt-audio://local/?path=//nas/share/a.mp3&path=//nas2/share/b.mp3',
    ]) {
      expect(normalizeMarkdownImageSrc(src, '//nas/share/task', true)).toBeUndefined();
    }
  });

  it('keeps a share path in a question openable without checking it first', async () => {
    const api = install();
    const path = '\\\\nas\\team\\共享目录';
    render(
      <ChatSessionFileProvider value={{ sessionId: 's1', workingDir: 'C:\\proj', origin: LOCAL, localConfirmed: true }}>
        <QuestionReferenceText text={`Use ${path} ?`} />
      </ChatSessionFileProvider>,
    );
    await act(async () => {});
    expect(api.resolvePathBatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('link', { name: path }));
    await waitFor(() => expect(api.resolvePath).toHaveBeenCalledTimes(1));
  });

  it('opens a clicked share image with the key issued to the app', async () => {
    install();
    show('![a](//nas/share/a.png)');
    fireEvent.click(screen.getByRole('link', { name: '//nas/share/a.png' }));
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe(keyedUrl('//nas/share/a.png'));
  });

  it.each([
    ['C:\\proj', '//nas/share/photo.png'],
    ['//nas/share/task', '//nas/share/photo.png'],
    ['C:\\proj', '\\\\nas\\share\\photo.png'],
  ])('with the task in %s, opens a clicked image URL for %s with the key', async (workingDir, path) => {
    install();
    const { container } = show(`[photo](xdt-file://local/?path=${encodeURIComponent(path)})`, workingDir);
    await act(async () => {});
    expect(loaded(container)).toEqual([]);
    expect(screen.queryByTestId('lightbox')).toBeNull();
    expect(container.innerHTML).not.toContain(KEY);

    fireEvent.click(screen.getByRole('link', { name: 'photo' }));
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe(keyedUrl('//nas/share/photo.png'));
  });

  it.each([
    ['a # in the name', '![a](//nas/share/plot#1.png)', '//nas/share/plot#1.png'],
    ['a device prefix', '![a](//?/UNC/nas/share/a.png)', '//?/UNC/nas/share/a.png'],
    ['a backtick and spaces', '![a](xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fmy%20%60plot%60%20%231.png)', '//nas/share/my `plot` #1.png'],
    ['a # in an audio file', '[a](xdt-audio://local/?path=%2F%2Fnas%2Fshare%2Ftake%231.mp3)', '//nas/share/take#1.mp3'],
    ['a # in a rich video', rich('video', '//nas/share/clip#1.mp4'), '//nas/share/clip#1.mp4'],
    ['a literal %20', '![a](xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fphoto%2520final.png)', '//nas/share/photo%20final.png'],
    ['a literal %20 in a plain path', '![a](<//nas/share/photo%20final.png>)', '//nas/share/photo%20final.png'],
    ['a literal %2F', '![a](xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fa%252Fb.png)', '//nas/share/a%2Fb.png'],
    ['a literal %25', '![a](xdt-file:////nas/share/100%2525.png)', '//nas/share/100%25.png'],
    ['a literal %20 in an audio file', '[a](xdt-audio://local/?path=%2F%2Fnas%2Fshare%2Ftake%25201.mp3)', '//nas/share/take%201.mp3'],
    ['a literal %20 in a rich video', rich('video', 'xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fclip%25201.mp4'), '//nas/share/clip%201.mp4'],
    ['a line-like ending', rich('image', '//nas/share/a.png:12'), '//nas/share/a.png:12'],
  ])('keeps media with %s openable', async (_label, content, path) => {
    const api = install();
    const { container } = show(content);
    await act(async () => {});
    expect(loaded(container)).toEqual([]);
    expect(api.resolvePathBatch).not.toHaveBeenCalled();
    expect(api.resolvePath).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('link', { name: path }));
    await expectOpened(path);
    expect(api.resolvePath).not.toHaveBeenCalled();
  });

  it('opens clicked generated files on another share with the key', async () => {
    install();
    render(
      <ChatSessionFileProvider value={{ sessionId: 's1', workingDir: 'C:/proj', origin: LOCAL, localConfirmed: true }}>
        <GeneratedFilesCard
          files={[{ path: '//nas/share/a#1.png', name: 'a#1.png', source: 'tool', delivered: true }]}
          turnStartMs={1}
          turnEndMs={20}
          turnSealed
        />
      </ChatSessionFileProvider>,
    );
    fireEvent.click(screen.getByText('a#1.png'));
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe(keyedUrl('//nas/share/a#1.png'));
  });

  it('loads media from the share that holds the task', async () => {
    const api = install();
    const { container } = show('![a](//NAS/Share/a.png) ![b](//nas/share2/b.png) [c](xdt-audio://local/?path=//nas/share/c.mp3)', '//nas/share/task');
    await act(async () => {});
    expect(loaded(container)).toEqual([keyedUrl('//NAS/Share/a.png'), keyedUrl('//nas/share/c.mp3', 'xdt-audio')]);
    await resolveLocalPathSmartCached('//nas/share/d.txt', '//nas/share/task');
    expect(api.resolvePathBatch).toHaveBeenCalledWith({ hrefs: ['//nas/share/d.txt'], workingDir: '//nas/share/task' });
  });

  it('does not trust the working directory of a remote task for a local share read', async () => {
    install();
    const { container } = show('![a](file://nas/share/a.png)', '//nas/share/task', { kind: 'device', deviceId: 'dev-1' });
    await act(async () => {});
    expect(loaded(container)).toEqual([]);
  });

  it.each<[string, SessionFileOrigin]>([
    ['another device', { kind: 'device', deviceId: 'dev-1' }],
    ['an SSH host', { kind: 'ssh', remoteHostId: 'host-1' }],
  ])('opens a file:// share from a task on %s on this computer', async (_label, origin) => {
    install();
    const { container } = show(
      `![a](file://nas/share/a.png)\n\n${rich('video', 'file://nas/share/b.mp4')}`, '//nas/share/task', origin,
    );
    await act(async () => {});
    expect(loaded(container)).toEqual([]);
    expect(container.innerHTML).not.toContain(KEY);

    fireEvent.click(screen.getByRole('link', { name: '\\\\nas\\share\\a.png' }));
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe(keyedUrl('//nas/share/a.png'));
    fireEvent.click(screen.getByRole('link', { name: '\\\\nas\\share\\b.mp4' }));
    const preview = await screen.findByTestId('file-preview');
    expect(preview.dataset).toMatchObject({ path: '\\\\nas\\share\\b.mp4', origin: 'local' });
  });

  it('opens a share path from a task on another device on that device', async () => {
    install();
    const { container } = show('![a](//nas/share/a.png)', 'C:\\proj', { kind: 'device', deviceId: 'dev-1' });
    await act(async () => {});
    expect(loaded(container)).toEqual([]);
    fireEvent.click(screen.getByRole('link', { name: '//nas/share/a.png' }));
    const opened = parseRemoteMediaUrl((await screen.findByTestId('lightbox')).dataset.src!);
    expect(opened).toEqual({
      origin: { kind: 'device', deviceId: 'dev-1' },
      origUrl: `xdt-file://local/?path=${encodeURIComponent('//nas/share/a.png')}`,
    });
  });

  it('saves sidebar media without the key and loads it with the current one', async () => {
    install();
    const src = toLocalFileUrl('//nas/share/a.png', '7');
    const saved = parseSidebarMediaPreview({ kind: 'image', src, name: 'a.png' });
    expect(saved?.src).toBe(`xdt-file://local/?path=${encodeURIComponent('//nas/share/a.png')}&v=7`);
    expect(JSON.stringify(parseSidebarMediaPreview({
      kind: 'model', src: toLocalFileUrl('//nas/share/a.glb'), poster: toLocalFileUrl('//nas/share/a.png'), name: 'a.glb',
    }))).not.toContain(NETWORK_FILE_KEY_PARAM);

    window.electronAPI.networkFileKey = 'next-launch-key';
    const { container } = render(<MediaPreviewTabBody state={saved} ctx={{} as TabKindHostContext} />);
    const current = toLocalFileUrl('//nas/share/a.png', '7');
    expect(current).toContain('next-launch-key');
    expect(loaded(container)).toEqual([current]);
    fireEvent.error(container.querySelector('img')!);
    fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.retry' }));
    expect(loaded(container)).toEqual([current]);
  });

  it.each([
    ['xdt-file:////nas/share/photo&network-key=blue.png', ''],
    [`xdt-file://local/?path=${encodeURIComponent('//nas/share/photo&network-key=blue.png')}`, `&network-key=${KEY}`],
    ['https://example.com/?a=1&network-key=blue', ''],
  ])('keeps %s when it is saved in the sidebar or sent to another device', (src, key) => {
    install();
    expect(parseSidebarMediaPreview({ kind: 'image', src: src + key, name: 'a.png' })?.src).toBe(src);
    const sent = rewriteToRemoteMediaOrigin(src + key, { kind: 'device', deviceId: 'dev-1' });
    expect(parseRemoteMediaUrl(sent)?.origUrl ?? sent).toBe(src);
  });

  it.each([
    [`?network-key=${KEY}&path=a`, '?path=a'],
    [`?path=a&network-key=${KEY}&v=7#t=5`, '?path=a&v=7#t=5'],
    [`?path=a&network%2Dkey=${KEY}&video-cover=1&network-key=old`, '?path=a&video-cover=1'],
  ])('saves and sends xdt-file://local/%s without the key', (query, expected) => {
    install();
    const src = `xdt-file://local/${query}`;
    expect(parseSidebarMediaPreview({ kind: 'image', src, name: 'a.png' })?.src).toBe(`xdt-file://local/${expected}`);
    const sent = rewriteToRemoteMediaOrigin(src, { kind: 'device', deviceId: 'dev-1' });
    expect(parseRemoteMediaUrl(sent)?.origUrl).toBe(`xdt-file://local/${expected}`);
  });

  it('restores the poster of a sidebar model with the current key', () => {
    install();
    const poster = `xdt-file://local/?path=${encodeURIComponent('//nas/share/a.png')}`;
    const { container } = render(
      <MediaPreviewTabBody
        state={{ kind: 'model', src: 'cindy-media://blobs/a.glb', poster, name: 'a.glb' }}
        ctx={{} as TabKindHostContext}
      />,
    );
    expect(loaded(container)).toEqual([keyedUrl('//nas/share/a.png')]);
  });

  it('keeps the key out of addresses sent to another device', () => {
    install();
    const url = rewriteToRemoteMediaOrigin(toLocalFileUrl('//nas/share/a.png'), { kind: 'device', deviceId: 'dev-1' });
    expect(parseRemoteMediaUrl(url)?.origUrl).toBe(`xdt-file://local/?path=${encodeURIComponent('//nas/share/a.png')}`);
  });

  it('does not load share images inside an opened document from elsewhere', () => {
    install();
    for (const src of ['//nas/share/a.png', '%2F%2Fnas/share/a.png', 'xdt-file://local/?path=//nas/share/a.png']) {
      expect(resolveImageSrcToUrl(src, 'C:\\docs')).toBeNull();
      expect(resolveImageSrcToUrl(src, '//nas/share/docs')).toBe(keyedUrl('//nas/share/a.png'));
    }
  });

  it.each<[string, string, (target: HTMLElement) => void]>([
    ['//nas/share/a.png', '//nas/share/a.png', (target) => fireEvent.click(target)],
    ['//nas/share/a%20b.png', '//nas/share/a b.png', (target) => fireEvent.keyDown(target, { key: 'Enter' })],
    ['file://nas/share/a%20b.png', '//nas/share/a b.png', (target) => fireEvent.keyDown(target, { key: ' ' })],
    ['xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fa%2520%26b.png', '//nas/share/a%20&b.png', (target) => fireEvent.click(target)],
    ...SPELLINGS.map((src): [string, string, (target: HTMLElement) => void] => [
      src, DOCUMENT_PATHS[src] ?? '//nas/share/a.png', (target) => fireEvent.click(target),
    ]),
  ])('shows the document image %s as a path that opens on activation', async (src, path, activate) => {
    const api = install();
    const dom = showDocument(`![photo](<${src}>)`);
    expect(loaded(dom)).toEqual([]);
    expect(dom.innerHTML).not.toContain(KEY);
    expect(dom.querySelector('.cm-md-image-error')).toBeNull();
    expect(screen.queryByTestId('lightbox')).toBeNull();

    const target = screen.getByRole('button');
    expect(target.tabIndex).toBe(0);
    act(() => activate(target));
    expect((await screen.findByTestId('lightbox')).dataset).toMatchObject({ src: keyedUrl(path), session: 's1' });
    expect(loaded(dom)).toEqual([]);
    expect(api.resolvePath).not.toHaveBeenCalled();
    expect(api.resolvePathBatch).not.toHaveBeenCalled();
  });

  it.each([['a.mp4', '&video-cover=1'], ['a.svg', '&svg-preview=1']])('opens %s in a document with its display option', async (name, option) => {
    install();
    const dom = showDocument(`![a](xdt-file://local/?path=${encodeURIComponent(`//nas/share/${name}`)}${option})`);
    expect(loaded(dom)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: `//nas/share/${name}` }));
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe(`${keyedUrl(`//nas/share/${name}`)}${option}`);
  });

  it('opens a document image whose path contains a number sign', async () => {
    install();
    showDocument('![a](<//nas/share/a#1.png>)');
    fireEvent.click(screen.getByRole('button', { name: '//nas/share/a#1.png' }));
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe(keyedUrl('//nas/share/a#1.png'));
  });

  it('opens a share image inside a document carousel without loading it first', async () => {
    install();
    const dom = showDocument('```carousel\n![a](C:/docs/a.png)\n<!-- slide -->\n![b](//nas/share/b.png)\n```');
    fireEvent.click(dom.querySelector('.cm-md-carousel-btn:last-child')!);
    expect(loaded(dom)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '//nas/share/b.png' }));
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe(keyedUrl('//nas/share/b.png'));
  });

  it('opens a share image in a document from another device on that device', async () => {
    install();
    const origin = { kind: 'device' as const, deviceId: 'dev-1' };
    const dom = showDocument('![a](//nas/share/a.png)', 'C:\\docs', origin);
    expect(loaded(dom)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '//nas/share/a.png' }));
    expect(parseRemoteMediaUrl((await screen.findByTestId('lightbox')).dataset.src!)).toEqual({
      origin, origUrl: `xdt-file://local/?path=${encodeURIComponent('//nas/share/a.png')}`,
    });
  });

  it('keeps the error card for document images that fail to load', () => {
    install();
    const dom = showDocument('![a](C:/docs/a.png)');
    fireEvent.error(dom.querySelector('img')!);
    expect(dom.querySelector('.cm-md-image-error-path')?.textContent).toBe('C:/docs/a.png');
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.click(dom.querySelector('.cm-md-image-item')!);
    expect(screen.queryByTestId('lightbox')).toBeNull();
  });

  it('does not check generated files on another share', async () => {
    const api = install();
    const file = (path: string) => ({ path, name: path.split('/').pop()!, source: 'command' as const });
    render(
      <ChatSessionFileProvider value={{ sessionId: 's1', workingDir: 'C:/proj', origin: LOCAL, localConfirmed: true }}>
        <GeneratedFilesCard files={[file('//nas/share/a.png'), file('C:/proj/b.pdf')]} turnStartMs={1} turnEndMs={20} turnSealed />
      </ChatSessionFileProvider>,
    );
    await screen.findByText('b.pdf');
    expect(api.fsBrowse.statPath.mock.calls).toEqual([['C:/proj/b.pdf']]);
  });

  it('lists delivered files from another share without a thumbnail or video cover', () => {
    install();
    const file = (path: string) => ({ path, name: path.split('/').pop()!, source: 'tool' as const, delivered: true });
    const { container } = render(
      <ChatSessionFileProvider value={{ sessionId: 's1', workingDir: '//nas/share/task', origin: LOCAL, localConfirmed: true }}>
        <GeneratedFilesCard
          files={['//nas/share/a.png', '//nas2/share/b.png', '//nas2/share/c.mp4'].map(file)}
          turnStartMs={1}
          turnEndMs={20}
          turnSealed
        />
      </ChatSessionFileProvider>,
    );
    expect(screen.getByText('c.mp4')).toBeTruthy();
    expect(loaded(container)).toEqual([keyedUrl('//nas/share/a.png')]);
  });

  it.each(['darwin', 'linux'])('treats //a/b as an ordinary local path on %s', async (platform) => {
    const api = install(platform);
    expect(normalizeMarkdownImageSrc('//a/b.png', '/proj', true)).toBe(`xdt-file://local/?path=${encodeURIComponent('//a/b.png')}`);
    await resolveLocalPathSmartCached('//a/b.txt', '/proj');
    expect(api.resolvePathBatch).toHaveBeenCalledWith({ hrefs: ['//a/b.txt'], workingDir: '/proj' });
  });
});

describe.each([
  ['share%20data', 'share data'],
  ['share%2Fdata', 'share/data'],
  ['share%5Cdata', 'share\\data'],
  ['share%25data', 'share%data'],
  ['share%2520data', 'share%20data'],
])('with the task on the share named %s', (share, decoded) => {
  const workingDir = `//nas/${share}/task`;
  const encoded = share.replaceAll('%', '%25');
  const xdt = (path: string) => `xdt-file://local/?path=${encodeURIComponent(path)}`;

  it('checks the files the task generated there and no others', async () => {
    const api = install();
    const file = (path: string) => ({ path, name: path.split('/').pop()!, source: 'command' as const });
    render(
      <ChatSessionFileProvider value={{ sessionId: 's1', workingDir, origin: LOCAL, localConfirmed: true }}>
        <GeneratedFilesCard
          files={[file(`//nas/${share}/a.pdf`), file(`//nas/${decoded}/b.pdf`), file(`//nas/${encoded}/c.pdf`), file(`  //nas/${decoded}/d.pdf`)]}
          turnStartMs={1}
          turnEndMs={20}
          turnSealed
        />
      </ChatSessionFileProvider>,
    );
    await screen.findByText('a.pdf');
    expect(api.fsBrowse.statPath.mock.calls).toEqual([[`//nas/${share}/a.pdf`]]);
    expect(screen.queryByText('b.pdf')).toBeNull();
  });

  it('shows thumbnails only for delivered files there', () => {
    install();
    const file = (path: string) => ({ path, name: path.split('/').pop()!, source: 'tool' as const, delivered: true });
    const { container } = render(
      <ChatSessionFileProvider value={{ sessionId: 's1', workingDir, origin: LOCAL, localConfirmed: true }}>
        <GeneratedFilesCard
          files={[share, decoded, encoded].map((name) => file(`//nas/${name}/a.png`))}
          turnStartMs={1}
          turnEndMs={20}
          turnSealed
        />
      </ChatSessionFileProvider>,
    );
    expect(loaded(container)).toEqual([keyedUrl(`//nas/${share}/a.png`)]);
  });

  it('checks message links by the path main reads', async () => {
    const api = install();
    const own = `//nas/${encoded}/a.txt`;
    const others = [`//nas/${share}/a.txt`, `//nas/${encoded.replaceAll('%', '%25')}/a.txt`, `file://nas/${share}/a.txt`, `file://nas/${encoded}/a.txt`];
    await Promise.all([own, ...others].map((href) => resolveLocalPathSmartCached(href, workingDir)));
    expect(api.resolvePathBatch.mock.calls.flatMap(([{ hrefs }]) => hrefs)).toEqual([own]);
  });

  it('checks document images by the path they load', () => {
    install();
    const own = keyedUrl(`//nas/${share}/a.png`);
    for (const src of [`//nas/${encoded}/a.png`, `file://nas/${encoded}/a.png`, xdt(`//nas/${share}/a.png`)]) {
      expect(resolveImageSrcToUrl(src, workingDir)).toBe(own);
    }
    for (const src of [`//nas/${share}/a.png`, `file://nas/${share}/a.png`, xdt(`//nas/${decoded}/a.png`), xdt(`//nas/${encoded}/a.png`)]) {
      expect(resolveImageSrcToUrl(src, workingDir)).toBeNull();
    }
  });

  it('checks message images by the path they load', () => {
    install();
    const own = keyedUrl(`//nas/${share}/a.png`);
    for (const src of [`//nas/${share}/a.png`, `file://nas/${encoded}/a.png`, xdt(`//nas/${share}/a.png`)]) {
      expect(normalizeMarkdownImageSrc(src, workingDir, true)).toBe(own);
    }
    for (const src of [`//nas/${decoded}/a.png`, `//nas/${encoded}/a.png`, `file://nas/${share}/a.png`, xdt(`//nas/${decoded}/a.png`)]) {
      expect(normalizeMarkdownImageSrc(src, workingDir, true)).toBeUndefined();
    }
  });

  it('opens a document image from another share at the path it names', async () => {
    install();
    const dom = showDocument(`![a](<//nas/${encoded}/a.png>)`);
    expect(loaded(dom)).toEqual([]);
    fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe(keyedUrl(`//nas/${share}/a.png`));
  });
});

describe('share checks for paths that are decoded before they are read', () => {
  it('never loads or asks about a share hidden by encoding', async () => {
    const api = install();
    const sources = [
      '%2F%2Fnas/share/a.png', '%5C%5Cnas%5Cshare%5Ca.png', '/%2Fnas/share/a.png', '/%5Cnas/share/a.png',
      '%5C%3F%3F%5CUNC%5Cnas%5Cshare%5Ca.png', 'file:///%2Fnas/share/a.png', 'file:%2F%2Fnas/share/a.png', 'file%3A//nas/share/a.png',
    ];
    for (const src of sources) {
      expect(resolveImageSrcToUrl(src, 'C:\\docs')).toBeNull();
      expect(resolveImageSrcToUrl(src, 'C:\\docs', { kind: 'device', deviceId: 'dev-1' })).toBeNull();
    }
    const links = sources.filter((src) => !/^file(?::%|%)/.test(src));
    await Promise.all(links.map((href) => resolveLocalPathSmartCached(href, 'C:\\proj')));
    expect(api.resolvePathBatch).not.toHaveBeenCalled();
  });

  it('does not ask about a relative link that leaves the share of the task', async () => {
    const api = install();
    for (const href of ['../../nas2/share/a.txt', '%2E%2E/%2E%2E/nas2/share/a.txt']) {
      await resolveLocalPathSmartCached(href, '\\\\?\\UNC\\nas\\share');
    }
    expect(api.resolvePathBatch).not.toHaveBeenCalled();
  });
});

describe('media addresses that carry display options', () => {
  const share = (path: string, rest = '') => `xdt-file://local/?path=${encodeURIComponent(path)}${rest}`;
  const key = `&${NETWORK_FILE_KEY_PARAM}=${KEY}`;

  it.each(['&video-cover=1', '&svg-preview=1', '&v=7&video-cover=1', '&note=a%26b%3Dc', '&v=7#t=5'])(
    'keeps %s when the key is added', (rest) => {
      install();
      const url = share('//nas/share/a.mp4', rest);
      const keyed = share('//nas/share/a.mp4', `${key}${rest}`);
      expect(withWorkingShareKey(url, '//nas/share/docs')).toBe(keyed);
      expect(resolveImageSrcToUrl(url, '//nas/share/docs')).toBe(keyed);
      expect(normalizeMarkdownImageSrc(url, '//nas/share/docs', true)).toBe(keyed);
      expect(withOpenedShareKey(url)).toBe(keyed);
      expect(withOpenedShareKey(keyed)).toBe(keyed);
      expect(resolveImageSrcToUrl(url, 'C:\\docs')).toBeNull();
    },
  );

  it.each(['&network-key=old&video-cover=1', '&video-cover=1&network-key=old', '&network%2Dkey=old&video-cover=1&network-key=older'])(
    'replaces the earlier key in %s', (rest) => {
      install();
      expect(withOpenedShareKey(share('//nas/share/a.mp4', rest))).toBe(share('//nas/share/a.mp4', `${key}&video-cover=1`));
    },
  );

  it('keeps display options when a path is moved into the query', () => {
    install();
    expect(normalizeMarkdownImageSrc('xdt-file:///C:/proj/a.mp4?video-cover=1&v=7&network-key=guess', 'C:\\proj', true))
      .toBe(share('C:/proj/a.mp4', '&video-cover=1&v=7'));
    expect(normalizeMarkdownImageSrc('xdt-file:////nas/share/a.svg?svg-preview=1', '//nas/share/docs', true))
      .toBe(share('//nas/share/a.svg', `${key}&svg-preview=1`));
  });

  it('gives an address with more than one path no key', () => {
    install();
    const url = share('//nas/share/a.png', `&path=${encodeURIComponent('//nas/share/b.png')}&video-cover=1`);
    expect(withWorkingShareKey(url, '//nas/share/docs')).toBe(url);
    expect(withOpenedShareKey(url)).toBe(url);
  });
});

describe.each([['audio', ChatAudioCard], ['sound effect', ChatSoundEffectCard]] as const)('the %s card for a tool result', (_kind, Card) => {
  const source = (path: string) => `xdt-audio://local/?path=${encodeURIComponent(path)}`;

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  });

  function showCard(audioUrl: string, workingDir = 'C:\\proj', origin: SessionFileOrigin = LOCAL) {
    const track: ToolAudioTrack = { kind: 'music', audioUrl, title: 'Song', tags: '', lyrics: '', durationSeconds: 30 };
    const { container } = render(
      <ChatSessionFileProvider value={{ sessionId: 's1', workingDir, origin, localConfirmed: origin.kind === 'local' }}>
        <Card track={track} sessionId="s1" />
      </ChatSessionFileProvider>,
      { wrapper: Tooltip.Provider },
    );
    const audio = container.querySelector('audio')!;
    const played: Array<string | null> = [];
    const play = vi.spyOn(audio, 'play').mockImplementation(async () => { played.push(audio.getAttribute('src')); });
    const pause = vi.spyOn(audio, 'pause').mockImplementation(() => {});
    return { container, audio, play, pause, played };
  }
  const clickPlay = () => fireEvent.click(screen.getByRole('button', { name: 'chat.media.audioPlay' }));

  it('reads a share only when the user plays it', () => {
    install();
    const { container, audio, played } = showCard(source('//nas/share/a.mp3'));
    fireEvent.pointerEnter(container.firstElementChild!);
    fireEvent.mouseOver(container.firstElementChild!);
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowRight' });
    expect(audio.hasAttribute('src')).toBe(false);
    expect(container.innerHTML).not.toContain(KEY);
    clickPlay();
    expect(played).toEqual([keyedUrl('//nas/share/a.mp3', 'xdt-audio')]);
    act(() => { audio.dispatchEvent(new Event('playing')); });
    fireEvent.click(screen.getByRole('button', { name: 'chat.media.audioPause' }));
    clickPlay();
    expect(played).toHaveLength(2);
    expect(audio.getAttribute('src')).toBe(played[0]);
  });

  it('asks another device for its share only when the user plays it', () => {
    install('darwin');
    const origin = { kind: 'device' as const, deviceId: 'dev-1' };
    const { audio, played } = showCard(source('//nas/share/a.mp3'), 'C:\\proj', origin);
    expect(audio.hasAttribute('src')).toBe(false);
    clickPlay();
    expect(parseRemoteMediaUrl(played[0]!)).toEqual({ origin, origUrl: source('//nas/share/a.mp3') });
  });

  it('loads other audio right away', () => {
    install();
    expect(showCard(source('C:/proj/a.mp3')).audio.getAttribute('src')).toBe(source('C:/proj/a.mp3'));
    cleanup();
    expect(showCard(source('//nas/share/a.mp3'), '//nas/share/task').audio.getAttribute('src'))
      .toBe(keyedUrl('//nas/share/a.mp3', 'xdt-audio'));
  });

  it('says so when playback fails and can be tried again with the share still allowed', async () => {
    install();
    const error = vi.spyOn(toast, 'error').mockReturnValue('error');
    const { audio, play, played } = showCard(source('//nas/share/a.mp3'));
    play.mockRejectedValueOnce(new DOMException('no source', 'NotSupportedError'));
    clickPlay();
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('chat.media.audioLoadFailed'));
    expect(error).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'attachmentPreview.retry' }));
    expect(play).toHaveBeenCalledTimes(2);
    expect(played).toHaveLength(1);
    expect(audio.getAttribute('src')?.startsWith(`${keyedUrl('//nas/share/a.mp3', 'xdt-audio')}#reload-`)).toBe(true);
  });
});

describe('share root', () => {
  const workingDir = '//nas/share/task';

  it('leaves image URLs above the share root unloaded', () => {
    const api = install();
    for (const src of [
      'xdt-file://local/?path=//nas/share/../../nas2/share/a.png',
      'xdt-file://local/?path=//nas/share/%2e%2e/a.png',
      'xdt-file:////nas/share/task/..%5C../a.png',
      'file://nas/share/%2e%2e/a.png',
      '//?/UNC/nas/share/task/../a.png',
    ]) {
      expect(normalizeMarkdownImageSrc(src, workingDir, true), src).toBeUndefined();
      expect(resolveImageSrcToUrl(src, workingDir), src).toBeNull();
    }
    expect(api.resolvePathBatch).not.toHaveBeenCalled();
    expect(api.fsBrowse.statPath).not.toHaveBeenCalled();
  });

  it('skips generated file checks above the share root', async () => {
    const api = install();
    const files = ['//nas/share/../a.pdf', '\\\\nas\\share\\..\\b.pdf', '//nas/share/task\\../..\\c.pdf', '//nas/share/task/../ok.pdf']
      .map((path) => ({ path, name: path.split(/[\\/]/).pop()!, source: 'command' as const }));
    render(
      <ChatSessionFileProvider value={{ sessionId: 's1', workingDir, origin: LOCAL, localConfirmed: true }}>
        <GeneratedFilesCard files={files} turnStartMs={1} turnEndMs={20} turnSealed />
      </ChatSessionFileProvider>,
    );
    await screen.findByText('ok.pdf');
    expect(api.fsBrowse.statPath.mock.calls).toEqual([['//nas/share/task/../ok.pdf']]);
  });

  it('keeps relative images on the share root', () => {
    install();
    const expected = keyedUrl('//nas/share/img/a.png');
    expect(normalizeMarkdownImageSrc('../img/a.png', workingDir, true)).toBe(expected);
    expect(resolveImageSrcToUrl('../img/a.png', workingDir)).toBe(expected);
  });
});
