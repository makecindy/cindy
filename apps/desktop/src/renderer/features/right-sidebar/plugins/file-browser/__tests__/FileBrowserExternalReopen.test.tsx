// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { __resetGlobalTabsForTest } from '../../../globalTabs';
import { _resetClosedTabsForTests } from '../../../lib/closedTabs';
import { getTabExternalFilePath } from '../../../lib/externalFileTabs';
import { reopenClosedSidebarTab } from '../../../lib/reopenClosedSidebarTab';
import { _resetSidebarCommandsForTests } from '../../../lib/sidebarCommands';
import {
  _resetStore,
  addTab,
  closeTab,
  ensureHydrated,
  getBucket,
  patchTabState,
  subscribe,
} from '../../../store';
import { __resetTabGroupsForTest } from '../../../tabGroups';
import { FileBrowserBody } from '../FileBrowserBody';
import type { FileBrowserState } from '../index';
import '../index';

vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));

const sessionId = 'external-reopen-session';
const workdir = '/project-repo';
const bucket = () => getBucket(sessionId);

function FileBrowserHost() {
  const { tabs, activeTabId } = useSyncExternalStore(subscribe, bucket);
  return (
    <ConfirmDialogProvider>
      {tabs.map(({ id, state }) => (
        <FileBrowserBody
          key={id}
          state={state as FileBrowserState}
          active={activeTabId === id}
          ctx={{
            sessionId,
            tabId: id,
            workdir,
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: (patch) => {
              void patchTabState(sessionId, id, (prev) => ({
                ...(typeof prev === 'object' && prev !== null ? prev : {}),
                ...(patch as Record<string, unknown>),
              }));
            },
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: () => () => {},
          }}
        />
      ))}
    </ConfirmDialogProvider>
  );
}

beforeEach(() => {
  _resetStore();
  _resetClosedTabsForTests();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  _resetSidebarCommandsForTests();

  const files = new Map<string, string>([
    [`${workdir}/notes.md`, 'project notes'],
    ['/outside/external.md', 'outside content'],
  ]);

  vi.stubGlobal('electronAPI', {
    localDb: {
      rightSidebarTabs: {
        list: vi.fn(async () => ({ tabs: [], activeTabId: null, persistable: true })),
        upsert: vi.fn(async () => ({ ok: true })),
        close: vi.fn(async () => ({ ok: true })),
        setActive: vi.fn(async () => ({ ok: true })),
        reorder: vi.fn(async () => ({ ok: true })),
      },
    },
    fileBrowser: {
      listDir: async () => [
        { name: 'notes.md', relPath: 'notes.md', type: 'file', size: 13, mtimeMs: 1 },
      ],
      startWatch: async () => ({ ok: true }),
      stopWatch: vi.fn(),
      cachePut: vi.fn(),
      onEvent: () => () => {},
      readFile: vi.fn(async ({ workdir: dir, relPath }: { workdir: string; relPath: string }) => {
        const content = files.get(`${dir}/${relPath}`);
        if (content === undefined) return { ok: false, code: 'NOT_FOUND' };
        return {
          ok: true,
          data: { relPath, content, size: content.length, mtimeMs: 1, truncated: false },
        };
      }),
    },
    search: { onEvent: () => () => {} },
    onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
});

afterEach(() => {
  cleanup();
  dataOwnerTesting.reset();
  _resetStore();
  _resetClosedTabsForTests();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  _resetSidebarCommandsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function readEditorText(container: HTMLElement): string | null {
  const el = container.querySelector<HTMLElement>('.cm-editor');
  if (!el) return null;
  return EditorView.findFromDOM(el)?.state.doc.toString() ?? null;
}

it('restores the displayed external file after closing and reopening the tab', async () => {
  await ensureHydrated(sessionId);
  const tab = await addTab(sessionId, 'file-browser', {
    selectedFilePath: null,
    externalFilePath: '/outside/external.md',
    externalFileNonce: 1,
  });

  const view = render(<FileBrowserHost />);
  await waitFor(() => {
    expect(readEditorText(view.container)).toBe('outside content');
  });
  await waitFor(() => {
    const state = getBucket(sessionId).tabs[0]?.state as FileBrowserState | undefined;
    expect(state?.selectedFilePath).toBeNull();
    expect(state?.externalFilePath).toBeNull();
  });

  await act(async () => {
    await closeTab(sessionId, tab.id, { recordClosed: true });
  });
  expect(getBucket(sessionId).tabs).toHaveLength(0);
  expect(getTabExternalFilePath(tab.id)).toBeNull();

  await act(async () => {
    await reopenClosedSidebarTab(sessionId);
  });
  await waitFor(() => {
    expect(readEditorText(view.container)).toBe('outside content');
  });
  const reopenedTabId = getBucket(sessionId).tabs[0]!.id;
  expect(getTabExternalFilePath(reopenedTabId)).toBe('/outside/external.md');

  setDataOwnerGeneration('other-account', 9);
  expect(getTabExternalFilePath(reopenedTabId)).toBeNull();
});

it('restores the project file when the user switches from an external file to a project file before closing', async () => {
  await ensureHydrated(sessionId);
  const tab = await addTab(sessionId, 'file-browser', {
    selectedFilePath: null,
    externalFilePath: '/outside/external.md',
    externalFileNonce: 1,
  });

  const view = render(<FileBrowserHost />);
  await waitFor(() => {
    expect(readEditorText(view.container)).toBe('outside content');
  });

  fireEvent.click(view.getByText(i18n.t('ccAgent.workdirBrowse.projectTree')));
  fireEvent.click(await view.findByText('notes.md'));
  await waitFor(() => {
    expect(readEditorText(view.container)).toBe('project notes');
  });

  await act(async () => {
    await closeTab(sessionId, tab.id, { recordClosed: true });
  });
  expect(getBucket(sessionId).tabs).toHaveLength(0);

  await act(async () => {
    await reopenClosedSidebarTab(sessionId);
  });
  await waitFor(() => {
    expect(readEditorText(view.container)).toBe('project notes');
  });
  const restoredState = getBucket(sessionId).tabs[0]?.state as FileBrowserState | undefined;
  expect(restoredState?.selectedFilePath).toBe('notes.md');
  expect(restoredState?.externalFilePath).toBeUndefined();
});
