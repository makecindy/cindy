// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeSidebarWindowBack } from '../mergeSidebarWindowBack';

const mocks = vi.hoisted(() => ({
  isSidebarTabWindow: vi.fn(() => false),
  getBucket: vi.fn(),
  getSingleTabSnapshot: vi.fn(),
  getTabSnapshot: vi.fn(),
  settleTabStateWrites: vi.fn(),
  release: vi.fn(),
}));

vi.mock('@/lib/sidebarTabWindow', () => ({ isSidebarTabWindow: mocks.isSidebarTabWindow }));
vi.mock('../tabHosting', () => ({ isTabHostedHere: () => true }));
vi.mock('../browserWebviewPool', () => ({ browserWebviewPool: { release: mocks.release } }));
vi.mock('../../store', () => ({
  getBucket: mocks.getBucket,
  getSingleTabSnapshot: mocks.getSingleTabSnapshot,
  getTabSnapshot: mocks.getTabSnapshot,
  settleTabStateWrites: mocks.settleTabStateWrites,
}));

describe('mergeSidebarWindowBack', () => {
  let setDetached: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isSidebarTabWindow.mockReturnValue(false);
    mocks.getTabSnapshot.mockReset();
    setDetached = vi.fn().mockResolvedValue({ detached: false, lastOpen: true, open: false });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      rightSidebarWindow: { setDetached },
    };
  });

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('hands a memory-only tab snapshot to the main window', async () => {
    const snapshot = {
      sessionId: 'lead-1',
      tabs: [{ id: 'orca-tab', kind: 'orca-workers', state: {} }],
      activeTabId: 'orca-tab',
      persistable: false,
    };
    mocks.getTabSnapshot.mockReturnValue(snapshot);

    await mergeSidebarWindowBack('lead-1');

    expect(mocks.getTabSnapshot).toHaveBeenCalledWith('lead-1');
    expect(setDetached).toHaveBeenCalledWith(false, { snapshots: [snapshot] });
  });

  it('merges without a handoff when the tabs are persisted', async () => {
    mocks.getTabSnapshot.mockReturnValue(null);

    await mergeSidebarWindowBack('lead-1');

    expect(setDetached).toHaveBeenCalledWith(false, undefined);
  });

  it('surfaces a failed merge to the caller', async () => {
    mocks.getTabSnapshot.mockReturnValue(null);
    setDetached.mockRejectedValueOnce(new Error('merge failed'));

    await expect(mergeSidebarWindowBack(null)).rejects.toThrow('merge failed');
  });

  it('returns a persisted browser tab after its current write settles', async () => {
    const sessionId = 'lead-1';
    const tabId = 'preview-tab';
    const mergeBack = vi.fn(async () => {});
    window.electronAPI.sidebarTabWindow = { mergeBack } as unknown as Window['electronAPI']['sidebarTabWindow'];
    mocks.isSidebarTabWindow.mockReturnValue(true);
    mocks.getBucket.mockReturnValue({ tabs: [{ id: tabId, kind: 'web-browser' }] });
    mocks.getSingleTabSnapshot.mockReturnValue(null);
    let finishWrite!: () => void;
    const write = new Promise<void>((resolve) => { finishWrite = resolve; });
    mocks.settleTabStateWrites.mockReturnValue(write);

    const merged = mergeSidebarWindowBack(sessionId, tabId);
    expect(mocks.settleTabStateWrites).toHaveBeenCalledWith(sessionId, tabId);
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mergeBack).not.toHaveBeenCalled();

    finishWrite();
    await merged;
    expect(mocks.release).toHaveBeenCalledWith(tabId);
    expect(mergeBack).toHaveBeenCalledWith({ tabId, snapshot: null });
  });
});
