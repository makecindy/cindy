// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import {
  FileChangedBadge,
  FilePreviewLightboxProvider,
  useFilePreviewLightbox,
} from '@/components/chat/FilePreviewLightboxHost';
import { FileLightbox } from '@/components/chat/FileLightbox';
import { i18n } from '@/i18n';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';

vi.mock('@/features/cc-agent/workdir-browse/FileBodyView', () => ({
  FileBodyView: ({ content }: { content: { kind: string; content?: string } }) => (
    <pre data-testid="file-body">{content.kind === 'text' ? content.content : ''}</pre>
  ),
}));
vi.mock('@/components/markdown/PlaintextEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    PlaintextEditor: forwardRef(({ initialValue }: { initialValue: string }, ref) => {
      useImperativeHandle(ref, () => ({ scrollToLine: vi.fn(), search: { clear: vi.fn() } }));
      return <pre>{initialValue}</pre>;
    }),
  };
});
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => <div /> }));

const SESSION_ID = 'remote-session';
const WORKDIR = '/remote/workdir';
const REMOTE_FILE = '/remote/workdir/notes.txt';
const REMOTE_PDF = '/remote/workdir/report.pdf';
const CACHE_PATH = '/tmp/cindy-cache/notes.txt';

const chatFetch = vi.fn();
const readFile = vi.fn();
const openPath = vi.fn();
const canRevealChatFile = vi.fn();
const showItemInFolder = vi.fn();
const openCindyFile = vi.fn();
const inspectGhost = vi.fn();
const installGhost = vi.fn();
const stat = vi.fn(({ relPath }: { relPath: string }) => ({
  relPath,
  type: 'file',
  size: 42,
  mtimeMs: 1,
}));

let cachedContent = 'v1';
let sessionMessages: ChatMessage[] = [];
let notifyStore: (() => void) | null = null;

function Harness() {
  const [refreshToken, setRefreshToken] = useState(0);
  return (
    <ChatSessionFileProvider
      value={{
        sessionId: SESSION_ID,
        workingDir: WORKDIR,
        origin: { kind: 'device', deviceId: 'device-1' },
      }}
    >
      <FileLightbox
        filePath={REMOTE_FILE}
        onClose={() => {}}
        refreshToken={refreshToken}
        changedBadge={<FileChangedBadge onClick={() => setRefreshToken((token) => token + 1)} />}
      />
    </ChatSessionFileProvider>
  );
}

function OpenPreview({ filePath }: { filePath: string }) {
  const previewHost = useFilePreviewLightbox();
  useEffect(() => {
    previewHost?.open({ kind: 'document', sessionId: SESSION_ID, filePath });
  }, [previewHost, filePath]);
  return null;
}

function HostHarness() {
  return (
    <ChatSessionFileProvider
      value={{
        sessionId: SESSION_ID,
        workingDir: WORKDIR,
        origin: { kind: 'device', deviceId: 'device-1' },
      }}
    >
      <FilePreviewLightboxProvider>
        <OpenPreview filePath={REMOTE_PDF} />
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>
  );
}

function LocalPreview({ filePath }: { filePath: string }) {
  return (
    <FilePreviewLightboxProvider>
      <OpenPreview filePath={filePath} />
    </FilePreviewLightboxProvider>
  );
}

const editMessage: ChatMessage = {
  clientId: 'tool-edit',
  role: 'tool_use',
  content: '',
  toolUseId: 'tu-edit',
  toolName: 'Edit',
  toolInput: { file_path: REMOTE_PDF },
};

const editResult: ChatMessage = {
  clientId: 'tool-edit-result',
  role: 'tool_result',
  content: '',
  toolUseId: 'tu-edit',
  toolName: 'Edit',
};

beforeEach(() => {
  cachedContent = 'v1';
  sessionMessages = [];
  notifyStore = null;
  chatFetch.mockReset();
  chatFetch.mockResolvedValue({ ok: true, cachePath: CACHE_PATH, size: 2, stale: false });
  openPath.mockReset();
  canRevealChatFile.mockReset().mockResolvedValue(true);
  showItemInFolder.mockReset();
  showItemInFolder.mockResolvedValue({ success: true });
  openCindyFile.mockReset();
  inspectGhost.mockReset();
  installGhost.mockReset();
  readFile.mockReset();
  readFile.mockImplementation(async ({ relPath }: { relPath: string }) => ({
    ok: true,
    data: {
      content: cachedContent,
      relPath,
      size: cachedContent.length,
      mtimeMs: 1,
      truncated: false,
    },
  }));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      openPath,
      canRevealChatFile,
      showItemInFolder,
      cindyFiles: { open: openCindyFile },
      ghosts: {
        inspect: inspectGhost,
        install: installGhost,
        listSync: () => ({ ghosts: [] }),
      },
      fileBrowser: {
        chatFetch,
        readFile,
        stat,
        onEvent: () => () => {},
      },
    },
  });
  const original = makerChatStore.getSnapshot(SESSION_ID);
  vi.spyOn(makerChatStore, 'getSnapshot').mockImplementation(
    () => ({ ...original, messages: sessionMessages }) as typeof original,
  );
  vi.spyOn(makerChatStore, 'subscribe').mockImplementation((_sessionId, cb) => {
    notifyStore = cb;
    return () => {
      notifyStore = null;
    };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('closes the chat preview before installing a .cindy package in Cindy', async () => {
  readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  const deferred = Promise.withResolvers<{ type: 'plugin' }>();
  openCindyFile.mockReturnValue(deferred.promise);
  inspectGhost.mockResolvedValue({
    manifest: { id: 'eval-lab', name: 'Eval Lab' },
    packageSha256: 'c'.repeat(64),
  });
  installGhost.mockResolvedValue({ ghost: { manifest: { name: 'Eval Lab' } } });
  render(<LocalPreview filePath="/workdir/eval-lab-1.0.0.cindy" />);
  expect(await screen.findByText(i18n.t('cindyFiles.packageReadyHint'))).toBeTruthy();
  const installButton = screen.getByRole('button', {
    name: i18n.t('cindyFiles.installInCindy'),
  });

  await act(async () => fireEvent.click(installButton));

  expect(screen.queryByRole('dialog', { name: 'eval-lab-1.0.0.cindy' })).toBeNull();
  expect(openCindyFile).toHaveBeenCalledExactlyOnceWith('/workdir/eval-lab-1.0.0.cindy');
  expect(openPath).not.toHaveBeenCalled();
  await act(async () => deferred.resolve({ type: 'plugin' }));
  await waitFor(() => expect(installGhost).toHaveBeenCalledOnce());
});

it('closes the chat preview after the file opens successfully', async () => {
  readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  openPath.mockResolvedValue({ success: true });
  render(<LocalPreview filePath="/workdir/report.docx" />);
  const openButton = await screen.findByRole('button', {
    name: i18n.t('ccAgent.workdirBrowse.unrenderable.openInSystem'),
  });

  await act(async () => fireEvent.click(openButton));

  expect(openPath).toHaveBeenCalledWith('/workdir/report.docx');
  expect(screen.queryByRole('dialog', { name: 'report.docx' })).toBeNull();
});

it.each([
  { success: false, error: 'Open failed' },
  { success: false, failureKind: 'ipc_lifecycle' },
])('keeps the chat preview open when opening does not succeed (%j)', async (result) => {
  readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  openPath.mockResolvedValue(result);
  render(<LocalPreview filePath="/workdir/report.docx" />);
  const openButton = await screen.findByRole('button', {
    name: i18n.t('ccAgent.workdirBrowse.unrenderable.openInSystem'),
  });

  await act(async () => fireEvent.click(openButton));

  expect(openPath).toHaveBeenCalledWith('/workdir/report.docx');
  expect(screen.getByRole('dialog', { name: 'report.docx' })).toBeTruthy();
});

it('keeps a replacement preview open when the previous file finishes opening', async () => {
  readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  const opening = Promise.withResolvers<{ success: boolean }>();
  openPath.mockReturnValue(opening.promise);
  const label = i18n.t('ccAgent.workdirBrowse.unrenderable.openInSystem');
  const { rerender } = render(<LocalPreview filePath="/workdir/report.docx" />);
  fireEvent.click(await screen.findByRole('button', { name: label }));

  rerender(<LocalPreview filePath="/workdir/other.docx" />);
  await screen.findByRole('dialog', { name: 'other.docx' });
  await screen.findByRole('button', { name: label });
  await act(async () => opening.resolve({ success: true }));

  expect(openPath).toHaveBeenCalledWith('/workdir/report.docx');
  expect(screen.getByRole('dialog', { name: 'other.docx' })).toBeTruthy();
});

it('re-fetches the remote file when the preview is refreshed', async () => {
  render(<Harness />);
  await waitFor(() => expect(screen.getByTestId('file-body').textContent).toBe('v1'));
  expect(chatFetch).toHaveBeenCalledTimes(1);

  cachedContent = 'v2';
  fireEvent.click(screen.getByRole('button', { name: /文件已变更|File changed/ }));

  await waitFor(() => expect(screen.getByTestId('file-body').textContent).toBe('v2'));
  expect(chatFetch).toHaveBeenCalledTimes(2);
});

it('keeps the changed prompt and marks the copy as stale when the refetch only reaches a cached copy', async () => {
  render(<HostHarness />);
  await waitFor(() => expect(screen.getByTestId('file-body').textContent).toBe('v1'));

  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());

  cachedContent = 'v2';
  chatFetch.mockResolvedValue({ ok: true, cachePath: CACHE_PATH, size: 2, stale: true });
  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(screen.getByTestId('file-body').textContent).toBe('v2'));

  expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy();
  expect(screen.getByText(i18n.t('chat.remoteFile.staleBadge'))).toBeTruthy();
});

it('keeps the changed prompt when the refetch fails', async () => {
  render(<HostHarness />);
  await waitFor(() => expect(screen.getByTestId('file-body').textContent).toBe('v1'));

  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());

  chatFetch.mockResolvedValue({ ok: false, code: 'FETCH_FAILED' });
  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(screen.getByText(i18n.t('chat.remoteFile.staleBadge'))).toBeTruthy());

  expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy();
});

it('clears the changed prompt once a fresh copy is fetched', async () => {
  render(<HostHarness />);
  await waitFor(() => expect(screen.getByTestId('file-body').textContent).toBe('v1'));

  sessionMessages = [editMessage, editResult];
  act(() => notifyStore?.());
  await waitFor(() => expect(screen.getByText(i18n.t('chat.filePreview.changed'))).toBeTruthy());

  cachedContent = 'v2';
  fireEvent.click(screen.getByText(i18n.t('chat.filePreview.changed')));
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));

  await waitFor(() => expect(screen.queryByText(i18n.t('chat.filePreview.changed'))).toBeNull());
  expect(screen.getByTestId('file-body').textContent).toBe('v2');
});

async function openMoreMenuAndFindRevealItem(): Promise<HTMLElement> {
  fireEvent.pointerDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), {
    button: 0,
    ctrlKey: false,
  });
  return screen.findByRole('menuitem', { name: i18n.t('chat.lightbox.openInExplorer') });
}

it('allows revealing a local .dmg file in the file manager while keeping direct open blocked', async () => {
  readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  render(<LocalPreview filePath="/workdir/启动台+.dmg" />);
  await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'));

  expect(
    screen.queryByRole('button', {
      name: i18n.t('ccAgent.workdirBrowse.unrenderable.openInSystem'),
    }),
  ).toBeNull();

  const revealItem = await openMoreMenuAndFindRevealItem();
  expect(revealItem.getAttribute('aria-disabled')).not.toBe('true');
  expect(revealItem.hasAttribute('data-disabled')).toBe(false);

  await act(async () => fireEvent.click(revealItem));

  expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith({ filePath: '/workdir/启动台+.dmg' });
});

it.each(['remote-file-cache', 'chat-attachment-cache', 'remote-file-cache-old'])(
  'reveals an ordinary local archive in a directory named %s',
  async (directory) => {
    const filePath = `/private/tmp/work/${directory}/archive.zip`;
    readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
    render(<LocalPreview filePath={filePath} />);
    await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'));

    const revealItem = await openMoreMenuAndFindRevealItem();
    expect(revealItem.getAttribute('aria-disabled')).not.toBe('true');
    expect(revealItem.hasAttribute('data-disabled')).toBe(false);
    await act(async () => fireEvent.click(revealItem));

    expect(canRevealChatFile).toHaveBeenCalledExactlyOnceWith(filePath);
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith({ filePath });
    expect(openPath).not.toHaveBeenCalled();
  },
);

it.each([
  {
    label: 'downgraded .bin cache copy',
    filePath: '/cache/random.bin',
    managed: false,
  },
  {
    label: 'chat-attachment-cache copy',
    filePath: '/Users/a/Library/Application Support/Cindy/chat-attachment-cache/owner/installer.dmg',
    managed: true,
  },
  {
    label: 'remote-file-cache copy',
    filePath: '/Users/a/Library/Application Support/Cindy/remote-file-cache/hash-installer.dmg',
    managed: true,
  },
])('keeps open in file manager disabled for a local $label', async ({ filePath, managed }) => {
  readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  canRevealChatFile.mockResolvedValue(!managed);
  render(<FileLightbox filePath={filePath} fileName="启动台+.dmg" onClose={() => {}} />);
  await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'));

  const revealItem = await openMoreMenuAndFindRevealItem();
  expect(revealItem.getAttribute('aria-disabled')).toBe('true');
  expect(revealItem.hasAttribute('data-disabled')).toBe(true);

  await act(async () => fireEvent.click(revealItem));

  if (managed) expect(canRevealChatFile).toHaveBeenCalledExactlyOnceWith(filePath);
  else expect(canRevealChatFile).not.toHaveBeenCalled();
  expect(showItemInFolder).not.toHaveBeenCalled();
});

it.each(['replacement', 'refresh'])('invalidates the reveal check on preview %s', async (change) => {
  const original = '/private/tmp/work/remote-file-cache/archive.zip';
  const next = change === 'refresh' ? original : '/isolated/profile/remote-file-cache/archive.zip';
  const pending = Promise.withResolvers<boolean>();
  readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  canRevealChatFile.mockResolvedValueOnce(true).mockReturnValueOnce(pending.promise);
  const { rerender } = render(<FileLightbox filePath={original} onClose={() => {}} />);
  await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'));
  const revealItem = await openMoreMenuAndFindRevealItem();
  expect(revealItem.hasAttribute('data-disabled')).toBe(false);

  rerender(<FileLightbox filePath={next} refreshToken={change === 'refresh' ? 1 : 0} onClose={() => {}} />);
  await waitFor(() => expect(canRevealChatFile).toHaveBeenCalledTimes(2));
  expect(canRevealChatFile).toHaveBeenLastCalledWith(next);
  expect(revealItem.hasAttribute('data-disabled')).toBe(true);
  await act(async () => pending.resolve(false));
  await act(async () => fireEvent.click(revealItem));
  expect(showItemInFolder).not.toHaveBeenCalled();
});

it.each(['/remote/workdir/启动台+.dmg', '/remote/workdir/archive.zip'])(
  'keeps open in file manager disabled for remote file %s',
  async (remoteFilePath) => {
    readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
    chatFetch.mockResolvedValue({
      ok: true,
      cachePath: '/tmp/remote-file-cache/fetched-copy',
      size: 42,
      stale: false,
    });
    render(
      <ChatSessionFileProvider
        value={{
          sessionId: SESSION_ID,
          workingDir: WORKDIR,
          origin: { kind: 'device', deviceId: 'device-1' },
        }}
      >
        <FileLightbox filePath={remoteFilePath} onClose={() => {}} />
      </ChatSessionFileProvider>,
    );
    await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'));

    const revealItem = await openMoreMenuAndFindRevealItem();
    expect(revealItem.getAttribute('aria-disabled')).toBe('true');
    expect(revealItem.hasAttribute('data-disabled')).toBe(true);

    await act(async () => fireEvent.click(revealItem));

    expect(canRevealChatFile).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();
  },
);
