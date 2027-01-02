// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { ToastContainer } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';
import { FileBrowserBody } from '@/features/right-sidebar/plugins/file-browser/FileBrowserBody';
import type { FileBrowserState } from '@/features/right-sidebar/plugins/file-browser';
import { _resetStore, getBucket, patchTabState, setActiveTab, subscribe } from '@/features/right-sidebar/store';
import { i18n, i18nReady } from '@/i18n';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';
import { getToastSnapshot, toast } from '@/lib/toast';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { FileSidebarAction } from '../FileSidebarAction';
import { UserAttachmentChip } from '../UserAttachmentChip';

const sessionId = 'pdf-task';
const workingDir = 'C:\\repo';
const targetPath = 'reference/report.pdf';
const filePath = `${workingDir}\\reference\\report.pdf`;
const initialTabs = [
  { id: 'pdf-a', kind: 'file-browser', state: { selectedFilePath: 'drafts/report.pdf' } },
  { id: 'pdf-b', kind: 'file-browser', state: { selectedFilePath: 'notes.pdf' } },
  { id: 'follow-up', kind: 'side-chat', state: { sessionId: 'child' } },
];

function seedSidebar(extraTabs = 0) {
  const tabs = [
    ...initialTabs,
    ...Array.from({ length: extraTabs }, (_, index) => ({
      id: `other-${index}`,
      kind: 'file-browser',
      state: { selectedFilePath: `other-${index}.pdf` },
    })),
  ];
  const listDir = vi.fn(async ({ relPath }: { relPath: string }) => {
    if (relPath === '') {
      return [{ name: 'reference', relPath: 'reference', type: 'directory', size: 0, mtimeMs: 1 }];
    }
    if (relPath === 'reference') {
      return [{ name: 'report.pdf', relPath: targetPath, type: 'file', size: 10, mtimeMs: 1 }];
    }
    return [];
  });
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    fileBrowser: {
      listDir,
      readFile: () => new Promise(() => {}),
      startWatch: async () => ({ ok: true }),
      stopWatch: async () => ({ ok: true }),
      onEvent: () => () => {},
    },
    search: { onEvent: () => () => {} },
    localDb: {
      rightSidebarTabs: {
        list: async () => ({ tabs, activeTabId: 'follow-up' }),
        upsert: async () => ({ ok: true }),
        setActive: async () => ({ ok: true }),
      },
    },
  });
  return { tabs, listDir };
}

function ActiveFileBrowser() {
  const bucket = useSyncExternalStore(subscribe, () => getBucket(sessionId));
  const tab = bucket.tabs.find(({ id }) => id === bucket.activeTabId);
  if (tab?.kind !== 'file-browser') return null;
  return (
    <FileBrowserBody
      key={tab.id}
      active
      state={tab.state as FileBrowserState}
      ctx={{
        sessionId,
        tabId: tab.id,
        remoteHostId: null,
        deviceLinkDeviceId: null,
        workdir: workingDir,
        patchState: (patch) => {
          void patchTabState(sessionId, tab.id, (current) => ({ ...(current as object), ...(patch as object) }));
        },
        onVisibilityChange: vi.fn(),
        setCloseInterceptor: () => () => {},
      }}
    />
  );
}

function renderChatFile({ showFileBrowser = false } = {}) {
  render(
    <Tooltip.Provider>
      <ChatSessionFileProvider value={{ sessionId, workingDir, origin: LOCAL_FILE_ORIGIN }}>
        <UserAttachmentChip file={{ name: 'report.pdf', path: filePath }} onOpenTextPreview={vi.fn()} />
        <FileSidebarAction filePath={filePath} name="report.pdf" localPath={filePath} onOpened={vi.fn()} />
      </ChatSessionFileProvider>
      {showFileBrowser && <ConfirmDialogProvider><ActiveFileBrowser /></ConfirmDialogProvider>}
      <ToastContainer />
    </Tooltip.Provider>,
  );
}

async function locateFromAttachment() {
  fireEvent.contextMenu(screen.getByRole('button', { name: 'report.pdf' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '在文件列表中定位' }));
}

function openFromPreview() {
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.markdownRenderer.openInSidebarBrowser') }));
}

describe('project PDFs opened from chat', () => {
  let originalLanguage: string;

  beforeEach(async () => {
    await i18nReady;
    originalLanguage = i18n.language;
    await i18n.changeLanguage('zh-CN');
  });

  afterEach(async () => {
    cleanup();
    toast.dismissAll();
    await waitFor(() => expect(getToastSnapshot()).toHaveLength(0));
    _resetStore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await i18n.changeLanguage(originalLanguage);
  });

  it.each([
    ['the chat attachment menu', locateFromAttachment],
    ['the chat preview sidebar button', openFromPreview],
  ] as const)('opens a separate tab by path and refocuses it from %s', async (_entry, open) => {
    seedSidebar();
    renderChatFile();

    await open();
    await waitFor(() => expect(getBucket(sessionId).tabs).toHaveLength(4));
    const [pdfA, pdfB, followUp, pdfC] = getBucket(sessionId).tabs;
    expect([pdfA, pdfB, followUp]).toEqual(initialTabs);
    expect(pdfC.state).toMatchObject({ selectedFilePath: targetPath });
    expect(getBucket(sessionId).activeTabId).toBe(pdfC.id);

    await setActiveTab(sessionId, pdfA.id);
    await open();
    await waitFor(() => expect(getBucket(sessionId).activeTabId).toBe(pdfC.id));
    expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual([pdfA.id, pdfB.id, followUp.id, pdfC.id]);
  });

  it('selects the new PDF in the project file tree from the chat attachment menu', async () => {
    const { listDir } = seedSidebar();
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
    renderChatFile({ showFileBrowser: true });

    await locateFromAttachment();
    await waitFor(() => expect(listDir).toHaveBeenCalledWith(expect.objectContaining({ relPath: 'reference' })));
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('ccAgent.workdirBrowse.projectTree') }));
    const folder = await screen.findByRole('button', { name: 'reference', expanded: true });
    const treePane = within(folder.closest<HTMLElement>('.rsb-fbody-tree-pane')!);
    const row = await treePane.findByRole('button', { name: 'report.pdf' });
    expect(row.closest('[data-relpath]')?.classList.contains('bg-sidebar-item-active')).toBe(true);
  });

  it.each([
    ['the chat attachment menu', locateFromAttachment],
    ['the chat preview sidebar button', openFromPreview],
  ] as const)('explains the tab limit and asks the user to close tabs from %s', async (_entry, open) => {
    const { tabs } = seedSidebar(17);
    renderChatFile();

    await open();
    const feedback = await waitFor(() => (
      screen.queryByRole('alertdialog') ?? screen.queryByRole('dialog') ?? screen.getByRole('alert')
    ).textContent);
    expect(getBucket(sessionId).tabs).toEqual(tabs);
    expect(getBucket(sessionId).activeTabId).toBe('follow-up');
    expect(feedback).toMatch(/标签.*上限|最多.*20/);
    expect(feedback).toMatch(/关闭|关掉/);
  });
});
