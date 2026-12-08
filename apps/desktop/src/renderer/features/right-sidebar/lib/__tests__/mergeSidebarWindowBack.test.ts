// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __testing as ephemeralTesting,
  globalPluginResourceKey,
  readEphemeralPluginFilePreviewPayload,
  setEphemeralPluginResourceInput,
  taskPluginResourceKey,
} from '../ephemeralPluginResourceInput';
import { mergeSidebarWindowBack } from '../mergeSidebarWindowBack';

const mocks = vi.hoisted(() => ({
  getTabSnapshot: vi.fn(),
  getSingleTabSnapshot: vi.fn(),
  getBucket: vi.fn(),
  findGlobalTab: vi.fn(),
  getGlobalTabs: vi.fn(),
  getActiveGlobalTabId: vi.fn(),
  isSidebarTabWindow: vi.fn(() => false),
}));

vi.mock('@/lib/sidebarTabWindow', () => ({
  isSidebarTabWindow: mocks.isSidebarTabWindow,
}));

vi.mock('../../store', () => ({
  getTabSnapshot: mocks.getTabSnapshot,
  getSingleTabSnapshot: mocks.getSingleTabSnapshot,
  getBucket: mocks.getBucket,
}));

vi.mock('../../globalTabs', () => ({
  findGlobalTab: mocks.findGlobalTab,
  getGlobalTabs: mocks.getGlobalTabs,
  getActiveGlobalTabId: mocks.getActiveGlobalTabId,
}));

describe('mergeSidebarWindowBack', () => {
  let setDetached: ReturnType<typeof vi.fn>;
  let mergeBack: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    ephemeralTesting.reset();
    mocks.getTabSnapshot.mockReset();
    mocks.getSingleTabSnapshot.mockReset().mockReturnValue(null);
    mocks.getBucket.mockReset().mockReturnValue({ tabs: [], activeTabId: null });
    mocks.findGlobalTab.mockReset().mockReturnValue(null);
    mocks.getGlobalTabs.mockReset().mockReturnValue([]);
    mocks.getActiveGlobalTabId.mockReset().mockReturnValue(null);
    mocks.isSidebarTabWindow.mockReset().mockReturnValue(false);
    setDetached = vi.fn().mockResolvedValue({ detached: false, lastOpen: true, open: false });
    mergeBack = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      rightSidebarWindow: { setDetached },
      sidebarTabWindow: { mergeBack },
    };
  });

  afterEach(() => {
    ephemeralTesting.reset();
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

  it('forwards ephemeral pluginFilePreview and clears local entry when merging a popped-out task or global tab back', async () => {
    mocks.isSidebarTabWindow.mockReturnValue(true);
    const fileOpenerAuth = {
      filePath: '/repo/docs/spec.docx',
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      approvalToken: 'approved:v1',
    };

    mocks.getBucket.mockReturnValue({
      tabs: [
        {
          id: 'tab-task-1',
          kind: 'plugin-task',
          state: { instanceId: 'sim', resourceViewId: 'board' },
        },
      ],
    });
    setEphemeralPluginResourceInput(
      taskPluginResourceKey('session-1', 'sim', 'board'),
      'sim',
      { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      'approved:v1',
      fileOpenerAuth,
    );

    await mergeSidebarWindowBack('session-1', 'tab-task-1');

    expect(mergeBack).toHaveBeenCalledWith({
      tabId: 'tab-task-1',
      snapshot: null,
      pluginFilePreview: {
        instanceId: 'sim',
        resourceViewId: 'board',
        scope: 'task',
        resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
        fileOpenerAuth,
      },
    });
    expect(
      readEphemeralPluginFilePreviewPayload({
        sessionId: 'session-1',
        instanceId: 'sim',
        resourceViewId: 'board',
      }),
    ).toBeNull();

    mergeBack.mockClear();
    mocks.findGlobalTab.mockReturnValue({
      id: 'g_sim_view_viewer',
      kind: 'plugin-view',
      state: { instanceId: 'sim', resourceViewId: 'viewer' },
    });
    setEphemeralPluginResourceInput(
      globalPluginResourceKey('sim', 'viewer'),
      'sim',
      { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      'approved:v1',
      fileOpenerAuth,
    );

    await mergeSidebarWindowBack(null, 'g_sim_view_viewer');

    expect(mergeBack).toHaveBeenCalledWith({
      tabId: 'g_sim_view_viewer',
      snapshot: null,
      pluginFilePreview: {
        instanceId: 'sim',
        resourceViewId: 'viewer',
        scope: 'global',
        resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
        fileOpenerAuth,
      },
    });
    expect(
      readEphemeralPluginFilePreviewPayload({
        sessionId: null,
        instanceId: 'sim',
        resourceViewId: 'viewer',
      }),
    ).toBeNull();
  });

  it('forwards ephemeral pluginFilePreviews and clears local entries on whole-sidebar merge even when snapshot is null', async () => {
    mocks.getTabSnapshot.mockReturnValue(null);
    const fileOpenerAuth = {
      filePath: '/repo/docs/spec.docx',
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      approvalToken: 'approved:v1',
    };
    setEphemeralPluginResourceInput(
      taskPluginResourceKey('session-1', 'org:sim', 'board'),
      'org:sim',
      { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      'approved:v1',
      fileOpenerAuth,
    );
    setEphemeralPluginResourceInput(
      globalPluginResourceKey('org:sim', 'viewer'),
      'org:sim',
      { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      'approved:v1',
      fileOpenerAuth,
    );

    await mergeSidebarWindowBack('session-1');

    expect(setDetached).toHaveBeenCalledWith(false, {
      snapshots: [],
      pluginFilePreviews: [
        {
          sessionId: 'session-1',
          instanceId: 'org:sim',
          resourceViewId: 'board',
          scope: 'task',
          resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
          fileOpenerAuth,
        },
        {
          sessionId: null,
          instanceId: 'org:sim',
          resourceViewId: 'viewer',
          scope: 'global',
          resourceInput: { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
          fileOpenerAuth,
        },
      ],
    });
    expect(
      readEphemeralPluginFilePreviewPayload({
        sessionId: 'session-1',
        instanceId: 'org:sim',
        resourceViewId: 'board',
      }),
    ).toBeNull();
    expect(
      readEphemeralPluginFilePreviewPayload({
        sessionId: null,
        instanceId: 'org:sim',
        resourceViewId: 'viewer',
      }),
    ).toBeNull();
  });

  it('preserves local ephemeral pluginFilePreviews when whole-sidebar merge fails', async () => {
    mocks.getTabSnapshot.mockReturnValue(null);
    setDetached.mockRejectedValueOnce(new Error('merge failed'));
    const fileOpenerAuth = {
      filePath: '/repo/docs/spec.docx',
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      approvalToken: 'approved:v1',
    };
    setEphemeralPluginResourceInput(
      taskPluginResourceKey('session-1', 'sim', 'board'),
      'sim',
      { path: 'docs/spec.docx', filePath: '/repo/docs/spec.docx' },
      'approved:v1',
      fileOpenerAuth,
    );

    await expect(mergeSidebarWindowBack('session-1')).rejects.toThrow('merge failed');
    expect(
      readEphemeralPluginFilePreviewPayload({
        sessionId: 'session-1',
        instanceId: 'sim',
        resourceViewId: 'board',
      }),
    ).not.toBeNull();
  });

  it('prioritizes the active and live hosted previews when more than 20 ephemeral entries exist', async () => {
    mocks.getTabSnapshot.mockReturnValue(null);
    const makeAuth = (idx: number) => ({
      filePath: `/repo/docs/file-${idx}.docx`,
      workingDir: '/repo',
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      approvalToken: 'approved:v1',
    });
    for (let i = 1; i <= 25; i++) {
      setEphemeralPluginResourceInput(
        taskPluginResourceKey(`session-${i}`, 'sim', 'board'),
        'sim',
        { path: `docs/file-${i}.docx`, filePath: `/repo/docs/file-${i}.docx` },
        'approved:v1',
        makeAuth(i),
      );
    }
    mocks.getBucket.mockReturnValue({
      activeTabId: 'tab-active-3',
      tabs: [
        {
          id: 'tab-active-3',
          kind: 'plugin-task',
          state: { instanceId: 'sim', resourceViewId: 'board' },
        },
      ],
    });

    await mergeSidebarWindowBack('session-3');

    expect(setDetached).toHaveBeenCalledTimes(1);
    const [, handoff] = setDetached.mock.calls[0] as [
      boolean,
      { snapshots: unknown[]; pluginFilePreviews: Array<{ sessionId: string | null }> },
    ];
    expect(handoff.pluginFilePreviews).toHaveLength(20);
    expect(handoff.pluginFilePreviews[0]?.sessionId).toBe('session-3');
    expect(handoff.pluginFilePreviews[1]?.sessionId).toBe('session-25');
  });
});
