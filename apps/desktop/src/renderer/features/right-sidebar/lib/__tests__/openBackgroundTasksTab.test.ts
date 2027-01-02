import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  addOrFocusSingletonTab: vi.fn(),
  ensureHydrated: vi.fn(),
  getBucket: vi.fn(),
  patchTabState: vi.fn(),
  routeSidebarCommand: vi.fn(),
  requestRightSidebarVisibility: vi.fn(),
  captureSidebarSelection: vi.fn<() => () => boolean>(() => () => true),
  requestRevealSessionTab: vi.fn(),
}));

vi.mock('../../globalTabs', () => ({
  captureSidebarSelection: mocks.captureSidebarSelection,
  requestRevealSessionTab: mocks.requestRevealSessionTab,
}));

vi.mock('../../store', () => ({
  addOrFocusSingletonTab: mocks.addOrFocusSingletonTab,
  ensureHydrated: mocks.ensureHydrated,
  getBucket: mocks.getBucket,
  patchTabState: mocks.patchTabState,
}));

vi.mock('../detachedSidebarRouting', () => ({
  routeSidebarCommand: mocks.routeSidebarCommand,
}));

vi.mock('../sidebarCommands', () => ({
  requestRightSidebarVisibility: mocks.requestRightSidebarVisibility,
}));

import { openBackgroundTasksTab } from '../openBackgroundTasksTab';

describe('openBackgroundTasksTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.routeSidebarCommand.mockResolvedValue('attached');
    mocks.ensureHydrated.mockResolvedValue(undefined);
    mocks.getBucket.mockReturnValue({ tabs: [] });
    mocks.addOrFocusSingletonTab.mockResolvedValue({ id: 'tasks-tab' });
    mocks.patchTabState.mockResolvedValue(undefined);
    mocks.captureSidebarSelection.mockReturnValue(() => true);
  });

  it('reveals a newly created background tasks tab in attached mode', async () => {
    await openBackgroundTasksTab('s1', { focusTaskId: 'task-1' });

    expect(mocks.ensureHydrated).toHaveBeenCalledWith('s1');
    expect(mocks.addOrFocusSingletonTab).toHaveBeenCalledWith('s1', 'background-tasks', {
      focusTaskId: 'task-1',
      focusTaskKind: null,
      focusTaskTitle: null,
      focusTaskCommand: null,
    });
    expect(mocks.patchTabState).not.toHaveBeenCalled();
    expect(mocks.requestRevealSessionTab).toHaveBeenCalledExactlyOnceWith('s1', 'tasks-tab');
    expect(mocks.requestRightSidebarVisibility).toHaveBeenCalledWith('open', { sessionId: 's1' });
  });

  it('patches an existing tab and reveals it after the write completes', async () => {
    const order: string[] = [];
    mocks.getBucket.mockReturnValue({ tabs: [{ id: 'tasks-tab', kind: 'background-tasks' }] });
    mocks.patchTabState.mockImplementationOnce(async () => {
      order.push('patch');
    });
    mocks.requestRevealSessionTab.mockImplementationOnce(() => {
      order.push('reveal');
    });

    await openBackgroundTasksTab('s1', {
      focusTaskId: 'bash-1',
      focusTaskKind: 'bash',
      focusTaskTitle: 'Build',
      focusTaskCommand: 'pnpm build',
    });

    expect(order).toEqual(['patch', 'reveal']);
    expect(mocks.requestRevealSessionTab).toHaveBeenCalledExactlyOnceWith('s1', 'tasks-tab');
  });

  it('does not reveal locally when routed to the detached sidebar window', async () => {
    mocks.routeSidebarCommand.mockResolvedValue('routed');

    await openBackgroundTasksTab('s1', { focusTaskId: 'task-1' });

    expect(mocks.ensureHydrated).not.toHaveBeenCalled();
    expect(mocks.requestRevealSessionTab).not.toHaveBeenCalled();
    expect(mocks.requestRightSidebarVisibility).toHaveBeenCalledWith('open', { sessionId: 's1' });
  });

  it('returns early without revealing when routing is busy', async () => {
    mocks.routeSidebarCommand.mockResolvedValue('busy');

    await openBackgroundTasksTab('s1');

    expect(mocks.ensureHydrated).not.toHaveBeenCalled();
    expect(mocks.requestRevealSessionTab).not.toHaveBeenCalled();
    expect(mocks.requestRightSidebarVisibility).not.toHaveBeenCalled();
  });

  it('skips revealing when selection changes during async routing', async () => {
    let current = true;
    const route = Promise.withResolvers<'attached'>();
    mocks.captureSidebarSelection.mockReturnValueOnce(() => current);
    mocks.routeSidebarCommand.mockReturnValueOnce(route.promise);

    const pending = openBackgroundTasksTab('s1', { focusTaskId: 'task-1' });
    current = false;
    route.resolve('attached');
    await pending;

    expect(mocks.requestRevealSessionTab).not.toHaveBeenCalled();
  });

  it('skips revealing when selection changes while patching an existing tab', async () => {
    let current = true;
    mocks.getBucket.mockReturnValue({ tabs: [{ id: 'tasks-tab', kind: 'background-tasks' }] });
    mocks.captureSidebarSelection.mockReturnValueOnce(() => current);
    mocks.patchTabState.mockImplementationOnce(async () => {
      current = false;
    });

    await openBackgroundTasksTab('s1', { focusTaskId: 'task-1' });

    expect(mocks.requestRevealSessionTab).not.toHaveBeenCalled();
  });

  it('skips revealing when the target becomes stale', async () => {
    let targetCurrent = true;
    mocks.addOrFocusSingletonTab.mockImplementationOnce(async () => {
      targetCurrent = false;
      return { id: 'tasks-tab' };
    });

    await openBackgroundTasksTab('s1', {
      isTargetCurrent: (id) => id === 's1' && targetCurrent,
    });

    expect(mocks.requestRevealSessionTab).not.toHaveBeenCalled();
  });
});
