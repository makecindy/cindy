// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { GeneratedFilesCard } from '../GeneratedFilesCard';
import { collectGeneratedFiles } from '@/lib/generatedFiles';
import { saveChatAttachmentWithToasts } from '@/lib/chatAttachmentSave';
import { _clearRemotePathVerdictCache } from '@/lib/remoteFileOpen';
import { buildRemoteMediaUrl } from '../../../../shared/remoteMediaUrl';

vi.mock('@/lib/chatAttachmentSave', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/chatAttachmentSave')>()),
  saveChatAttachmentWithToasts: vi.fn(),
}));
vi.mock('../lazyPreviewLightboxes', () => ({
  TextLightbox: ({ filePath }: { filePath: string }) => <div role="dialog">{filePath}</div>,
}));
vi.mock('../useFileChipContextMenu', () => ({
  useFileChipContextMenu: () => ({ menu: null, onContextMenu: vi.fn(),
    onActivate: (_event: unknown, openDefault: () => void) => openDefault(),
  }),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  _clearRemotePathVerdictCache();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('remote generated files', () => {
  it('shows a command artifact after remote verification and never stats the controller filesystem', async () => {
    const chatStat = vi.fn().mockResolvedValue({ verdict: 'file' });
    const statPath = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        fileBrowser: { chatStat },
        fsBrowse: { statPath },
      },
    });
    render(
      <ChatSessionFileProvider
        value={{
          sessionId: 'remote-task',
          workingDir: '/remote',
          origin: { kind: 'device', deviceId: 'host' },
        }}
      >
        <GeneratedFilesCard
          files={[
            { path: '/remote/report.zip', name: 'report.zip', source: 'command', ready: true },
          ]}
          turnStartMs={200_000}
          turnEndMs={300_000}
          turnSealed
        />
      </ChatSessionFileProvider>,
    );
    await waitFor(() => expect(screen.getByText('report.zip')).toBeTruthy());
    expect(chatStat).toHaveBeenCalledWith({
      origin: { kind: 'device', deviceId: 'host' },
      workdir: '/remote',
      absPath: '/remote/report.zip',
      modifiedWindow: { startMs: 80_000, endMs: 300_000 },
    });
    expect(statPath).not.toHaveBeenCalled();
  });
  it('previews an SVG from another computer without loading the original', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { fileBrowser: { chatStat: vi.fn().mockResolvedValue({ verdict: 'file' }) }, fsBrowse: { statPath: vi.fn() } },
    });
    const origin = { kind: 'device', deviceId: 'host' } as const;
    render(
      <ChatSessionFileProvider value={{ sessionId: 'remote-bot', workingDir: '/remote', origin }}>
        <GeneratedFilesCard
          files={[{ path: '/remote/logo.svg', name: 'logo.svg', source: 'tool' }]}
          turnStartMs={200_000}
          turnEndMs={300_000}
          turnSealed
          botArtifacts
        />
      </ChatSessionFileProvider>,
    );
    const image = await screen.findByRole('img', { name: 'logo.svg' });
    expect(image.getAttribute('src')).toBe(
      `${buildRemoteMediaUrl(origin, 'xdt-file://local/?path=%2Fremote%2Flogo.svg')}?svg-preview=1`,
    );
  });
  it('keeps SSH tool artifacts without applying the Desktop clock to SSH command artifacts', async () => {
    const chatStat = vi.fn().mockResolvedValue({ verdict: 'file' });
    const statPath = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { fileBrowser: { chatStat }, fsBrowse: { statPath } },
    });
    render(
      <ChatSessionFileProvider
        value={{
          sessionId: 'ssh-task',
          workingDir: '/remote',
          origin: { kind: 'ssh', remoteHostId: 'host' },
        }}
      >
        <GeneratedFilesCard
          files={[
            { path: '/remote/report.zip', name: 'report.zip', source: 'command', ready: true },
            { path: '/remote/notes.txt', name: 'notes.txt', source: 'tool', ready: true },
          ]}
          turnStartMs={200_000}
          turnEndMs={300_000}
          turnSealed
        />
      </ChatSessionFileProvider>,
    );
    await waitFor(() => expect(screen.getByText('notes.txt')).toBeTruthy());
    expect(screen.queryByText('report.zip')).toBeNull();
    expect(chatStat).toHaveBeenCalledTimes(1);
    expect(chatStat).toHaveBeenCalledWith({
      origin: { kind: 'ssh', remoteHostId: 'host' },
      workdir: '/remote',
      absPath: '/remote/notes.txt',
    });
    expect(statPath).not.toHaveBeenCalled();
  });
});

const origin = { kind: 'device', deviceId: 'studio' } as const;
const remoteTask = { sessionId: 'remote', workingDir: '/project/worktree', origin };

it.each([
  { size: 66633489, detail: 'MP4 · 63.5 MB' },
  { size: 210 * 1024 ** 2, detail: 'MP4 · 210 MB' },
  { size: 8 * 1024 ** 3, detail: 'MP4 · 8 GB' },
])('shows a $detail delivery outside the project while other candidates are pending', async ({ size, detail }) => {
  let finish!: (result: { verdict: string }) => void;
  const chatStat = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { fileBrowser: { chatStat } } });
  const visibility = vi.fn();
  const files = collectGeneratedFiles([
    { role: 'tool_use', toolName: 'mcp__cindy__deliver_files', toolUseId: 'send', toolInput: {} },
    { role: 'tool_result', toolUseId: 'send', content: JSON.stringify({
      ok: true, xdt_delivered_files: [{ url: 'xdt-file://open?path=%2Fexports%2Ftrailer.mp4', title: 'Trailer', size }],
    }) },
  ], remoteTask.workingDir);
  render(
    <ChatSessionFileProvider value={remoteTask}>
      <GeneratedFilesCard files={[...files, { path: '/project/worktree/notes', name: 'notes', source: 'tool' }]}
        turnStartMs={null} turnEndMs={null} onVisibilityChange={visibility} />
    </ChatSessionFileProvider>,
  );
  expect(screen.getByText('Trailer')).toBeTruthy();
  expect(screen.getByText(detail)).toBeTruthy();
  await waitFor(() => expect(chatStat).toHaveBeenCalledTimes(1));
  expect(chatStat).toHaveBeenCalledWith(expect.objectContaining({ absPath: '/project/worktree/notes' }));
  await act(async () => finish({ verdict: 'unknown' }));
  expect(screen.queryByText('notes')).toBeNull();
  expect(visibility).toHaveBeenLastCalledWith(expect.any(String), true);
  fireEvent.click(screen.getByText('Trailer'));
  expect((await screen.findByRole('dialog')).textContent).toBe('/exports/trailer.mp4');
  const save = vi.mocked(saveChatAttachmentWithToasts).mockResolvedValueOnce('failed').mockResolvedValueOnce('saved');
  await act(async () => { fireEvent.click(screen.getByTitle('chat.media.saveAs')); });
  expect(save).toHaveBeenCalledWith(remoteTask, expect.objectContaining({ path: '/exports/trailer.mp4', name: 'trailer.mp4' }),
    undefined, expect.anything());
  await act(async () => { fireEvent.click(screen.getByTitle('chat.errorBanner.retry')); });
  expect(save).toHaveBeenCalledTimes(2);
  expect(screen.getByTitle('chat.media.saveAs')).toBeTruthy();
});

it('shows the cover of a delivered video and keeps the icon until or unless it loads', () => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { fileBrowser: { chatStat: vi.fn() } } });
  const video = { name: 'clip.mp4', path: '/exports/clip.mp4', source: 'tool' as const, delivered: true };
  const card = (value: Parameters<typeof ChatSessionFileProvider>[0]['value']) => (
    <ChatSessionFileProvider value={value}><GeneratedFilesCard files={[video]} turnStartMs={null} turnEndMs={null} /></ChatSessionFileProvider>
  );
  const { container, rerender } = render(card(remoteTask));
  const icon = () => container.querySelector('.lucide-file-play, .lucide-file-video, .lucide-file-video-camera');
  const play = () => container.querySelector('.lucide-play');
  const cover = container.querySelector('img')!;
  expect(cover.getAttribute('src')).toBe(
    buildRemoteMediaUrl(origin, 'xdt-file://local/?path=%2Fexports%2Fclip.mp4') + '?video-cover=1',
  );
  expect([!!icon(), !!play()]).toEqual([true, false]);
  fireEvent.load(cover);
  expect([!!icon(), !!play()]).toEqual([false, true]);
  fireEvent.error(cover);
  expect([!!icon(), !!play(), container.querySelector('img')]).toEqual([true, false, null]);
  rerender(card({ sessionId: 'ssh', workingDir: '/exports', origin: { kind: 'ssh', remoteHostId: 'host' } }));
  expect(container.querySelector('img')).toBeNull();
});

it.each([
  ['photo.png', '?preview=1024'],
  ['moving.gif', ''],
])('loads the small version of a delivered picture when one exists (%s)', (name, suffix) => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { fileBrowser: { chatStat: vi.fn() } } });
  const { container } = render(
    <ChatSessionFileProvider value={remoteTask}>
      <GeneratedFilesCard files={[{ name, path: `/exports/${name}`, source: 'tool', delivered: true }]} turnStartMs={null} turnEndMs={null} />
    </ChatSessionFileProvider>,
  );
  expect(container.querySelector('img')?.getAttribute('src')).toBe(
    buildRemoteMediaUrl(origin, `xdt-file://local/?path=%2Fexports%2F${name}`) + suffix,
  );
});

it('keeps a delivered batch visible without probing and folds it back to five rows', () => {
  const chatStat = vi.fn();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { fileBrowser: { chatStat } } });
  const files = Array.from({ length: 6 }, (_, i) => ({
    name: i + '.pdf', path: '/exports/' + i + '.pdf', source: 'tool' as const, delivered: true,
  }));
  render(
    <ChatSessionFileProvider value={remoteTask}>
      <GeneratedFilesCard files={files} turnStartMs={null} turnEndMs={null} botArtifacts />
    </ChatSessionFileProvider>,
  );
  expect(screen.getByText('4.pdf')).toBeTruthy();
  expect(screen.queryByText('5.pdf')).toBeNull();
  fireEvent.click(screen.getByText('chat.generatedFiles.showMore'));
  expect(screen.getByText('5.pdf')).toBeTruthy();
  fireEvent.click(screen.getByText('chat.generatedFiles.showLess'));
  expect(screen.queryByText('5.pdf')).toBeNull();
  expect(chatStat).not.toHaveBeenCalled();
});
