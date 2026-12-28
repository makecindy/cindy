// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../ImageLightbox', () => ({
  ImageLightbox: ({ src }: { src: string }) => <span data-testid="lightbox" data-src={src} />,
}));

import { NETWORK_FILE_KEY_PARAM } from '../../../../shared/networkPath';
import { parseRemoteMediaUrl, rewriteToRemoteMediaOrigin } from '../../../../shared/remoteMediaUrl';
import {
  _clearSmartResolveCache,
  normalizeMarkdownImageSrc,
  resolveLocalPathSmartCached,
  toLocalFileUrl,
} from '@/lib/localPathResolver';
import { resolveImageSrcToUrl } from '@/components/markdown/markdownImageLivePreview';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { GeneratedFilesCard, _clearLocalGeneratedFileStatCache } from '../GeneratedFilesCard';
import { MarkdownRenderer, QuestionReferenceText } from '../MarkdownRenderer';

const KEY = 'issued-key';
const LOCAL: SessionFileOrigin = { kind: 'local' };

function install(platform = 'win32') {
  const api = {
    platform,
    networkFileKey: platform === 'win32' ? KEY : '',
    resolvePathBatch: vi.fn(async (_params: { hrefs: string[] }) => ({})),
    resolvePath: vi.fn(async ({ href }: { href: string }) => ({ status: 'unique', candidates: [href], kind: 'file' })),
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

const rich = (kind: string, src: string) =>
  '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'm', kind, props: { src } }) + '\n```';
const loaded = (container: HTMLElement) =>
  [...container.querySelectorAll('img[src], audio[src], video[src], source[src]')].map((el) => el.getAttribute('src'));
const keyedUrl = (path: string, scheme = 'xdt-file') =>
  `${scheme}://local/?path=${encodeURIComponent(path)}&${NETWORK_FILE_KEY_PARAM}=${KEY}`;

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

afterEach(() => {
  cleanup();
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
    await waitFor(() => expect(api.resolvePath).toHaveBeenCalledWith({ href: path, workingDir: 'C:\\proj', refresh: true }));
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
  ])('keeps media with %s openable', async (_label, content, path) => {
    const api = install();
    const { container } = show(content);
    await act(async () => {});
    expect(loaded(container)).toEqual([]);
    expect(api.resolvePathBatch).not.toHaveBeenCalled();
    expect(api.resolvePath).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('link', { name: path }));
    await waitFor(() => expect(api.resolvePath).toHaveBeenCalledWith({ href: path, workingDir: 'C:\\proj', refresh: true }));
    if (path.endsWith('.png')) {
      expect((await screen.findByTestId('lightbox')).dataset.src).toBe(keyedUrl(path));
    }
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
