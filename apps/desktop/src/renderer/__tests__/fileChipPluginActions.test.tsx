// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { AgentActionRow } from '@/components/chat/AgentActionRow';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FilePreviewLightboxProvider } from '@/components/chat/FilePreviewLightboxHost';
import { GeneratedFilesCard, _clearLocalGeneratedFileStatCache } from '@/components/chat/GeneratedFilesCard';
import { UserAttachmentChip } from '@/components/chat/UserAttachmentChip';
import { UserMessage } from '@/components/chat/UserMessage';
import { UserMessageImageLink } from '@/components/chat/UserMessageImageLink';
import { Tooltip } from '@/components/ui/tooltip';
import { MemoryRouter } from 'react-router-dom';

vi.mock('@/components/chat/useForkAtMessage', () => ({
  useForkAtMessage: () => async () => {},
  textToTiptapDoc: () => null,
}));
vi.mock('@/components/chat/useDeleteMessage', () => ({ useDeleteMessage: () => async () => {} }));

const listFileOpeners = vi.fn(async () => [{ name: 'TestViewer', instanceId: 'viewer' }]);
const openWithPlugin = vi.fn(async () => true);

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      listFileOpeners,
      openWithPlugin,
      resolvePath: vi.fn(async () => ({ status: 'unique', candidates: ['/repo/user.md'], kind: 'file' })),
      resolvePathBatch: vi.fn(async ({ hrefs }: { hrefs: string[] }) =>
        Object.fromEntries(hrefs.map((href) => [
          href,
          { status: 'unique', candidates: ['/repo/user.md'], kind: 'file' },
        ]))),
      fsBrowse: { statPath: vi.fn(async () => ({ kind: 'file', birthtimeMs: 1001, mtimeMs: 1001 })) },
    },
  });
});

afterEach(() => {
  cleanup();
  _clearLocalGeneratedFileStatCache();
});

it.each([
  ['generated document', '/repo/report.docx'],
  ['tool step', '/repo/src/note.md'],
  ['image link', '/repo/chart.png'],
])('uses the resolved path for the %s plugin menu', async (kind, path) => {
  render(
    <ChatSessionFileProvider value={{
      sessionId: 'local', workingDir: '/repo', origin: { kind: 'local' }, localConfirmed: true,
    }}>
      <FilePreviewLightboxProvider>
        {kind === 'generated document' ? (
          <GeneratedFilesCard
            files={[{ path, name: 'report.docx', source: 'tool', ready: true }]}
            turnStartMs={1000}
            turnEndMs={null}
          />
        ) : kind === 'tool step' ? (
          <AgentActionRow
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            message={{
              clientId: 'read', role: 'tool_use', content: '', toolUseId: 'step',
              toolName: 'Read', toolInput: { file_path: 'src/note.md' },
            }}
          />
        ) : <UserMessageImageLink path={path} />}
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>,
  );
  const trigger = await screen.findByRole('button');
  expect(listFileOpeners).not.toHaveBeenCalled();
  if (kind === 'tool step') fireEvent.keyDown(trigger, { key: 'ContextMenu' });
  else fireEvent.contextMenu(trigger);
  await waitFor(() => expect(listFileOpeners).toHaveBeenCalledExactlyOnceWith(path));
  fireEvent.click(await screen.findByRole('menuitem', { name: /TestViewer/ }));
  expect(openWithPlugin).toHaveBeenCalledExactlyOnceWith(path, 'viewer');
});

it('resolves user message path mentions before loading plugin choices', async () => {
  render(
    <ChatSessionFileProvider value={{
      sessionId: 'local', workingDir: '/repo', origin: { kind: 'local' }, localConfirmed: true,
    }}>
      <Tooltip.Provider>
        <MemoryRouter>
          <UserMessage
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            content="@user.md"
            workingDir="/repo"
            sessionId="local"
            messageClientId="user-message"
          />
        </MemoryRouter>
      </Tooltip.Provider>
    </ChatSessionFileProvider>,
  );
  const trigger = await screen.findByRole('button', { name: 'user.md' });
  fireEvent.contextMenu(trigger);
  await waitFor(() => expect(listFileOpeners).toHaveBeenCalledExactlyOnceWith('/repo/user.md'));
  fireEvent.click(await screen.findByRole('menuitem', { name: /TestViewer/ }));
  expect(openWithPlugin).toHaveBeenCalledExactlyOnceWith('/repo/user.md', 'viewer');
});

it('re-resolves user message paths when opening the plugin menu', async () => {
  const resolvePath = vi.fn(async ({ refresh }: { refresh?: boolean }) =>
    refresh
      ? { status: 'unique', candidates: ['/repo/user.md'], kind: 'file' }
      : { status: 'none', candidates: [] });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      listFileOpeners,
      openWithPlugin,
      resolvePath,
      resolvePathBatch: vi.fn(async ({ hrefs }: { hrefs: string[] }) =>
        Object.fromEntries(hrefs.map((href) => [href, { status: 'none', candidates: [] }]))),
      fsBrowse: { statPath: vi.fn(async () => ({ kind: 'file', birthtimeMs: 1001, mtimeMs: 1001 })) },
    },
  });
  render(
    <ChatSessionFileProvider value={{
      sessionId: 'local', workingDir: '/repo', origin: { kind: 'local' }, localConfirmed: true,
    }}>
      <Tooltip.Provider>
        <MemoryRouter>
          <UserMessage
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            content="@user.md"
            workingDir="/repo"
            sessionId="local"
            messageClientId="user-message"
          />
        </MemoryRouter>
      </Tooltip.Provider>
    </ChatSessionFileProvider>,
  );
  const trigger = await screen.findByRole('button', { name: 'user.md' });
  fireEvent.contextMenu(trigger);
  await waitFor(() => expect(resolvePath).toHaveBeenCalledWith(expect.objectContaining({ refresh: true })));
  await waitFor(() => expect(listFileOpeners).toHaveBeenCalledExactlyOnceWith('/repo/user.md'));
  fireEvent.click(await screen.findByRole('menuitem', { name: /TestViewer/ }));
  expect(openWithPlugin).toHaveBeenCalledExactlyOnceWith('/repo/user.md', 'viewer');
});

it('hides cached plugin choices while a refreshed path is unresolved', async () => {
  let resolveRefresh: ((result: unknown) => void) | undefined;
  const refreshResult = new Promise((resolve) => {
    resolveRefresh = resolve;
  });
  const resolvePath = vi.fn(({ refresh }: { refresh?: boolean }) =>
    refresh
      ? refreshResult
      : Promise.resolve({ status: 'unique', candidates: ['/repo/ambiguous.md'], kind: 'file' }));
  const resolvePathBatch = vi.fn(async ({ hrefs }: { hrefs: string[] }) =>
    Object.fromEntries(hrefs.map((href) => [
      href,
      { status: 'unique', candidates: ['/repo/ambiguous.md'], kind: 'file' },
    ])));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      listFileOpeners,
      openWithPlugin,
      resolvePath,
      resolvePathBatch,
      fsBrowse: { statPath: vi.fn(async () => ({ kind: 'file', birthtimeMs: 1001, mtimeMs: 1001 })) },
    },
  });
  render(
    <ChatSessionFileProvider value={{
      sessionId: 'local', workingDir: '/repo', origin: { kind: 'local' }, localConfirmed: true,
    }}>
      <Tooltip.Provider>
        <MemoryRouter>
          <UserMessage
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            content="@ambiguous.md"
            workingDir="/repo"
            sessionId="local"
            messageClientId="user-message"
          />
        </MemoryRouter>
      </Tooltip.Provider>
    </ChatSessionFileProvider>,
  );
  const trigger = await screen.findByRole('button', { name: 'ambiguous.md' });
  await waitFor(() => expect(resolvePathBatch).toHaveBeenCalled());
  fireEvent.contextMenu(trigger);
  expect(listFileOpeners).not.toHaveBeenCalled();
  resolveRefresh?.({ status: 'multiple', candidates: ['/repo/ambiguous.md', '/repo/other.md'] });
  await waitFor(() => expect(listFileOpeners).not.toHaveBeenCalled());
});

it('loads plugin choices for local file attachments in user messages', async () => {
  const path = '/repo/quarterly.docx';
  render(
    <ChatSessionFileProvider value={{
      sessionId: 'local', workingDir: '/repo', origin: { kind: 'local' }, localConfirmed: true,
    }}>
      <Tooltip.Provider>
        <MemoryRouter>
          <UserMessage
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            content="please review"
            files={[{ name: 'quarterly.docx', path }]}
            workingDir="/repo"
            sessionId="local"
            messageClientId="user-attachment"
          />
        </MemoryRouter>
      </Tooltip.Provider>
    </ChatSessionFileProvider>,
  );
  const trigger = await screen.findByRole('button', { name: 'quarterly.docx' });
  expect(listFileOpeners).not.toHaveBeenCalled();
  fireEvent.contextMenu(trigger);
  await waitFor(() => expect(listFileOpeners).toHaveBeenCalledExactlyOnceWith(path));
  fireEvent.click(await screen.findByRole('menuitem', { name: /TestViewer/ }));
  expect(openWithPlugin).toHaveBeenCalledExactlyOnceWith(path, 'viewer');
});

it('skips plugin lookup for dynamically restaged attachments with resolvePath', async () => {
  render(
    <ChatSessionFileProvider value={{
      sessionId: 'local', workingDir: '/repo', origin: { kind: 'local' }, localConfirmed: true,
    }}>
      <UserAttachmentChip
        file={{ name: 'cached.docx', path: '/cache/cached.docx' }}
        resolvePath={vi.fn(async () => '/cache/restaged.docx')}
        onOpenTextPreview={vi.fn()}
      />
    </ChatSessionFileProvider>,
  );
  fireEvent.contextMenu(await screen.findByRole('button', { name: 'cached.docx' }));
  await screen.findByRole('menu');
  expect(listFileOpeners).not.toHaveBeenCalled();
});
