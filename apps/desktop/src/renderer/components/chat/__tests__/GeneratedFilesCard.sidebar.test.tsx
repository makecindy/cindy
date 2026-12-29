// @vitest-environment jsdom
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile as readProjectFile, statEntry } from '@cindy/file-browser-core';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { LinkOpenSection } from '@/components/settings/LinkOpenSection';
import { Tooltip } from '@/components/ui/tooltip';
import { FileBodyView } from '@/features/cc-agent/workdir-browse/FileBodyView';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { _resetMediaPreviewOpenPreferenceForTests, MEDIA_PREVIEW_OPEN_STORAGE_KEY } from '@/hooks/useMediaPreviewOpenPreference';
import { i18n } from '@/i18n';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { _clearLocalGeneratedFileStatCache, GeneratedFilesCard } from '../GeneratedFilesCard';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { TextLightbox } from '../TextLightbox';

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

async function clickWithSidebarPreference(name: string, entry: Entry) {
  const media = screen.getByRole('radiogroup', { name: i18n.t('settings.linkOpen.preview.ariaLabel') });
  fireEvent.click(within(media).getByRole('radio', { name: i18n.t('settings.linkOpen.preview.options.sidebar') }));
  if (entry === 'related') {
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('chat.generatedFiles.relatedFiles', { count: 1 }) }));
  }
  const file = await screen.findByRole('button', { name: label => label.includes(name) });
  file.focus();
  await act(async () => { fireEvent.click(file); });
  return file;
}

async function openInSidebar(name: string, entry: Entry) {
  renderDocument(name, entry);
  await clickWithSidebarPreference(name, entry);
  await waitFor(() => {
    expect(getBucket('s').tabs).toMatchObject([{ kind: 'file-browser', state: { selectedFilePath: name } }]);
  });
  expect(document.querySelector('[data-preview-scrim]')).toBeNull();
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
  ['report.docx', 'main', 'directory'],
  ['app.py', 'main', 'directory'],
  ['app.py', 'detached', 'directory'],
  ['link.py', 'detached', 'file'],
] as const)('keeps %s in the chat modal with a %s sidebar and external %s symlink', async (name, host, link) => {
  const root = await mkdtemp(join(tmpdir(), 'sidebar-link-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workdir = join(root, 'project');
  const outside = join(root, 'outside');
  await mkdir(workdir);
  await mkdir(outside);
  const script = name.endsWith('.py');
  const target = join(outside, script ? 'app.py' : name);
  await writeFile(target, script ? 'print(42)' : 'PK\0');
  const relPath = link === 'directory' ? 'linked/' + name : name;
  if (link === 'directory') await symlink(outside, join(workdir, 'linked'), 'junction');
  else await symlink(target, join(workdir, name), 'file');
  const entry = link === 'file' ? 'link' : script ? 'related' : 'card';
  renderDocument(name, entry, workdir, relPath);
  const sendCommand = vi.fn(async () => 'routed');
  const stagedPath = join(root, 'staged.bin');
  const stageChatAttachment = vi.fn(async () => ({ success: true, path: stagedPath }));
  const saveChatAttachmentAs = vi.fn(async () => ({ status: 'saved' }));
  const cleanupStagedChatAttachments = vi.fn(async () => {});
  const saveMediaAs = vi.fn(async () => { throw new Error('unsupported media source'); });
  const openPath = vi.fn(async () => ({ success: true }));
  const readTextFilePreview = vi.fn(async ({ filePath }: { filePath: string }) => {
    const data = await readFile(filePath, 'utf8');
    return { success: true, data, size: data.length };
  });
  Object.assign(window.electronAPI, {
    openPath, readTextFilePreview, saveMediaAs, stageChatAttachment, saveChatAttachmentAs, cleanupStagedChatAttachments,
    rightSidebarWindow: host === 'detached' ? { sendCommand } : undefined,
  });
  const stat = vi.fn(({ workdir, relPath }: { workdir: string; relPath: string }) => statEntry(workdir, relPath));
  Object.assign(window.electronAPI.fileBrowser, {
    stat,
    readFile: async ({ workdir, relPath }: { workdir: string; relPath: string }) => {
      try {
        return { ok: true, data: await readProjectFile(workdir, relPath) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'BINARY_FILE') return { ok: false, code: 'BINARY_FILE' };
        return { ok: false, code: 'READ_FAILED', message: String(error) };
      }
    },
  });
  const trigger = await clickWithSidebarPreference(name, entry);
  if (script) {
    await waitFor(() => expect(document.querySelector('[data-lightbox-layer] .cm-content')?.textContent).toBe('print(42)'));
    expect(stat).toHaveBeenCalledTimes(1);
    expect(readTextFilePreview).toHaveBeenCalledExactlyOnceWith({ filePath: join(workdir, relPath) });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.saveAs') })); });
    expect(stageChatAttachment).toHaveBeenCalledExactlyOnceWith({ sourcePath: join(workdir, relPath), suggestedName: name });
    expect(saveChatAttachmentAs).toHaveBeenCalledExactlyOnceWith({ sourcePath: stagedPath, suggestedName: name });
    expect(cleanupStagedChatAttachments).toHaveBeenCalledExactlyOnceWith([stagedPath]);
    expect(saveMediaAs).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(document.querySelector('[data-preview-scrim]')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  } else {
    const dialog = await screen.findByRole('dialog', { name });
    const open = await within(dialog).findByRole('button', { name: i18n.t('ccAgent.workdirBrowse.unrenderable.openInSystem') });
    await act(async () => { fireEvent.click(open); });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(join(workdir, relPath));
    expect(screen.queryByRole('dialog', { name })).toBeNull();
  }
  expect(stat).toHaveBeenCalledWith({ workdir, relPath });
  expect(sendCommand).not.toHaveBeenCalled();
  expect(getBucket('s').tabs).toHaveLength(0);
});

it.each([
  ['ssh', 'app.py', true],
  ['device', 'app.py', true],
  ['ssh', 'report.docx', true],
  ['device', 'report.docx', true],
  ['ssh', 'app.py', false],
  ['device', 'app.py', false],
] as const)('checks the %s project before routing %s (external symlink: %s)', async (kind, name, external) => {
  const root = await mkdtemp(join(tmpdir(), 'sidebar-remote-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workdir = join(root, 'project');
  const dir = external ? join(root, 'outside') : workdir;
  await mkdir(workdir);
  if (external) {
    await mkdir(dir);
    await symlink(dir, join(workdir, 'linked'), 'junction');
  }
  const relPath = external ? 'linked/' + name : name;
  const absPath = join(workdir, relPath);
  const cachePath = join(dir, name);
  await writeFile(cachePath, name === 'app.py' ? 'print(42)' : 'PK\0');
  const origin = kind === 'ssh' ? { kind, remoteHostId: 'host' } : { kind, deviceId: 'peer' };
  const stat = vi.fn(({ workdir, relPath }: { workdir: string; relPath: string }) => statEntry(workdir, relPath));
  const invoke = vi.fn((_device, _channel, [args]) => stat(args));
  const chatFetch = vi.fn(async () => ({ ok: true, cachePath, stale: false, size: 9 }));
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    deviceLink: { invoke },
    fileBrowser: {
      stat, chatFetch,
      readCached: async () => ({ ok: true, kind: 'text', content: await readFile(cachePath, 'utf8') }),
      readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
      onTransferProgress: () => () => {},
      onEvent: () => () => {},
    },
  });
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const close = vi.fn();
  render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: workdir, origin }}>
      <TextLightbox filePath={absPath} fileName={name} onClose={close} />
    </ChatSessionFileProvider>, { wrapper: Tooltip.Provider },
  );
  if (external) {
    if (name === 'app.py') {
      await waitFor(() => expect(document.querySelector('[data-lightbox-layer] .cm-content')?.textContent).toBe('print(42)'));
    } else {
      const dialog = await screen.findByRole('dialog', { name });
      expect(await within(dialog).findByRole('button', { name: i18n.t('ccAgent.workdirBrowse.unrenderable.openInSystem') })).toBeTruthy();
    }
    expect(chatFetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin, workdir, absPath }));
    expect(close).not.toHaveBeenCalled();
    expect(getBucket('s').tabs).toHaveLength(0);
  } else {
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(getBucket('s').tabs).toMatchObject([{ kind: 'file-browser', state: { selectedFilePath: relPath } }]);
    expect(chatFetch).not.toHaveBeenCalled();
  }
  if (kind === 'ssh') {
    expect(stat).toHaveBeenCalledWith({ workdir, relPath, remoteHostId: 'host' });
    expect(invoke).not.toHaveBeenCalled();
  } else {
    expect(invoke).toHaveBeenCalledExactlyOnceWith('peer', 'file-browser:remote-op', [{ op: 'stat', workdir, relPath }]);
  }
});

it('routes a script symlink inside the project to the detached sidebar after checking its target', async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'sidebar-link-'));
  onTestFinished(() => rm(workdir, { recursive: true, force: true }));
  await writeFile(join(workdir, 'app.py'), 'print(42)');
  await symlink('app.py', join(workdir, 'link.py'), 'file');
  renderDocument('link.py', 'link', workdir);
  const sendCommand = vi.fn(async () => 'routed');
  Object.assign(window.electronAPI, { rightSidebarWindow: { sendCommand } });
  const stat = vi.fn(({ workdir, relPath }: { workdir: string; relPath: string }) => statEntry(workdir, relPath));
  Object.assign(window.electronAPI.fileBrowser, { stat });
  await clickWithSidebarPreference('link.py', 'link');
  await waitFor(() => expect(sendCommand).toHaveBeenCalledWith(expect.objectContaining({
    command: { type: 'open-file-browser', sessionId: 's', relPath: 'link.py', targetKind: 'file' },
  })));
  expect(stat).toHaveBeenCalledExactlyOnceWith({ workdir, relPath: 'link.py' });
  expect(document.querySelector('[data-preview-scrim]')).toBeNull();
});

it.each([
  [null, null, 'EACCES'],
  [null, null, 'Error: path escapes workdir: ../app.py'],
  ['ssh', null, 'Error: path escapes workdir via symlink: app.py'],
  [null, 'peer', 'Error: path escapes workdir via symlink: app.py'],
] as const)('keeps the original error without a popup for %s / %s / %s', (remoteHostId, deviceId, message) => {
  render(<FileBodyView workdir="/work" relPath="app.py" remoteHostId={remoteHostId} deviceId={deviceId}
    content={{ kind: 'error', message }} />);
  expect(screen.getByText(i18n.t('ccAgent.workdirBrowse.fileBody.readFailed', { message }))).toBeTruthy();
  expect(screen.queryByRole('button', { name: i18n.t('chat.markdownRenderer.openInPopupPreview') })).toBeNull();
});
