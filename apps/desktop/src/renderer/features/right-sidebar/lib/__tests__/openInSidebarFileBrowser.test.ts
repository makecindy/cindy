// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

type Bucket = {
  tabs: Array<{ id: string; kind: string; state: unknown }>;
  activeTabId: string | null;
};

let bucket: Bucket = { tabs: [], activeTabId: null };

vi.mock('../../store', () => ({
  addTab: vi.fn(async () => ({ id: 't_new', kind: 'file-browser', state: null })),
  ensureHydrated: vi.fn(async () => undefined),
  getBucket: vi.fn(() => bucket),
  patchTabState: vi.fn(async () => undefined),
  setActiveTab: vi.fn(async () => undefined),
}));
vi.mock('../sidebarCommands', () => ({
  requestRightSidebarVisibility: vi.fn(),
}));
vi.mock('../detachedSidebarRouting', () => ({
  routeSidebarCommand: vi.fn(async () => 'attached'),
}));
vi.mock('../../globalTabs', () => ({
  requestRevealSessionTab: vi.fn(),
}));

import { addTab, ensureHydrated, patchTabState, setActiveTab } from '../../store';
import { requestRightSidebarVisibility } from '../sidebarCommands';
import { routeSidebarCommand } from '../detachedSidebarRouting';
import { requestRevealSessionTab } from '../../globalTabs';
import {
  openDirInSidebarFileBrowser,
  openExternalFileInSidebarFileBrowser,
  openFileInSidebarFileBrowser,
} from '../openInSidebarFileBrowser';

describe('openInSidebarFileBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(routeSidebarCommand).mockResolvedValue('attached');
    bucket = { tabs: [], activeTabId: null };
  });

  it('creates a file-browser tab when opening a file without an existing one', async () => {
    await openFileInSidebarFileBrowser('s1', 'src/App.tsx');

    expect(ensureHydrated).toHaveBeenCalledWith('s1');
    expect(addTab).toHaveBeenCalledWith('s1', 'file-browser', {
      selectedFilePath: 'src/App.tsx',
      revealFilePath: 'src/App.tsx',
      revealFileNonce: 1,
    });
    expect(requestRightSidebarVisibility).toHaveBeenCalledWith('open', { sessionId: 's1' });
  });

  it('opens a new tab instead of overwriting an existing tab showing another file', async () => {
    bucket = {
      tabs: [{ id: 't1', kind: 'file-browser', state: { selectedFilePath: 'old.ts' } }],
      activeTabId: 't1',
    };

    await openFileInSidebarFileBrowser('s1', 'src/App.tsx');

    expect(setActiveTab).not.toHaveBeenCalled();
    expect(patchTabState).not.toHaveBeenCalled();
    expect(addTab).toHaveBeenCalledWith('s1', 'file-browser', {
      selectedFilePath: 'src/App.tsx',
      revealFilePath: 'src/App.tsx',
      revealFileNonce: 1,
    });
    expect(requestRevealSessionTab).toHaveBeenCalledWith('s1', 't_new');
    expect(requestRightSidebarVisibility).toHaveBeenCalledWith('open', { sessionId: 's1' });
    expect(bucket.tabs[0]?.state).toEqual({ selectedFilePath: 'old.ts' });
  });

  it.each(['./src/App.tsx', 'src\\App.tsx', 'src//App.tsx'])(
    'focuses the existing tab showing the same normalized path %s and bumps the reveal nonce',
    async (requestedPath) => {
      bucket = {
        tabs: [{ id: 't1', kind: 'file-browser', state: { selectedFilePath: 'src/App.tsx', revealFileNonce: 4 } }],
        activeTabId: 'other',
      };

      await openFileInSidebarFileBrowser('s1', requestedPath);

      expect(setActiveTab).toHaveBeenCalledWith('s1', 't1');
      const switchOrder = vi.mocked(setActiveTab).mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
      const patchOrder = vi.mocked(patchTabState).mock.invocationCallOrder[0] ?? Number.NEGATIVE_INFINITY;
      expect(switchOrder).toBeLessThan(patchOrder);
      expect(addTab).not.toHaveBeenCalled();
      expect(patchTabState).toHaveBeenCalledWith('s1', 't1', expect.any(Function));
      const updater = vi.mocked(patchTabState).mock.calls[0]?.[2] as
        | ((current: unknown) => unknown)
        | undefined;
      expect(updater?.({ selectedFilePath: 'src/App.tsx', revealFileNonce: 4 })).toEqual({
        selectedFilePath: 'src/App.tsx',
        revealFilePath: requestedPath,
        revealFileNonce: 5,
      });
      expect(requestRevealSessionTab).toHaveBeenCalledWith('s1', 't1');
      expect(requestRightSidebarVisibility).toHaveBeenCalledWith('open', { sessionId: 's1' });
    },
  );

  it('focuses a matching later tab and skips tabs without a selected file path', async () => {
    bucket = {
      tabs: [
        { id: 't_null', kind: 'file-browser', state: null },
        { id: 't_a', kind: 'file-browser', state: { selectedFilePath: 'docs/a.pdf' } },
        { id: 't_c', kind: 'file-browser', state: { selectedFilePath: './docs/c.pdf', revealFileNonce: 1 } },
      ],
      activeTabId: 't_a',
    };

    await openFileInSidebarFileBrowser('s1', 'docs//c.pdf');

    expect(setActiveTab).toHaveBeenCalledWith('s1', 't_c');
    expect(addTab).not.toHaveBeenCalled();
    expect(patchTabState).toHaveBeenCalledWith('s1', 't_c', expect.any(Function));
    const updater = vi.mocked(patchTabState).mock.calls[0]?.[2] as
      | ((current: unknown) => unknown)
      | undefined;
    expect(updater?.({ selectedFilePath: './docs/c.pdf', revealFileNonce: 1 })).toEqual({
      selectedFilePath: './docs/c.pdf',
      revealFilePath: 'docs//c.pdf',
      revealFileNonce: 2,
    });
    expect(requestRevealSessionTab).toHaveBeenCalledWith('s1', 't_c');
  });

  it('bumps the reveal nonce on the active tab showing the same file without switching tabs', async () => {
    bucket = {
      tabs: [{ id: 't1', kind: 'file-browser', state: { selectedFilePath: 'src/App.tsx' } }],
      activeTabId: 't1',
    };

    await openFileInSidebarFileBrowser('s1', 'src/App.tsx');

    expect(setActiveTab).not.toHaveBeenCalled();
    expect(addTab).not.toHaveBeenCalled();
    const updater = vi.mocked(patchTabState).mock.calls[0]?.[2] as
      | ((current: unknown) => unknown)
      | undefined;
    expect(updater?.({ selectedFilePath: 'src/App.tsx' })).toEqual({
      selectedFilePath: 'src/App.tsx',
      revealFilePath: 'src/App.tsx',
      revealFileNonce: 1,
    });
    expect(requestRevealSessionTab).toHaveBeenCalledWith('s1', 't1');
  });

  it('treats same-named files in different directories as different tabs', async () => {
    bucket = {
      tabs: [{ id: 't1', kind: 'file-browser', state: { selectedFilePath: 'docs/a.pdf' } }],
      activeTabId: 't1',
    };

    await openFileInSidebarFileBrowser('s1', 'archive/a.pdf');

    expect(patchTabState).not.toHaveBeenCalled();
    expect(addTab).toHaveBeenCalledWith('s1', 'file-browser', {
      selectedFilePath: 'archive/a.pdf',
      revealFilePath: 'archive/a.pdf',
      revealFileNonce: 1,
    });
    expect(requestRevealSessionTab).toHaveBeenCalledWith('s1', 't_new');
  });

  it('keeps other tabs intact when locating the same new file twice', async () => {
    const tabA = {
      id: 't_a',
      kind: 'file-browser',
      state: { selectedFilePath: 'docs/a.pdf', revealFilePath: 'docs/a.pdf', revealFileNonce: 1 },
    };
    const tabB = {
      id: 't_b',
      kind: 'file-browser',
      state: { selectedFilePath: 'docs/b.pdf', currentDirectory: 'docs' },
    };
    const tabChat = { id: 't_chat', kind: 'plugin-view', state: { instanceId: 'follow-up' } };
    bucket = { tabs: [tabA, tabB, tabChat], activeTabId: 't_a' };
    vi.mocked(addTab).mockImplementationOnce(async (_sessionId, kind, initialState) => {
      const created = { id: 't_c', kind, state: initialState };
      bucket = { tabs: [...bucket.tabs, created], activeTabId: 't_c' };
      return created;
    });

    await openFileInSidebarFileBrowser('s1', 'docs/c.pdf');

    expect(addTab).toHaveBeenCalledTimes(1);
    expect(addTab).toHaveBeenCalledWith('s1', 'file-browser', {
      selectedFilePath: 'docs/c.pdf',
      revealFilePath: 'docs/c.pdf',
      revealFileNonce: 1,
    });
    expect(setActiveTab).not.toHaveBeenCalled();
    expect(patchTabState).not.toHaveBeenCalled();
    expect(requestRevealSessionTab).toHaveBeenCalledWith('s1', 't_c');
    expect(tabA.state).toEqual({ selectedFilePath: 'docs/a.pdf', revealFilePath: 'docs/a.pdf', revealFileNonce: 1 });
    expect(tabB.state).toEqual({ selectedFilePath: 'docs/b.pdf', currentDirectory: 'docs' });
    expect(tabChat.state).toEqual({ instanceId: 'follow-up' });

    vi.mocked(patchTabState).mockClear();
    vi.mocked(requestRevealSessionTab).mockClear();

    await openFileInSidebarFileBrowser('s1', 'docs/c.pdf');

    expect(addTab).toHaveBeenCalledTimes(1);
    expect(setActiveTab).not.toHaveBeenCalled();
    expect(patchTabState).toHaveBeenCalledWith('s1', 't_c', expect.any(Function));
    const updater = vi.mocked(patchTabState).mock.calls[0]?.[2] as
      | ((current: unknown) => unknown)
      | undefined;
    expect(updater?.({ selectedFilePath: 'docs/c.pdf', revealFilePath: 'docs/c.pdf', revealFileNonce: 1 })).toEqual({
      selectedFilePath: 'docs/c.pdf',
      revealFilePath: 'docs/c.pdf',
      revealFileNonce: 2,
    });
    expect(requestRevealSessionTab).toHaveBeenCalledWith('s1', 't_c');
    expect(tabA.state).toEqual({ selectedFilePath: 'docs/a.pdf', revealFilePath: 'docs/a.pdf', revealFileNonce: 1 });
    expect(tabB.state).toEqual({ selectedFilePath: 'docs/b.pdf', currentDirectory: 'docs' });
    expect(tabChat.state).toEqual({ instanceId: 'follow-up' });
  });

  it('keeps directory reveal behavior separate from file selection', async () => {
    await openDirInSidebarFileBrowser('s1', 'src/components');

    expect(addTab).toHaveBeenCalledWith('s1', 'file-browser', {
      selectedFilePath: null,
      revealDirPath: 'src/components',
      revealDirNonce: 1,
    });
  });

  it.each(['existing', 'new'] as const)('reveals the %s folder tab', async (kind) => {
    if (kind === 'existing') {
      bucket = { tabs: [{ id: 't1', kind: 'file-browser', state: {} }], activeTabId: 'other' };
    }

    await openDirInSidebarFileBrowser('s1', 'src/components');

    const tabId = kind === 'existing' ? 't1' : 't_new';
    expect(requestRevealSessionTab).toHaveBeenCalledExactlyOnceWith('s1', tabId);
    const preparation = kind === 'existing' ? patchTabState : addTab;
    expect(vi.mocked(preparation).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(requestRevealSessionTab).mock.invocationCallOrder[0]!,
    );
    expect(vi.mocked(requestRevealSessionTab).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(requestRightSidebarVisibility).mock.invocationCallOrder[0]!,
    );
  });

  it('writes an external-file request for FileBrowserBody to consume through the drop path', async () => {
    await openExternalFileInSidebarFileBrowser('s1', 'C:\\tmp\\note.md');

    expect(addTab).toHaveBeenCalledWith('s1', 'file-browser', {
      selectedFilePath: null,
      externalFilePath: 'C:\\tmp\\note.md',
      externalFileNonce: 1,
    });
    expect(requestRightSidebarVisibility).toHaveBeenCalledWith('open', { sessionId: 's1' });
  });

  it('reuses an existing file-browser tab for repeated external-file requests', async () => {
    bucket = {
      tabs: [{ id: 't1', kind: 'file-browser', state: { selectedFilePath: 'old.ts' } }],
      activeTabId: 't1',
    };

    await openExternalFileInSidebarFileBrowser('s1', 'C:\\tmp\\note.md');

    const updater = vi.mocked(patchTabState).mock.calls[0]?.[2] as
      ((current: unknown) => unknown) | undefined;
    expect(updater?.({ selectedFilePath: 'old.ts', externalFileNonce: 2 })).toEqual({
      selectedFilePath: 'old.ts',
      externalFilePath: 'C:\\tmp\\note.md',
      externalFileNonce: 3,
    });
  });

  it('routes detached file and directory opens without writing the main renderer store', async () => {
    vi.mocked(routeSidebarCommand).mockResolvedValue('routed');

    await openFileInSidebarFileBrowser('remote-lead', 'src/App.tsx');
    await openDirInSidebarFileBrowser('remote-lead', 'src/components');
    await openExternalFileInSidebarFileBrowser('remote-lead', 'C:\\tmp\\note.md');

    expect(routeSidebarCommand).toHaveBeenNthCalledWith(1, {
      type: 'open-file-browser',
      sessionId: 'remote-lead',
      relPath: 'src/App.tsx',
      targetKind: 'file',
    });
    expect(routeSidebarCommand).toHaveBeenNthCalledWith(2, {
      type: 'open-file-browser',
      sessionId: 'remote-lead',
      relPath: 'src/components',
      targetKind: 'directory',
    });
    expect(routeSidebarCommand).toHaveBeenNthCalledWith(3, {
      type: 'open-file-browser',
      sessionId: 'remote-lead',
      absPath: 'C:\\tmp\\note.md',
      targetKind: 'external-file',
    });
    expect(ensureHydrated).not.toHaveBeenCalled();
    expect(addTab).not.toHaveBeenCalled();
    expect(patchTabState).not.toHaveBeenCalled();
  });

  it.each(['queued', 'stale-context'] as const)(
    'does not write local state for %s',
    async (routeResult) => {
      vi.mocked(routeSidebarCommand).mockResolvedValue(routeResult);
      await openFileInSidebarFileBrowser('stale', 'src/App.tsx');

      expect(ensureHydrated).not.toHaveBeenCalled();
      expect(addTab).not.toHaveBeenCalled();
      expect(patchTabState).not.toHaveBeenCalled();
      expect(requestRightSidebarVisibility).not.toHaveBeenCalled();
    },
  );
});
