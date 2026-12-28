// @vitest-environment jsdom
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile as readProjectFile, statEntry } from '@cindy/file-browser-core';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { LinkOpenSection } from '@/components/settings/LinkOpenSection';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { FileBodyView } from '@/features/cc-agent/workdir-browse/FileBodyView';
import { FileBrowserBody } from '@/features/right-sidebar/plugins/file-browser/FileBrowserBody';
import type { FileBrowserState } from '@/features/right-sidebar/plugins/file-browser';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { _resetMediaPreviewOpenPreferenceForTests } from '@/hooks/useMediaPreviewOpenPreference';
import { i18n } from '@/i18n';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { _clearLocalGeneratedFileStatCache, GeneratedFilesCard } from '../GeneratedFilesCard';
import { MarkdownRenderer } from '../MarkdownRenderer';

beforeAll(async () => {
  await import('../TextLightbox');
  await import('../FileLightbox');
});

afterEach(() => {
  cleanup();
  _resetStore();
  _clearSmartResolveCache();
  _clearLocalGeneratedFileStatCache();
  localStorage.clear();
  _resetMediaPreviewOpenPreferenceForTests();
  vi.unstubAllGlobals();
});

type Entry = 'card' | 'related' | 'link';

function renderDocument(name: string, entry: Entry, workingDir = '/work', relPath = name) {
  const path = workingDir + '/' + relPath;
  const resolved = { status: 'unique', candidates: [path], kind: 'file' };
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    fsBrowse: { statPath: async () => ({ kind: 'file', birthtimeMs: 1001, mtimeMs: 1001 }) },
    resolvePath: async () => resolved,
    resolvePathBatch: async () => ({ [path]: resolved }),
    readTextFilePreview: async () => ({ success: true, data: 'x = 1', size: 5 }),
    fileBrowser: {
      readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
      stat: async () => ({ relPath: name, size: 1024, type: 'file', mtimeMs: 1001 }),
      onEvent: () => () => {},
    },
  });
  render(
    <MemoryRouter>
      <Tooltip.Provider>
        <LinkOpenSection />
        <ChatSessionFileProvider value={{ sessionId: 's', workingDir, origin: { kind: 'local' } }}>
          {entry !== 'link' ? (
            <GeneratedFilesCard
              renderItemKey="files"
              botArtifacts
              turnStartMs={1000}
              turnEndMs={null}
              files={[{ path, name, source: 'tool', ready: true }]}
            />
          ) : (
            <MarkdownRenderer content={`[${name}](${path})`} workingDir={workingDir} currentSessionId="s" />
          )}
        </ChatSessionFileProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
}

async function openInSidebar(name: string, entry: Entry, workdir = '/work', relPath = name) {
  renderDocument(name, entry, workdir, relPath);
  const media = screen.getByRole('radiogroup', { name: i18n.t('settings.linkOpen.preview.ariaLabel') });
  fireEvent.click(within(media).getByRole('radio', { name: i18n.t('settings.linkOpen.preview.options.sidebar') }));
  if (entry === 'related') {
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('chat.generatedFiles.relatedFiles', { count: 1 }) }));
  }
  const file = await screen.findByRole('button', { name: label => label.includes(name) });
  await act(async () => { fireEvent.click(file); });
  await waitFor(() => {
    expect(getBucket('s').tabs).toMatchObject([{ kind: 'file-browser', state: { selectedFilePath: relPath } }]);
  });
  expect(document.querySelector('[data-preview-scrim]')).toBeNull();
  return getBucket('s').tabs[0];
}

it.each([
  ['report.docx', 'card'],
  ['report.docx', 'link'],
  ['slides.pptx', 'card'],
  ['sheet.xls', 'card'],
  ['notes.DOC', 'link'],
  ['slides.ppt', 'link'],
  ['notes.rtf', 'card'],
  ['notes.rtf', 'link'],
  ['report.odt', 'card'],
  ['report.odt', 'link'],
  ['book.epub', 'card'],
  ['book.epub', 'link'],
  ['archive.zip', 'card'],
  ['archive.zip', 'link'],
  ['data.sqlite', 'related'],
  ['data.sqlite', 'link'],
  ['app.py', 'related'],
  ['app.py', 'link'],
  ['main.js', 'related'],
  ['main.js', 'link'],
  ['run.sh', 'related'],
  ['run.sh', 'link'],
  ['script.rb', 'related'],
  ['script.rb', 'link'],
] as const)('opens %s from the %s in the project file tab when requested', async (name, entry) => {
  await openInSidebar(name, entry);
});

it('keeps the Office placeholder in a dialog by default', async () => {
  renderDocument('report.docx', 'card');
  fireEvent.click(await screen.findByRole('button', { name: /report\.docx/ }));
  const hint = await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'));
  expect(hint.closest('[role="dialog"]')).toBeTruthy();
  expect(getBucket('s').tabs).toHaveLength(0);
});

it.each([
  ['report.docx', 'main'],
  ['app.py', 'main'],
  ['app.py', 'detached'],
] as const)('opens %s through an external symlink in the %s window without reopening the tab', async (name, host) => {
  const root = await mkdtemp(join(tmpdir(), 'sidebar-link-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workdir = join(root, 'project');
  const outside = join(root, 'outside');
  await mkdir(workdir);
  await mkdir(outside);
  await writeFile(join(outside, name), name === 'app.py' ? 'print(42)' : 'PK\0');
  await symlink(outside, join(workdir, 'linked'), 'junction');
  const relPath = 'linked/' + name;
  const tab = await openInSidebar(name, name === 'app.py' ? 'related' : 'card', workdir, relPath);
  const openPath = vi.fn(async () => ({ success: true }));
  const readTextFilePreview = vi.fn(async ({ filePath }: { filePath: string }) => {
    const data = await readFile(filePath, 'utf8');
    return { success: true, data, size: data.length };
  });
  Object.assign(window.electronAPI, { openPath, readTextFilePreview, search: { onEvent: () => () => {} } });
  if (host === 'detached') Reflect.deleteProperty(window.electronAPI, 'readTextFilePreview');
  Object.assign(window.electronAPI.fileBrowser, {
    listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(),
    readFile: async ({ workdir, relPath }: { workdir: string; relPath: string }) => {
      try {
        return { ok: true, data: await readProjectFile(workdir, relPath) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'BINARY_FILE') return { ok: false, code: 'BINARY_FILE' };
        return { ok: false, code: 'READ_FAILED', message: String(error) };
      }
    },
    stat: ({ workdir, relPath }: { workdir: string; relPath: string }) => statEntry(workdir, relPath),
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  render(
    <ConfirmDialogProvider>
      <FileBrowserBody state={tab.state as FileBrowserState} ctx={{
        sessionId: 's', tabId: tab.id, workdir, remoteHostId: null, patchState: vi.fn(),
        onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
      }} />
    </ConfirmDialogProvider>, { wrapper: Tooltip.Provider },
  );
  const popup = await screen.findByRole('button', { name: i18n.t('chat.markdownRenderer.openInPopupPreview') });
  expect(screen.getByText(i18n.t('chat.markdownRenderer.openInSidebarFileBrowserOutsideWorkdir'))).toBeTruthy();
  expect(document.querySelector('[data-preview-scrim]')).toBeNull();
  expect(readTextFilePreview).not.toHaveBeenCalled();
  fireEvent.pointerDown(popup);
  popup.focus();
  fireEvent.click(popup);
  if (name === 'app.py') {
    await waitFor(() => expect(document.querySelector('[data-lightbox-layer] .cm-content')?.textContent).toBe('print(42)'));
    if (host === 'main') expect(readTextFilePreview).toHaveBeenCalledExactlyOnceWith({ filePath: join(workdir, relPath) });
    expect(openPath).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(document.querySelector('[data-preview-scrim]')).toBeNull());
    expect(document.activeElement).toBe(popup);
  } else {
    const dialog = await screen.findByRole('dialog', { name });
    const open = await within(dialog).findByRole('button', { name: i18n.t('ccAgent.workdirBrowse.unrenderable.openInSystem') });
    await act(async () => { fireEvent.click(open); });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(join(workdir, relPath));
    expect(screen.queryByRole('dialog', { name })).toBeNull();
  }
  expect(getBucket('s').tabs).toEqual([tab]);
});

it.each([
  [null, null, 'EACCES'],
  [null, null, 'Error: path escapes workdir: ../app.py'],
  ['ssh', null, 'Error: path escapes workdir via symlink: app.py'],
  [null, 'peer', 'Error: path escapes workdir via symlink: app.py'],
] as const)('keeps the original error without a popup for %s / %s / %s', (remoteHostId, deviceId, message) => {
  render(<FileBodyView workdir="/work" relPath="app.py" remoteHostId={remoteHostId} deviceId={deviceId}
    allowPopupPreview content={{ kind: 'error', message }} />);
  expect(screen.getByText(i18n.t('ccAgent.workdirBrowse.fileBody.readFailed', { message }))).toBeTruthy();
  expect(screen.queryByRole('button', { name: i18n.t('chat.markdownRenderer.openInPopupPreview') })).toBeNull();
});
