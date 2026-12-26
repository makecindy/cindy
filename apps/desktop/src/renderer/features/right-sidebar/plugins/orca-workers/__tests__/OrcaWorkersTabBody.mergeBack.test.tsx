// @vitest-environment jsdom

import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withOrcaTabLifecycle } from '@/features/cc-agent/lib/orcaWorkersRevealRetry';
import { OrcaWorkersTabBody } from '../OrcaWorkersTabBody';
import { revealOrcaWorkersTab, type OrcaWorkersState } from '../actions';
import { _resetStore, closeTab, ensureHydrated, getBucket, importTabSnapshot, setTabCloseInterceptor } from '../../../store';

const mocks = vi.hoisted(() => ({
  sessions: [] as { id: string; orcaRole: string | null }[],
  getSession: vi.fn(),
  panelProps: null as Record<string, unknown> | null,
  requestStop: vi.fn(),
}));

vi.mock('@/lib/sessionService', () => ({ get: mocks.getSession }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => true }));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    getByFilter: () => mocks.sessions,
    ensureByFilter: async () => undefined,
    subscribe: () => () => undefined,
  },
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  remoteProjectsStore: {
    getVisibleMergedRemoteSessions: () => [],
    subscribe: () => () => undefined,
  },
}));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: () => undefined,
}));
vi.mock('@/hooks/useWindowVisible', () => ({
  useWindowVisible: () => true,
  useDocumentVisible: () => true,
}));
vi.mock('@/features/cc-agent/hooks/useOrcaWorkerAttentionWatcher', () => ({
  useOrcaWorkerAttentionByLeadIds: vi.fn(),
}));
vi.mock('@/features/cc-agent/hooks/useStopOrcaCollab', () => ({
  useStopOrcaCollabWithoutNavigation: () => ({ requestStop: mocks.requestStop }),
}));
vi.mock('@/features/cc-agent/hooks/workerProjectionStore', () => ({
  useWorkerProjectionOwner: vi.fn(),
  revalidateActiveWorkersProjection: vi.fn(),
  revalidateActiveWorkerSettings: vi.fn(),
}));
vi.mock('@/features/cc-agent/OrcaWorkerPanel', () => ({
  OrcaWorkerPanel: (props: Record<string, unknown>) => {
    mocks.panelProps = props;
    return null;
  },
}));

const ctx = {
  tabId: 'orca-tab',
  sessionId: 'lead-1',
  workdir: '/projects/lead',
  remoteHostId: null,
  deviceLinkDeviceId: null,
  patchState: vi.fn(),
  onVisibilityChange: vi.fn(),
  setCloseInterceptor: (interceptor: Parameters<typeof setTabCloseInterceptor>[1]) =>
    setTabCloseInterceptor('orca-tab', interceptor),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function orcaTabState(): OrcaWorkersState {
  return getBucket('lead-1').tabs.find((tab) => tab.id === 'orca-tab')?.state as OrcaWorkersState;
}

function panelProp<T>(name: string): T {
  return mocks.panelProps?.[name] as T;
}

describe('OrcaWorkersTabBody', () => {
  let setDetached: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const held = new Map<string, Promise<void>>();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
      request: async (name: string, options: LockOptions, run: (lock: unknown) => Promise<void>) => {
        while (held.has(name)) {
          if (options.ifAvailable) return run(null);
          await held.get(name);
        }
        const released = deferred<void>();
        held.set(name, released.promise);
        try { await run({ name }); } finally {
          held.delete(name);
          released.resolve();
        }
      },
    } });
    _resetStore();
    mocks.panelProps = null;
    mocks.sessions = [{ id: ctx.sessionId, orcaRole: 'lead' }];
    mocks.getSession.mockReset();
    mocks.requestStop.mockReset();
    setDetached = vi.fn().mockResolvedValue({ detached: false, lastOpen: true, open: false });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'darwin',
      rightSidebarWindow: { setDetached },
    };
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(navigator, 'locks');
    _resetStore();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('uses the Lead model from the host snapshot after the managed route is detached', () => {
    const lead = { id: ctx.sessionId, orcaRole: 'lead', agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai' };
    const routedLead = { ...lead, modelGroupBinding: { selection: { type: 'route', id: 'lead-route' } } };
    mocks.sessions = [routedLead];
    const view = render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    expect(panelProp('leadModel')).toMatchObject({ model: 'gpt-5.4', modelGroup: 'lead-route' });

    const detachedLead = { ...lead, modelGroupBinding: null };
    mocks.sessions = [detachedLead];
    view.rerender(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    expect(panelProp('leadModel')).toMatchObject({ model: 'gpt-5.4', providerId: 'openai' });
    expect(panelProp('leadModel')).not.toHaveProperty('modelGroup', 'lead-route');
  });

  it('honors the stop confirmation when a local Buddy Lead is absent from the task list (#14955)', async () => {
    importTabSnapshot({
      sessionId: 'lead-1',
      tabs: [{ id: 'orca-tab', kind: 'orca-workers', state: {} }],
      activeTabId: 'orca-tab',
      persistable: false,
    });
    mocks.sessions = [];
    mocks.getSession.mockResolvedValue({ id: 'lead-1', source: 'bot', orcaRole: 'lead' });
    mocks.requestStop.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);

    await act(() => closeTab('lead-1', 'orca-tab'));
    expect(mocks.requestStop).toHaveBeenCalledOnce();
    expect(getBucket('lead-1').activeTabId).toBe('orca-tab');

    await act(() => closeTab('lead-1', 'orca-tab'));
    expect(mocks.requestStop).toHaveBeenCalledTimes(2);
    expect(getBucket('lead-1').tabs).toEqual([]);
  });

  it.each(['while open', 'before restore'])('removes the tab when the team ends %s and persists the next active tab', async timing => {
    const restored = [
      { id: 'orca-tab', kind: 'orca-workers', state: {} },
      { id: 'files', kind: 'file-tree', state: {} },
    ];
    let rows = restored;
    let activeTabId = 'orca-tab';
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.localDb = {
      rightSidebarTabs: {
        list: async () => ({ tabs: rows, activeTabId }),
        close: async ({ id }: { id: string }) => { rows = rows.filter(tab => tab.id !== id); },
        setActive: async ({ id }: { id: string }) => { activeTabId = id; },
      },
    };
    await ensureHydrated(ctx.sessionId);
    if (timing === 'before restore') mocks.sessions = [];
    mocks.getSession.mockResolvedValue({ id: ctx.sessionId, orcaRole: null });
    const view = render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    if (timing === 'while open') {
      expect(getBucket(ctx.sessionId).activeTabId).toBe('orca-tab');
      expect(mocks.getSession).not.toHaveBeenCalled();
      mocks.sessions = [{ id: ctx.sessionId, orcaRole: null }];
      view.rerender(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    }
    await waitFor(() => expect(activeTabId).toBe('files'));
    view.unmount();
    _resetStore();
    await ensureHydrated(ctx.sessionId);
    expect(getBucket(ctx.sessionId)).toMatchObject({ tabs: [restored[1]], activeTabId: 'files' });
  });

  it('keeps the newly revealed tab selected while enabling the first Worker', async () => {
    importTabSnapshot({
      sessionId: ctx.sessionId,
      tabs: [{ id: 'files', kind: 'file-tree', state: {} }],
      activeTabId: 'files',
      persistable: false,
    });
    mocks.sessions = [{ id: ctx.sessionId, orcaRole: null }];
    mocks.getSession.mockResolvedValue({ id: ctx.sessionId, orcaRole: null });
    const enabled = deferred<void>();
    const revealed = deferred<void>();
    const opening = withOrcaTabLifecycle(ctx.sessionId, 'enable', async () => {
      await revealOrcaWorkersTab(ctx.sessionId);
      revealed.resolve();
      await enabled.promise;
    });
    await revealed.promise;
    const tabId = getBucket(ctx.sessionId).activeTabId!;
    try {
      await act(async () => { render(<OrcaWorkersTabBody ctx={{ ...ctx, tabId }} state={{}} active />); });
      expect(getBucket(ctx.sessionId).tabs.find(tab => tab.id === tabId)?.kind).toBe('orca-workers');
      expect(getBucket(ctx.sessionId).activeTabId).toBe(tabId);
    } finally {
      enabled.resolve();
      await opening;
    }
  });

  it('keeps the Buddy tab when closed during first Worker creation', async () => {
    mocks.sessions = [];
    mocks.getSession.mockResolvedValue({ id: ctx.sessionId, source: 'bot', orcaRole: null });
    const enabled = deferred<void>();
    const revealed = deferred<void>();
    const opening = withOrcaTabLifecycle(ctx.sessionId, 'enable', async () => {
      await revealOrcaWorkersTab(ctx.sessionId);
      revealed.resolve();
      await enabled.promise;
    });
    await revealed.promise;
    const tabId = getBucket(ctx.sessionId).activeTabId!;
    const revealContext = {
      ...ctx,
      tabId,
      setCloseInterceptor: (interceptor: Parameters<typeof setTabCloseInterceptor>[1]) =>
        setTabCloseInterceptor(tabId, interceptor),
    };
    mocks.requestStop.mockResolvedValue(false);
    render(<OrcaWorkersTabBody ctx={revealContext} state={{}} active />);
    const closing = closeTab(ctx.sessionId, tabId);
    try {
      await act(async () => {});
      expect(getBucket(ctx.sessionId).activeTabId).toBe(tabId);
      expect(mocks.requestStop).not.toHaveBeenCalled();
    } finally {
      mocks.getSession.mockResolvedValue({ id: ctx.sessionId, source: 'bot', orcaRole: 'lead' });
      enabled.resolve();
      await opening;
      await act(() => closing);
    }
    expect(mocks.requestStop).toHaveBeenCalledOnce();
    expect(getBucket(ctx.sessionId).activeTabId).toBe(tabId);
  });

  it('keeps the tab if the lead role was enabled after the list snapshot', async () => {
    importTabSnapshot({
      sessionId: ctx.sessionId,
      tabs: [{ id: ctx.tabId, kind: 'orca-workers', state: {} }],
      activeTabId: ctx.tabId,
      persistable: false,
    });
    mocks.sessions = [{ id: ctx.sessionId, orcaRole: null }];
    mocks.getSession.mockResolvedValue({ id: ctx.sessionId, orcaRole: 'lead' });
    await act(async () => { render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />); });
    expect(getBucket(ctx.sessionId).activeTabId).toBe(ctx.tabId);
  });

  it('hands the Worker selection intent to the main window with the memory-only tab snapshot', async () => {
    importTabSnapshot({
      sessionId: 'lead-1',
      tabs: [{ id: 'orca-tab', kind: 'orca-workers', state: {} }],
      activeTabId: 'orca-tab',
      persistable: false,
    });
    render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);

    act(() => {
      panelProp<(sessionId: string) => void>('onViewWorkerInMainWindow')('worker-s1');
      panelProp<(revision: number) => void>('onFocusWorkerSessionIdConsumed')(1);
    });

    await waitFor(() => expect(setDetached).toHaveBeenCalledTimes(2));
    expect(setDetached).toHaveBeenNthCalledWith(1, false, undefined, 'prepare');
    expect(setDetached).toHaveBeenNthCalledWith(2, false, {
      snapshots: [
        {
          sessionId: 'lead-1',
          tabs: [
            {
              id: 'orca-tab',
              kind: 'orca-workers',
              state: { focusWorkerSessionId: 'worker-s1', focusWorkerHintRevision: 1 },
            },
          ],
          activeTabId: 'orca-tab',
          persistable: false,
        },
      ],
    });
  });

  it('merges a persisted session only after the intent is written', async () => {
    const upsertDone = deferred<{ ok: true }>();
    const upsert = vi.fn(() => upsertDone.promise);
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.localDb = {
      rightSidebarTabs: {
        list: vi.fn().mockResolvedValue({
          tabs: [{ id: 'orca-tab', kind: 'orca-workers', state: {} }],
          activeTabId: 'orca-tab',
        }),
        upsert,
      },
    };
    await ensureHydrated('lead-1');
    render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);

    act(() => {
      panelProp<(sessionId: string) => void>('onViewWorkerInMainWindow')('worker-s1');
    });

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'orca-tab',
        sessionId: 'lead-1',
        state: { focusWorkerSessionId: 'worker-s1', focusWorkerHintRevision: 1 },
      }),
    );
    expect(setDetached).not.toHaveBeenCalled();

    await act(async () => upsertDone.resolve({ ok: true }));
    await waitFor(() => expect(setDetached).toHaveBeenCalledWith(false, undefined));
  });

  it('consumes the skipped intent after a failed merge and lets the user retry', async () => {
    importTabSnapshot({
      sessionId: 'lead-1',
      tabs: [{ id: 'orca-tab', kind: 'orca-workers', state: {} }],
      activeTabId: 'orca-tab',
      persistable: false,
    });
    setDetached.mockImplementationOnce(async () => ({ detached: true, lastOpen: true, open: true }))
      .mockRejectedValueOnce(new Error('merge failed'));
    render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);

    act(() => {
      panelProp<(sessionId: string) => void>('onViewWorkerInMainWindow')('worker-s1');
      panelProp<(revision: number) => void>('onFocusWorkerSessionIdConsumed')(1);
    });
    await waitFor(() => expect(setDetached).toHaveBeenCalledTimes(3));
    expect(setDetached).toHaveBeenNthCalledWith(3, false, undefined, 'cancel');
    await waitFor(() =>
      expect(orcaTabState()).toMatchObject({
        focusWorkerSessionId: null,
        focusWorkerHintRevision: 1,
      }),
    );

    act(() => {
      panelProp<(sessionId: string) => void>('onViewWorkerInMainWindow')('worker-s1');
    });
    await waitFor(() => expect(setDetached).toHaveBeenCalledTimes(5));
    expect(orcaTabState()).toMatchObject({
      focusWorkerSessionId: 'worker-s1',
      focusWorkerHintRevision: 2,
    });
  });
});
