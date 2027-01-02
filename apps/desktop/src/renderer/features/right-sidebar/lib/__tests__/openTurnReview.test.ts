import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  addOrFocusSingletonTab: vi.fn(),
  ensureHydrated: vi.fn(),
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
  patchTabState: mocks.patchTabState,
}));

vi.mock('../detachedSidebarRouting', () => ({
  routeSidebarCommand: mocks.routeSidebarCommand,
}));

vi.mock('../sidebarCommands', () => ({
  requestRightSidebarVisibility: mocks.requestRightSidebarVisibility,
}));

import { openTurnReview } from '../openTurnReview';

describe('openTurnReview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.routeSidebarCommand.mockResolvedValue('attached');
    mocks.addOrFocusSingletonTab.mockResolvedValue({ id: 'review-tab' });
    mocks.ensureHydrated.mockResolvedValue(undefined);
    mocks.captureSidebarSelection.mockReturnValue(() => true);
    mocks.patchTabState.mockImplementation(
      async (_sessionId: string, _tabId: string, update: (current: unknown) => unknown) =>
        update({
          diffsExpanded: false,
          branchBaseRef: 'origin/release',
          turnTarget: { legacy: true },
        }),
    );
  });

  it('writes a descriptor and independent jump target into the singleton review tab', async () => {
    await openTurnReview('worker-session', ['set-1'], {
      hostSessionId: 'lead-session',
      selectedDiffId: 'unstaged:src/a.ts',
      selectedPath: 'src/a.ts',
      requestNonce: 12,
    });

    expect(mocks.ensureHydrated).toHaveBeenCalledWith('lead-session');
    expect(mocks.addOrFocusSingletonTab).toHaveBeenCalledWith('lead-session', 'review', null);
    const update = mocks.patchTabState.mock.calls[0]?.[2] as (
      current: unknown,
    ) => Record<string, unknown>;
    expect(
      update({
        diffsExpanded: false,
        branchBaseRef: 'origin/release',
        turnTarget: { legacy: true },
      }),
    ).toEqual({
      diffsExpanded: false,
      branchBaseRef: 'origin/release',
      descriptor: {
        kind: 'turn-set',
        changeSetIds: ['set-1'],
        targetSessionId: 'worker-session',
      },
      messageSnapshot: {
        kind: 'turn-set',
        changeSetIds: ['set-1'],
        targetSessionId: 'worker-session',
      },
      jumpTarget: {
        diffId: 'unstaged:src/a.ts',
        path: 'src/a.ts',
        nonce: 12,
      },
    });
    expect(mocks.requestRevealSessionTab).toHaveBeenCalledExactlyOnceWith('lead-session', 'review-tab');
  });

  it('does not reveal locally when routed to the detached sidebar window', async () => {
    mocks.routeSidebarCommand.mockResolvedValue('routed');
    await openTurnReview('worker-session', ['set-1'], { hostSessionId: 'lead-session' });
    expect(mocks.ensureHydrated).not.toHaveBeenCalled();
    expect(mocks.requestRevealSessionTab).not.toHaveBeenCalled();
    expect(mocks.requestRightSidebarVisibility).toHaveBeenCalledWith('open', {
      sessionId: 'lead-session',
    });
  });

  it('skips revealing when selection changes while tab writes are pending', async () => {
    let current = true;
    mocks.captureSidebarSelection.mockReturnValueOnce(() => current);
    mocks.patchTabState.mockImplementationOnce(async () => {
      current = false;
    });
    await openTurnReview('worker-session', ['set-1'], { hostSessionId: 'lead-session' });
    expect(mocks.requestRevealSessionTab).not.toHaveBeenCalled();
  });

  it('skips revealing when the host target becomes stale', async () => {
    let targetCurrent = true;
    mocks.addOrFocusSingletonTab.mockImplementationOnce(async () => {
      targetCurrent = false;
      return { id: 'review-tab' };
    });
    await openTurnReview('worker-session', ['set-1'], {
      hostSessionId: 'lead-session',
      isTargetCurrent: (id) => id === 'lead-session' && targetCurrent,
    });
    expect(mocks.requestRevealSessionTab).not.toHaveBeenCalled();
  });
});
