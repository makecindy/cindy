// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  translation: { t: (key: string) => key, i18n: { language: 'en' } },
  forkAtMessage: vi.fn(),
  getSessionDeviceId: vi.fn<(sessionId: string) => string | undefined>(),
  navigate: vi.fn(),
  cleanupStaged: vi.fn(async () => undefined),
  cleanupCached: vi.fn(async () => undefined),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useNavigate: () => mocks.navigate,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTranslation: () => mocks.translation,
}));
vi.mock('@/hooks/useStableTranslation', () => ({ useStableTranslation: () => mocks.translation }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
  useInstalledGhostByInstance: () => undefined,
}));
vi.mock('@/lib/sessionService', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  forkAtMessage: mocks.forkAtMessage,
  getForkCapabilities: async () => ({}),
}));
vi.mock('@/features/device-link/remoteProjectsStore', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSessionDeviceId: mocks.getSessionDeviceId,
}));
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions: async () => undefined,
}));

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { useAttachments } from '@/hooks/useAttachments';
import { getDraft } from '@/lib/composerDraftStore';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';

const url = 'xdt-image://source-session/shot.png';
const image = { url, mimeType: 'image/png', originalName: 'shot.png' };
const file = { name: 'deploy.bin', path: '/work/deploy.bin' };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('electronAPI', {
    ghosts: { listSync: () => ({ ghosts: [] }) },
    cleanupStagedChatAttachments: mocks.cleanupStaged,
    cleanupCachedImages: mocks.cleanupCached,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function message(props: Partial<Parameters<typeof UserMessage>[0]>, remoteDeviceId?: string) {
  return (
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <ChatSessionFileProvider
            value={{
              sessionId: 'source-session',
              workingDir: '/work',
              origin: remoteDeviceId
                ? { kind: 'device', deviceId: remoteDeviceId }
                : LOCAL_FILE_ORIGIN,
              localConfirmed: !remoteDeviceId,
            }}
          >
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content=""
              workingDir="/work"
              sessionId="source-session"
              messageClientId="msg-2"
              isFirstUserMessage={false}
              {...props}
            />
          </ChatSessionFileProvider>
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>
  );
}

async function confirmFork() {
  fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.fork' }));
  const confirm = await screen.findByRole('button', { name: 'chat.messageActionBar.forkConfirm' });
  await act(async () => {
    fireEvent.click(confirm);
  });
}

async function fork(
  forkedId: string,
  props: Partial<Parameters<typeof UserMessage>[0]>,
  remoteDeviceId?: string,
) {
  mocks.forkAtMessage.mockResolvedValueOnce({ id: forkedId });
  mocks.getSessionDeviceId.mockReturnValue(remoteDeviceId);
  render(message(props, remoteDeviceId));
  await confirmFork();
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith(`/cc-agent/${forkedId}`));
  return getDraft(forkedId);
}

const annotated = {
  ...image,
  annotationSourceUrl: 'cindy-media://blobs/original.png',
  annotationStrokes: [{ points: [{ x: 0.5, y: 0.5 }] }],
};

function stubSourceImage(answer: 'missing' | 'never') {
  vi.stubGlobal(
    'Image',
    class {
      onerror: (() => void) | null = null;
      set src(_url: string) {
        if (answer === 'missing') queueMicrotask(() => this.onerror?.());
      }
    },
  );
}

it('carries the text plus image and file attachments, marked as shared with the source', async () => {
  const draft = await fork('forked-text', {
    content: 'Analyze these',
    images: [image],
    files: [file],
  });

  expect(JSON.stringify(draft?.text)).toContain('Analyze these');
  expect(draft?.attachments).toMatchObject([
    { category: 'image', name: 'shot.png', url: image.url, cacheUrlShared: true },
    { name: 'deploy.bin', path: file.path, stagedPathShared: true },
  ]);
});

it('saves an attachment-only draft, and removing those attachments keeps the originals', async () => {
  const draft = await fork('forked-only', { images: [image], files: [file] });

  expect(draft?.text).toBeNull();
  expect(draft?.attachments.map((att) => att.name)).toEqual(['shot.png', 'deploy.bin']);

  const hook = renderHook(() => useAttachments('forked-only'));
  await waitFor(() => expect(hook.result.current.attachments).toHaveLength(2));
  await act(async () => {
    for (const att of hook.result.current.attachments) hook.result.current.removeFile(att.id);
  });
  expect(getDraft('forked-only')?.attachments ?? []).toEqual([]);
  expect(mocks.cleanupStaged).not.toHaveBeenCalled();
  expect(mocks.cleanupCached).not.toHaveBeenCalled();
});

it('falls back to the burned image when the annotation source is gone', async () => {
  stubSourceImage('missing');
  const draft = await fork('forked-annotated', {
    content: 'Source image was deleted',
    images: [annotated],
  });

  expect(draft?.attachments).toMatchObject([{ url: image.url, baseAnnotated: true }]);
  expect(draft?.attachments[0]?.annotationStrokes).toBeUndefined();
  expect(draft?.attachments[0]?.annotationSourceUrl).toBeUndefined();
});

it('does not hold the fork while the annotation source probe is unanswered', async () => {
  stubSourceImage('never');
  const draft = await fork('forked-probing', { content: 'Confirm at once', images: [annotated] });

  expect(draft?.attachments).toMatchObject([{ url: annotated.annotationSourceUrl }]);
});

it('keeps the attachments of the click when the message changes mid-fork', async () => {
  let finish!: (session: { id: string }) => void;
  mocks.forkAtMessage.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  const view = render(message({ images: [image], files: [file] }));
  await confirmFork();
  view.rerender(message({ images: [], files: [{ name: 'later.bin', path: '/work/later.bin' }] }));
  await act(async () => finish({ id: 'forked-inflight' }));

  await waitFor(() => expect(getDraft('forked-inflight')).toBeDefined());
  const names = getDraft('forked-inflight')?.attachments.map((att) => att.name);
  expect(names).toEqual(['shot.png', 'deploy.bin']);
});

it('does not carry attachments of a remote computer into the fork draft', async () => {
  const attachments = { images: [image], files: [file] };
  const textDraft = await fork(
    'forked-remote-text',
    { content: 'Inspect these', ...attachments },
    'remote-pc',
  );
  expect(JSON.stringify(textDraft?.text)).toContain('Inspect these');
  expect(textDraft?.attachments).toEqual([]);

  cleanup();
  expect(await fork('forked-remote-only', attachments, 'remote-pc')).toBeUndefined();
});
