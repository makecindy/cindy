// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeSidebarWindowBack } from '../mergeSidebarWindowBack';

const mocks = vi.hoisted(() => ({
  isSidebarTabWindow: vi.fn(() => false),
  isSidebarWindow: vi.fn(() => false),
  ensureHydrated: vi.fn(async () => {}),
  getBucket: vi.fn(),
  getSingleTabSnapshot: vi.fn(),
  getTabSnapshot: vi.fn(),
  settleTabStateWrites: vi.fn(),
}));

vi.mock('@/lib/sidebarTabWindow', () => ({ isSidebarTabWindow: mocks.isSidebarTabWindow }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: mocks.isSidebarWindow }));
vi.mock('../tabHosting', () => ({ isTabHostedHere: () => true }));
vi.mock('../../store', () => ({
  ensureHydrated: mocks.ensureHydrated,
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
    mocks.isSidebarWindow.mockReturnValue(false);
    mocks.settleTabStateWrites.mockReset();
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
    await vi.waitFor(() => expect(mocks.settleTabStateWrites).toHaveBeenCalled());
    expect(mocks.settleTabStateWrites).toHaveBeenCalledWith(sessionId, tabId);
    expect(mergeBack.mock.calls).toEqual([[{ tabId, snapshot: null, phase: 'prepare' }]]);

    finishWrite();
    await merged;
    expect(mergeBack).toHaveBeenCalledWith({ tabId, snapshot: null });
  });

  it.each([false, true])('settles the detached renderer writes before returning it, failed=%s', async (fails) => {
    mocks.isSidebarWindow.mockReturnValue(true);
    mocks.getTabSnapshot.mockReturnValue(null);
    let finishWrite!: () => void;
    mocks.settleTabStateWrites.mockReturnValue(new Promise<void>((resolve) => { finishWrite = resolve; }));
    if (fails) setDetached
      .mockResolvedValueOnce({ detached: true, lastOpen: true, open: true })
      .mockRejectedValueOnce(new Error('merge failed'));
    const merged = mergeSidebarWindowBack('lead-1');
    const settled = fails ? expect(merged).rejects.toThrow('merge failed') : expect(merged).resolves.toBeUndefined();
    await vi.waitFor(() => expect(mocks.settleTabStateWrites).toHaveBeenCalledWith());
    expect(setDetached.mock.calls).toEqual([[false, undefined, 'prepare']]);
    finishWrite();
    await settled;
    expect(setDetached.mock.calls.slice(1)).toEqual(fails
      ? [[false, undefined], [false, undefined, 'cancel']]
      : [[false, undefined]]);
  });
});
