// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sharedTaskHostPeer } from '@cindy/device-link';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { OrcaWorkerPanel } from '../OrcaWorkerPanel';
import { requestNewWorkerFromShortcut, requestNewWorkerWhenPanelVisible } from '../lib/newWorkerShortcut';
import { OrcaWorkersTabBody } from '../../right-sidebar/plugins/orca-workers/OrcaWorkersTabBody';

const mocks = vi.hoisted(() => ({
  hardLimit: 2,
  translate: null as ((key: string) => string) | null,
  refreshCreationState: vi.fn(),
  setCreateOpen: vi.fn(),
  toastError: vi.fn(),
  toolbarProps: {} as Record<string, unknown>,
  createProps: {} as Record<string, unknown>,
  sessionViewProps: null as Record<string, unknown> | null,
  remotePaneProps: null as Record<string, unknown> | null,
  selection: {} as Record<string, unknown>,
  selectionInput: null as Record<string, unknown> | null,
  sessions: [] as Array<{ id: string; agentDeviceId?: string | null; orcaRole?: 'lead' }>,
  sessionsLoading: false,
  sidebarWindow: false,
  windowVisible: true,
  watchAttention: vi.fn(),
  refreshProjection: vi.fn(),
  refreshSettings: vi.fn(),
  registerActiveViewedSession: vi.fn(),
  clearSessionAttention: vi.fn(),
  getSessionAttentionKind: vi.fn(),
  getRemoteSessionActivity: vi.fn(),
  workerAgentInput: null as Record<string, unknown> | null,
  workerAgentDevices: {
    leadAgentDeviceId: 'agent-pc' as string | null,
    devices: [{ deviceId: 'agent-pc', name: 'Agent PC' }] as Array<{ deviceId: string; name: string }> | undefined,
  },
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => vi.fn(),
}));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => mocks.translate ? mocks.translate(key) : key }),
}));
vi.mock('@/hooks/useAgentIslandSettings', () => ({ isAgentIslandSupported: () => false }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => mocks.sidebarWindow }));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    getByFilter: () => (mocks.sessionsLoading ? null : mocks.sessions),
    findById: (id: string) => mocks.sessions.find(session => session.id === id) ?? null,
    ensureByFilter: async () => undefined,
    subscribe: () => () => undefined,
  },
}));
const origins = vi.hoisted(() => {
  const map = new Map<string, string>();
  const listeners = new Set<() => void>();
  return {
    map,
    store: {
      getVisibleMergedRemoteSessions: () => [],
      getSessionDeviceId: (sessionId: string) => map.get(sessionId),
      pinSessionOrigin: (deviceId: string, sessionId: string) => {
        map.set(sessionId, deviceId);
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  };
});
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: origins.store,
  getSessionDeviceId: origins.store.getSessionDeviceId,
}));
vi.mock('@/hooks/useWindowVisible', () => ({
  useWindowVisible: () => mocks.windowVisible,
  useDocumentVisible: () => true,
}));
vi.mock('@/lib/sessionAttentionStore', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/sessionAttentionStore')>(),
  registerActiveViewedSession: mocks.registerActiveViewedSession,
  clearSessionAttention: mocks.clearSessionAttention,
  getSessionAttentionKind: mocks.getSessionAttentionKind,
  useSessionAttentionKind: (sessionId: string) =>
    mocks.getSessionAttentionKind(sessionId),
}));
vi.mock('@/features/device-link/remoteSessionActivityStore', async importOriginal => ({
  ...await importOriginal<typeof import('@/features/device-link/remoteSessionActivityStore')>(),
  getRemoteSessionActivity: mocks.getRemoteSessionActivity,
  useRemoteSessionActivity: (sessionId: string, deviceId?: string | null) =>
    mocks.getRemoteSessionActivity(sessionId, deviceId),
}));
beforeEach(() => {
  mocks.registerActiveViewedSession.mockReset().mockReturnValue(vi.fn());
  mocks.clearSessionAttention.mockReset().mockReturnValue(true);
  mocks.getSessionAttentionKind.mockReset();
  mocks.getRemoteSessionActivity.mockReset();
});
vi.mock('../hooks/useOrcaWorkerAttentionWatcher', () => ({
  useOrcaWorkerAttentionByLeadIds: mocks.watchAttention,
}));
vi.mock('../hooks/useStopOrcaCollab', () => ({
  useStopOrcaCollabWithoutNavigation: () => ({ requestStop: vi.fn() }),
}));
vi.mock('../hooks/workerProjectionStore', async importOriginal => ({
  ...await importOriginal<typeof import('../hooks/workerProjectionStore')>(),
  useWorkerProjectionOwner: vi.fn(),
  revalidateActiveWorkersProjection: mocks.refreshProjection,
  revalidateActiveWorkerSettings: mocks.refreshSettings,
}));
vi.mock('../../right-sidebar/plugins/orca-workers/actions', () => ({
  clearOrcaWorkersSelectionIntent: vi.fn(),
  consumeOrcaWorkersFocusHint: vi.fn(),
  consumeOrcaWorkersSearchJump: vi.fn(),
  writeOrcaWorkersFocusIntent: vi.fn(),
}));
vi.mock('../../right-sidebar/lib/mergeSidebarWindowBack', () => ({
  mergeSidebarWindowBack: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError } }));
vi.mock('../CCAgentSessionView', () => ({
  CCAgentSessionView: (props: Record<string, unknown>) => {
    mocks.sessionViewProps = { ...props, originAtMount: origins.map.get(props.sessionIdProp as string) ?? null };
    return null;
  },
}));
vi.mock('../hooks/useWorkerAgentDevices', () => ({
  useWorkerAgentDevices: (input: Record<string, unknown>) => {
    mocks.workerAgentInput = input;
    return mocks.workerAgentDevices;
  },
}));
vi.mock('../CreateWorkerPopover', () => ({
  CreateWorkerPopover: (props: Record<string, unknown>) => {
    mocks.createProps = props;
    return null;
  },
}));
vi.mock('../RemoteWorkerSessionPane', () => ({
  RemoteWorkerSessionPane: (props: Record<string, unknown>) => {
    mocks.remotePaneProps = props;
    return null;
  },
}));
vi.mock('../RolePillDropdown', () => ({
  WorkerListToolbar: (props: Record<string, unknown>) => {
    mocks.toolbarProps = props;
    return props.trailingActions as ReactNode;
  },
}));
vi.mock('../hooks/useOrcaWorkerSelection', () => ({
  useOrcaWorkerSelection: (input: Record<string, unknown>) => {
    mocks.selectionInput = input;
    return {
    workers: [],
    focusedWorker: null,
    activeWorkerCount: 0,
    softLimit: 1,
    hardLimit: mocks.hardLimit,
    refresh: vi.fn(),
    refreshCreationState: mocks.refreshCreationState,
    selectedWorkerRecord: null,
    selectedWorkerId: null,
    workerSessionId: null,
    createOpen: false,
    setCreateOpen: mocks.setCreateOpen,
    editWorker: null,
    handleOpenEditWorker: vi.fn(),
    handleCloseEditWorker: vi.fn(),
    handleUpdateWorker: vi.fn(),
    handleCreateWorker: vi.fn(),
    handleSwitchFocus: vi.fn(),
    handleArchiveWorker: vi.fn(),
    workerPermissionMode: 'auto',
    ...mocks.selection,
    };
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('OrcaWorkerPanel New Maker shortcut', () => {
  beforeEach(() => {
    mocks.hardLimit = 2;
    mocks.refreshCreationState.mockReset();
    mocks.setCreateOpen.mockReset();
    mocks.toastError.mockReset();
    mocks.toolbarProps = {};
  });

  afterEach(() => {
    cleanup();
  });

  it.each([undefined, '0'])('opens the toolbar create form in single mode and exposes append behind the team switch (%s)', async flag => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', flag);
    try {
      mocks.refreshCreationState.mockResolvedValue({
        status: 'applied',
        hardLimit: 5,
        workers: [{
          workerId: 'existing', sessionId: 'existing-session', teamId: 'team', leadSessionId: 'lead-1',
          role: 'developer', label: 'developer', agent: 'codex', model: 'codex/gpt-5.5', status: 'idle',
        }],
      });
      render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);

      await act(async () => (mocks.toolbarProps.onOpenCreate as () => void)());
      expect(mocks.setCreateOpen).toHaveBeenCalledExactlyOnceWith(true);
      expect(mocks.createProps.openInSingleMode).toBe(flag === '0');
      if (flag !== '0') {
        expect(mocks.createProps.appendTeam).toMatchObject({
          id: 'team',
          existingMembers: [{ id: 'existing' }],
        });
        expect(mocks.createProps.teamEnable).toMatchObject({ onSubmit: expect.any(Function) });
      } else {
        expect(mocks.createProps.appendTeam).toBeUndefined();
        expect(mocks.createProps.teamEnable).toBeUndefined();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('acknowledges the second completed worker only when its split pane opens', async () => {
    const primary = { workerId: 'a', sessionId: 'session-a', role: 'Primary', focused: true };
    const secondary = { workerId: 'b', sessionId: 'session-b', role: 'Secondary', focused: false, status: 'done' };
    const acknowledgeDoneWorker = vi.fn(async () => true);
    const refresh = vi.fn();
    mocks.selection = {
      workers: [primary, secondary], focusedWorker: primary, selectedWorkerRecord: primary,
      selectedWorkerId: 'a', workerSessionId: 'session-a', acknowledgeDoneWorker, refresh,
    };
    const view = render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);
    expect(acknowledgeDoneWorker).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'orca.split.expandSplitWorkers' })); });
    expect(acknowledgeDoneWorker).toHaveBeenCalledExactlyOnceWith('b');
    expect(refresh).toHaveBeenCalledOnce();
    mocks.selection = {};
  });

  it('keeps the old primary in the secondary pane when focusing the secondary among three Workers', () => {
    const primary = { workerId: 'a', sessionId: 'session-a', role: 'Primary', focused: true };
    const secondary = { workerId: 'b', sessionId: 'session-b', role: 'Secondary', focused: false };
    const third = { workerId: 'c', sessionId: 'session-c', role: 'Third', focused: false };
    const handleSwitchFocus = vi.fn();
    mocks.selection = {
      workers: [secondary, third, primary],
      focusedWorker: primary,
      selectedWorkerRecord: primary,
      selectedWorkerId: 'a',
      workerSessionId: 'session-a',
      handleSwitchFocus,
    };
    const view = render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);
    fireEvent.click(view.getByRole('button', { name: 'orca.split.expandSplitWorkers' }));
    expect(view.getByText('Primary').compareDocumentPosition(view.getByText('Secondary')))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    act(() => (mocks.toolbarProps.onSwitchFocus as (id: string) => void)('b'));
    expect(handleSwitchFocus).toHaveBeenCalledExactlyOnceWith('b');
    mocks.selection = {
      ...mocks.selection,
      selectedWorkerRecord: secondary,
      selectedWorkerId: 'b',
      workerSessionId: 'session-b',
    };
    view.rerender(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);
    expect(view.getByText('Secondary').compareDocumentPosition(view.getByText('Primary')))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(view.queryByText('Third')).toBeNull();
    mocks.selection = {};
    mocks.sessionViewProps = null;
  });

  it('opens the existing create dialog only from the visible collaboration panel', async () => {
    mocks.refreshCreationState.mockResolvedValue({
      status: 'applied',
      workers: [],
      hardLimit: 2,
  translate: null as ((key: string) => string) | null,
    });
    render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    await expect(requestNewWorkerFromShortcut()).resolves.toBe(true);
    expect(mocks.refreshCreationState).toHaveBeenCalledOnce();
    expect(mocks.setCreateOpen).toHaveBeenCalledWith(true);
  });

  it('does not open a visible panel for a different Lead', async () => {
    mocks.refreshCreationState.mockResolvedValue({ status: 'applied', workers: [], hardLimit: 2 });
    render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    await expect(requestNewWorkerFromShortcut('lead-2')).resolves.toBe(false);
    expect(mocks.refreshCreationState).not.toHaveBeenCalled();
    await expect(requestNewWorkerFromShortcut('lead-1')).resolves.toBe(true);
    expect(mocks.setCreateOpen).toHaveBeenCalledWith(true);
  });

  it('opens the requested Lead form when its collapsed panel becomes visible', async () => {
    mocks.refreshCreationState.mockResolvedValue({ status: 'applied', workers: [], hardLimit: 2 });
    const panel = render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible={false} />);
    const request = requestNewWorkerWhenPanelVisible('lead-1', () => true);
    panel.rerender(<OrcaWorkerPanel leadSessionId="lead-2" viewVisible />);
    expect(mocks.setCreateOpen).not.toHaveBeenCalled();
    panel.rerender(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    await expect(request).resolves.toBe(true);
    expect(mocks.refreshCreationState).toHaveBeenCalledOnce();
    expect(mocks.setCreateOpen).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('drops the deferred form request when its source is no longer current', async () => {
    const panel = render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible={false} />);
    let current = true;
    const request = requestNewWorkerWhenPanelVisible('lead-1', () => current);
    current = false;
    panel.rerender(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    await expect(request).resolves.toBe(false);
    expect(mocks.refreshCreationState).not.toHaveBeenCalled();
    expect(mocks.setCreateOpen).not.toHaveBeenCalled();
  });

  it('consumes the shortcut without opening when the refreshed team is at the hard limit', async () => {
    mocks.hardLimit = 1;
    mocks.refreshCreationState.mockResolvedValue({
      status: 'applied',
      workers: [{ status: 'running' }],
      hardLimit: 1,
    });
    render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    await expect(requestNewWorkerFromShortcut()).resolves.toBe(true);
    expect(mocks.setCreateOpen).not.toHaveBeenCalled();
  });

  it('consumes the shortcut and reports an error when authoritative creation state cannot be refreshed', async () => {
    mocks.refreshCreationState.mockResolvedValue({
      status: 'failed',
      workers: [],
      hardLimit: null,
    });
    render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    await expect(requestNewWorkerFromShortcut()).resolves.toBe(true);
    expect(mocks.setCreateOpen).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith(
      'newChat.collaboration.createWorkerRefreshFailed',
    );
  });

  it('does not retain an in-flight shortcut after the visible panel unmounts', async () => {
    const pending = deferred<{ status: 'applied'; workers: []; hardLimit: number }>();
    mocks.refreshCreationState.mockReturnValue(pending.promise);
    const panel = render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);

    const request = requestNewWorkerFromShortcut();
    await waitFor(() => expect(mocks.refreshCreationState).toHaveBeenCalledOnce());
    panel.unmount();
    await act(async () => pending.resolve({ status: 'applied', workers: [], hardLimit: 2 }));

    await expect(request).resolves.toBe(true);
    expect(mocks.setCreateOpen).not.toHaveBeenCalled();
    await expect(requestNewWorkerFromShortcut()).resolves.toBe(false);
  });
});

describe('OrcaWorkerPanel settings navigation wiring', () => {
  afterEach(() => {
    cleanup();
  });

  it('omits settings navigation for device-link controlled leads', () => {
    render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId="dev-1" viewVisible />);
    expect(mocks.toolbarProps.onOpenSettings).toBeUndefined();
  });

  it('wires settings navigation for local leads', () => {
    render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);
    expect(mocks.toolbarProps.onOpenSettings).toBeTypeOf('function');
    expect(mocks.toolbarProps.onEditWorker).toBeTypeOf('function');
  });

  it('fails closed for unresolved device ownership', () => {
    render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);
    expect(mocks.toolbarProps.onOpenSettings).toBeUndefined();
    expect(mocks.toolbarProps.onEditWorker).toBeUndefined();
    expect(mocks.createProps.pluginEnginesEnabled).toBe(false);
    expect(mocks.createProps.projectSelectionEnabled).toBe(false);
  });

  it.each([
    ['local', { deviceId: null, sshRemote: false }, true],
    ['remote device-link', { deviceId: 'dev-1', sshRemote: false }, true],
    ['unresolved', { deviceId: undefined, sshRemote: false }, false],
    ['ssh', { deviceId: null, sshRemote: true }, false],
    ['shared task peer', { deviceId: sharedTaskHostPeer('st-1', 'dev-1'), sshRemote: false }, false],
  ] as const)('gates CreateWorkerPopover pluginEnginesEnabled for %s lead', (_label, props, expected) => {
    render(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible {...props} />);
    expect(mocks.createProps.pluginEnginesEnabled).toBe(expected);
    expect(mocks.createProps.projectSelectionEnabled).toBe(props.deviceId !== undefined);
  });
});

describe('OrcaWorkerPanel worker on another computer', () => {
  afterEach(() => {
    cleanup();
    mocks.selection = {};
    mocks.sessionViewProps = null;
    mocks.remotePaneProps = null;
  });

  const remoteWorker = {
    workerId: 'w-1',
    sessionId: 'proxy-1',
    role: 'transcriber',
    agent: 'claude-code',
    model: 'm',
    effort: null,
    label: null,
    status: 'running',
    focused: true,
    idleSince: null,
    executionDevice: {
      deviceId: 'mac-mini',
      remoteSessionId: 'remote-1',
      deviceName: 'Mac mini',
      reachable: true,
      workingDir: '/Users/demo/Interviews',
    },
  };

  it('shows the task on the execution device instead of the local proxy task', () => {
    mocks.selection = {
      workers: [remoteWorker],
      focusedWorker: remoteWorker,
      selectedWorkerRecord: remoteWorker,
      selectedWorkerId: 'w-1',
      workerSessionId: 'proxy-1',
    };
    render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);
    expect(mocks.sessionViewProps).toBeNull();
    expect(mocks.remotePaneProps).toMatchObject({
      leadSessionId: 'lead-1',
      device: remoteWorker.executionDevice,
    });
  });

  it('keeps local workers on the local task view', () => {
    const localWorker: Record<string, unknown> = { ...remoteWorker };
    delete localWorker.executionDevice;
    mocks.selection = {
      workers: [localWorker],
      focusedWorker: localWorker,
      selectedWorkerRecord: localWorker,
      selectedWorkerId: 'w-1',
      workerSessionId: 'proxy-1',
    };
    render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);
    expect(mocks.remotePaneProps).toBeNull();
    expect(mocks.sessionViewProps).toMatchObject({ sessionIdProp: 'proxy-1' });
    expect(origins.map.has('proxy-1')).toBe(false);
  });

  it('routes a remote Lead\'s same-device workers to that device before the task view mounts', () => {
    origins.map.clear();
    const localWorker: Record<string, unknown> = { ...remoteWorker };
    delete localWorker.executionDevice;
    const sibling = { ...localWorker, workerId: 'w-2', sessionId: 'proxy-2', focused: false };
    const elsewhere = { ...remoteWorker, workerId: 'w-3', sessionId: 'proxy-3', focused: false };
    const known = { ...localWorker, workerId: 'w-4', sessionId: 'proxy-known', focused: false };
    origins.map.set('proxy-known', 'mac-mini');
    mocks.selection = {
      workers: [localWorker, sibling, elsewhere, known],
      focusedWorker: localWorker,
      selectedWorkerRecord: localWorker,
      selectedWorkerId: 'w-1',
      workerSessionId: 'proxy-1',
    };
    render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId="studio" viewVisible />);
    expect(mocks.sessionViewProps).toMatchObject({ sessionIdProp: 'proxy-1', originAtMount: 'studio' });
    expect(origins.map.get('proxy-2')).toBe('studio');
    expect(origins.map.has('proxy-3')).toBe(false);
    expect(origins.map.get('proxy-known')).toBe('mac-mini');
    origins.map.clear();
  });

  it('offers execution devices for a confirmed local or controlled Lead independently of its Agent location', () => {
    const { rerender } = render(
      <OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} agentDeviceId={null} viewVisible />,
    );
    expect(mocks.createProps.executionDevicesEnabled).toBe(true);
    rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} agentDeviceId={null} sshRemote viewVisible />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(false);
    rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId="dev-1" agentDeviceId={null} viewVisible />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(true);
    rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId="dev-1" agentDeviceId={null} sshRemote viewVisible />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(false);
    rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={sharedTaskHostPeer('st-1', 'dev-1')} viewVisible />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(false);
    rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} agentDeviceId="agent-pc" viewVisible />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(true);
    rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(true);
    rerender(<OrcaWorkerPanel leadSessionId="lead-1" viewVisible />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(false);
  });

  it("hands the Lead's Agent location and the other computers to the Worker dialog", () => {
    const { rerender } = render(
      <OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} agentDeviceId="agent-pc" viewVisible />,
    );
    expect(mocks.workerAgentInput).toMatchObject({ controlledDeviceId: null, leadAgentDeviceId: 'agent-pc' });
    expect(mocks.createProps).toMatchObject({
      leadAgentDeviceId: 'agent-pc',
      actualLeadAgentDeviceId: 'agent-pc',
      remoteAgentDevices: [{ deviceId: 'agent-pc', name: 'Agent PC' }],
    });
    const previousDevices = mocks.workerAgentDevices;
    mocks.workerAgentDevices = { leadAgentDeviceId: null, devices: undefined };
    rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId="dev-1" agentDeviceId="self-pc" viewVisible />);
    expect(mocks.createProps).toMatchObject({
      leadAgentDeviceId: null,
      actualLeadAgentDeviceId: 'self-pc',
      remoteAgentDevices: undefined,
    });
    mocks.workerAgentDevices = previousDevices;
    rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId="dev-1" viewVisible />);
    expect(mocks.workerAgentInput).toMatchObject({ controlledDeviceId: undefined });
    expect(mocks.createProps.actualLeadAgentDeviceId).toBe('unknown');
  });
});

describe('OrcaWorkerPanel in the separate sidebar window', () => {
  const localWorker = {
    workerId: 'w-1',
    sessionId: 'worker-s1',
    role: 'developer',
    agent: 'claude-code',
    model: 'm',
    effort: null,
    label: null,
    status: 'running',
    focused: true,
    idleSince: null,
  };

  function selectWorker(worker: Record<string, unknown>) {
    mocks.selection = {
      workers: [worker],
      focusedWorker: worker,
      selectedWorkerRecord: worker,
      selectedWorkerId: worker.workerId,
      workerSessionId: worker.sessionId,
    };
  }

  beforeEach(() => {
    mocks.sidebarWindow = true;
    mocks.sessionViewProps = null;
    mocks.remotePaneProps = null;
  });

  afterEach(() => {
    cleanup();
    mocks.sidebarWindow = false;
    mocks.selection = {};
    mocks.sessionViewProps = null;
    mocks.remotePaneProps = null;
  });

  it('shows a main-window entry instead of mounting the Worker conversation', () => {
    selectWorker(localWorker);
    const onViewWorkerInMainWindow = vi.fn();
    const view = render(
      <OrcaWorkerPanel
        leadSessionId="lead-1"
        deviceId={null}
        viewVisible
        onViewWorkerInMainWindow={onViewWorkerInMainWindow}
      />,
    );

    expect(mocks.sessionViewProps).toBeNull();
    expect(mocks.remotePaneProps).toBeNull();
    expect(view.getByText('orca.split.workerHiddenInSeparateWindow')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'orca.split.viewWorkerInMainWindow' }));
    expect(onViewWorkerInMainWindow).toHaveBeenCalledWith('worker-s1');
    expect(mocks.selectionInput).toMatchObject({ viewVisible: false });
    expect(mocks.toolbarProps.clearAttentionWhenVisible).toBe(false);
  });

  it('does not mount the remote Worker pane either', () => {
    selectWorker({
      ...localWorker,
      executionDevice: {
        deviceId: 'mac-mini',
        remoteSessionId: 'remote-1',
        deviceName: 'Mac mini',
        reachable: true,
      },
    });
    const view = render(
      <OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible onViewWorkerInMainWindow={vi.fn()} />,
    );

    expect(mocks.remotePaneProps).toBeNull();
    expect(mocks.sessionViewProps).toBeNull();
    expect(view.getByText('orca.split.workerHiddenInSeparateWindow')).toBeTruthy();
  });

  it('keeps the waiting placeholder when no Worker is selected', () => {
    const view = render(
      <OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible onViewWorkerInMainWindow={vi.fn()} />,
    );

    expect(view.getByText('orca.split.waitingForWorker')).toBeTruthy();
    expect(view.queryByText('orca.split.workerHiddenInSeparateWindow')).toBeNull();
  });

  it('still embeds the Worker conversation in the main window', () => {
    mocks.sidebarWindow = false;
    selectWorker(localWorker);
    const view = render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);

    expect(mocks.sessionViewProps).toMatchObject({ sessionIdProp: 'worker-s1' });
    expect(view.queryByText('orca.split.workerHiddenInSeparateWindow')).toBeNull();
    expect(mocks.selectionInput).toMatchObject({ viewVisible: true });
    expect(mocks.toolbarProps.clearAttentionWhenVisible).toBe(true);
  });
});

describe('OrcaWorkerPanel embedded Worker completion attention', () => {
  const localWorker = {
    workerId: 'w-1',
    sessionId: 'worker-s1',
    role: 'developer',
    agent: 'claude-code',
    model: 'm',
    effort: null,
    label: null,
    status: 'running',
    focused: true,
    idleSince: null,
  };
  const remoteWorker = {
    ...localWorker,
    sessionId: 'proxy-1',
    executionDevice: {
      deviceId: 'mac-mini',
      remoteSessionId: 'remote-1',
      deviceName: 'Mac mini',
      reachable: true,
      workingDir: '/Users/demo/Interviews',
    },
  };
  const select = (worker: Record<string, unknown>) => {
    mocks.selection = {
      workers: [worker],
      focusedWorker: worker,
      selectedWorkerRecord: worker,
      selectedWorkerId: worker.workerId,
      workerSessionId: worker.sessionId,
    };
  };

  afterEach(() => {
    cleanup();
    setCurrentAuthDeviceId(null);
    mocks.selection = {};
    mocks.sessionViewProps = null;
    mocks.remotePaneProps = null;
  });

  it('clears local done attention for a Worker running on this computer under a remote Lead', () => {
    setCurrentAuthDeviceId('this-device');
    const release = vi.fn();
    const selfWorker = {
      ...localWorker,
      sessionId: 'proxy-on-lead',
      executionDevice: {
        deviceId: 'this-device',
        remoteSessionId: 'local-worker-session',
        deviceName: 'This computer',
        reachable: true,
        workingDir: '/projects/demo',
      },
    };
    mocks.getSessionAttentionKind.mockImplementation((sessionId: string) =>
      sessionId === 'local-worker-session' ? 'done' : undefined);
    mocks.registerActiveViewedSession.mockReturnValue(release);
    select(selfWorker);
    render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId="lead-device" viewVisible />);

    expect(mocks.registerActiveViewedSession).toHaveBeenCalledExactlyOnceWith('local-worker-session', undefined);
    expect(mocks.getSessionAttentionKind).toHaveBeenCalledWith('local-worker-session');
    expect(mocks.clearSessionAttention).toHaveBeenCalledExactlyOnceWith('local-worker-session', { intent: 'passive' });
  });

  it('registers the shown local Worker, passively clears done attention, and releases on hide', () => {
    const release = vi.fn();
    mocks.registerActiveViewedSession.mockReturnValue(release);
    mocks.getSessionAttentionKind.mockImplementation((sessionId: string) =>
      sessionId === 'worker-s1' ? 'done' : undefined);
    select(localWorker);
    const view = render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);

    expect(mocks.registerActiveViewedSession).toHaveBeenCalledExactlyOnceWith('worker-s1', undefined);
    expect(mocks.getSessionAttentionKind).toHaveBeenCalledWith('worker-s1');
    expect(mocks.clearSessionAttention).toHaveBeenCalledExactlyOnceWith('worker-s1', { intent: 'passive' });

    view.rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible={false} />);
    expect(release).toHaveBeenCalledOnce();
    expect(mocks.clearSessionAttention).toHaveBeenCalledOnce();
  });

  it('releases the active viewed registration when unmounted while visible', () => {
    const release = vi.fn();
    mocks.registerActiveViewedSession.mockReturnValue(release);
    select(localWorker);
    const view = render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);

    expect(mocks.registerActiveViewedSession).toHaveBeenCalledExactlyOnceWith('worker-s1', undefined);
    view.unmount();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(['awaiting', 'error', undefined])('keeps %s local attention uncleared', kind => {
    mocks.getSessionAttentionKind.mockReturnValue(kind);
    select(localWorker);
    render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);

    expect(mocks.registerActiveViewedSession).toHaveBeenCalledOnce();
    expect(mocks.clearSessionAttention).not.toHaveBeenCalled();
  });

  it('registers the remote Worker session and passively clears completed attention with its device id', () => {
    const release = vi.fn();
    const completed = { phase: 'completed', attention: true };
    mocks.registerActiveViewedSession.mockReturnValue(release);
    mocks.getRemoteSessionActivity.mockImplementation((sessionId: string, deviceId: string) =>
      sessionId === 'remote-1' && deviceId === 'mac-mini' ? completed : undefined);
    select(remoteWorker);
    const view = render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);

    expect(mocks.registerActiveViewedSession).toHaveBeenCalledExactlyOnceWith('remote-1', 'mac-mini');
    expect(mocks.getRemoteSessionActivity).toHaveBeenCalledWith('remote-1', 'mac-mini');
    expect(mocks.clearSessionAttention).toHaveBeenCalledExactlyOnceWith('remote-1', {
      intent: 'passive',
      deviceId: 'mac-mini',
    });

    view.rerender(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible={false} />);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    { phase: 'completed', attention: false },
    { phase: 'running', attention: true },
    { phase: 'needs-interaction', attention: true },
    { phase: 'error', attention: true },
  ])('does not clear remote Worker activity for %o', activity => {
    mocks.getRemoteSessionActivity.mockReturnValue(activity);
    select(remoteWorker);
    render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);

    expect(mocks.registerActiveViewedSession).toHaveBeenCalledOnce();
    expect(mocks.clearSessionAttention).not.toHaveBeenCalled();
  });

  it('uses the remote device id for a same-device Worker viewed under a remote Lead', () => {
    const release = vi.fn();
    const completed = { phase: 'completed', attention: true };
    mocks.registerActiveViewedSession.mockReturnValue(release);
    mocks.getRemoteSessionActivity.mockImplementation((sessionId: string, deviceId: string) =>
      sessionId === 'worker-s1' && deviceId === 'studio' ? completed : undefined);
    select(localWorker);
    render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId="studio" viewVisible />);

    expect(mocks.registerActiveViewedSession).toHaveBeenCalledExactlyOnceWith('worker-s1', 'studio');
    expect(mocks.clearSessionAttention).toHaveBeenCalledExactlyOnceWith('worker-s1', {
      intent: 'passive',
      deviceId: 'studio',
    });
  });
});

describe('OrcaWorkerPanel split pane headers', () => {
  beforeEach(() => {
    mocks.sidebarWindow = false;
    mocks.translate = (key: string) => {
      if (key === 'orca.createWorker.templates.developer.name') return '开发';
      if (key === 'orca.createWorker.templates.reviewer.name') return '审查';
      return key;
    };
  });

  afterEach(() => {
    mocks.translate = null;
    mocks.selection = {};
    cleanup();
  });

  it('shows localized and disambiguated worker names in split pane headers', () => {
    const first = {
      workerId: 'w-1',
      sessionId: 'worker-s1',
      role: 'developer',
      agent: 'codex',
      model: 'gpt-5.5',
      effort: null,
      label: 'developer-2',
      status: 'idle',
      focused: true,
      idleSince: null,
    };
    const second = {
      workerId: 'w-2',
      sessionId: 'proxy-2',
      role: 'reviewer',
      agent: 'claude',
      model: 'claude-opus-5-5',
      effort: null,
      label: 'reviewer',
      status: 'idle',
      focused: false,
      idleSince: null,
      executionDevice: {
        deviceId: 'studio',
        remoteSessionId: 'remote-2',
        deviceName: 'Mac Studio',
        reachable: true,
        workingDir: null,
      },
    };
    mocks.selection = {
      workers: [first, second],
      focusedWorker: first,
      selectedWorkerRecord: first,
      selectedWorkerId: first.workerId,
      workerSessionId: first.sessionId,
    };
    const view = render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);
    fireEvent.click(view.getByRole('button', { name: 'orca.split.expandSplitWorkers' }));
    expect(view.getByText('开发 2')).toBeTruthy();
    expect(view.getByText('审查')).toBeTruthy();
  });

  it('shows custom built-in label and remote primary header consistently in split view', () => {
    const first = {
      workerId: 'w-1',
      sessionId: 'proxy-1',
      role: 'developer',
      agent: 'codex',
      model: 'gpt-5.5',
      effort: null,
      label: 'frontend',
      status: 'idle',
      focused: true,
      idleSince: null,
      executionDevice: {
        deviceId: 'studio',
        remoteSessionId: 'remote-1',
        deviceName: 'Mac Studio',
        reachable: true,
        workingDir: null,
      },
    };
    const second = {
      workerId: 'w-2',
      sessionId: 'worker-s2',
      role: 'developer',
      agent: 'codex',
      model: 'gpt-5.5',
      effort: null,
      label: 'developer-2',
      status: 'idle',
      focused: false,
      idleSince: null,
    };
    mocks.selection = {
      workers: [first, second],
      focusedWorker: first,
      selectedWorkerRecord: first,
      selectedWorkerId: first.workerId,
      workerSessionId: first.sessionId,
    };
    const view = render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);
    fireEvent.click(view.getByRole('button', { name: 'orca.split.expandSplitWorkers' }));
    expect(view.getByText('开发 #frontend')).toBeTruthy();
    expect(view.getByText('开发 2')).toBeTruthy();
  });

  it('distinguishes same-name Bots in split pane headers', () => {
    const bot = { id: 'review-buddy', name: '审阅伙伴', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet' };
    const first = {
      workerId: 'w-1',
      sessionId: 'worker-s1',
      role: 'developer',
      agent: 'codex',
      model: 'gpt-5.5',
      effort: null,
      label: 'developer',
      bot,
      status: 'idle',
      focused: true,
      idleSince: null,
    };
    const second = {
      ...first,
      workerId: 'w-2',
      sessionId: 'worker-s2',
      role: 'reviewer',
      label: 'reviewer',
      focused: false,
    };
    mocks.selection = {
      workers: [first, second],
      focusedWorker: first,
      selectedWorkerRecord: first,
      selectedWorkerId: first.workerId,
      workerSessionId: first.sessionId,
    };
    const view = render(<OrcaWorkerPanel leadSessionId="lead-1" deviceId={null} viewVisible />);
    fireEvent.click(view.getByRole('button', { name: 'orca.split.expandSplitWorkers' }));
    expect(view.getByText('审阅伙伴 #developer')).toBeTruthy();
    expect(view.getByText('审阅伙伴 #reviewer')).toBeTruthy();
  });
});

describe('OrcaWorkersTabBody Lead Agent context', () => {
  const ctx = {
    tabId: 'orca-tab',
    sessionId: 'lead-1',
    workdir: '/projects/lead',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    patchState: vi.fn(),
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: vi.fn(() => vi.fn()),
  };

  beforeEach(() => {
    mocks.windowVisible = true;
    mocks.watchAttention.mockClear();
    mocks.refreshProjection.mockClear();
    mocks.refreshSettings.mockClear();
    mocks.sessions = [];
    mocks.sessionsLoading = false;
    mocks.sidebarWindow = false;
    mocks.createProps = {};
    mocks.selection = {};
    mocks.setCreateOpen.mockReset();
    mocks.refreshCreationState.mockResolvedValue({
      status: 'applied', workers: [], hardLimit: 2,
    });
  });

  afterEach(() => {
    cleanup();
    mocks.sidebarWindow = false;
  });

  it('keeps detached attention watching while hidden and refreshes only on visibility', () => {
    mocks.sidebarWindow = true;
    mocks.sessions = [{ id: 'lead-1', orcaRole: 'lead' }];
    mocks.windowVisible = false;
    const view = render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    expect(mocks.watchAttention).toHaveBeenLastCalledWith(['lead-1'], undefined);
    expect(mocks.toolbarProps.clearAttentionWhenVisible).toBe(false);
    expect(mocks.refreshProjection).not.toHaveBeenCalled();
    expect(mocks.refreshSettings).not.toHaveBeenCalled();

    mocks.windowVisible = true;
    view.rerender(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    expect(mocks.watchAttention).toHaveBeenLastCalledWith(['lead-1'], 'lead-1');
    expect(mocks.toolbarProps.clearAttentionWhenVisible).toBe(false);
    expect(mocks.refreshProjection).toHaveBeenCalledWith('lead-1');
    expect(mocks.refreshSettings).toHaveBeenCalledWith('lead-1');

    view.rerender(<OrcaWorkersTabBody ctx={ctx} state={{}} active shellVisible={false} />);
    expect(mocks.watchAttention).toHaveBeenLastCalledWith(['lead-1'], undefined);
    expect(mocks.toolbarProps.clearAttentionWhenVisible).toBe(false);
  });

  it.each([false, true])('keeps execution devices available with a remote Agent (detached: %s)', async (detached) => {
    mocks.sidebarWindow = detached;
    mocks.sessions = [
      { id: 'other-lead', agentDeviceId: null, orcaRole: 'lead' },
      { id: 'lead-1', agentDeviceId: 'agent-pc', orcaRole: 'lead' },
    ];
    const { rerender } = render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(true);
    expect(mocks.createProps.onCreate).toBeTypeOf('function');
    await act(async () => (mocks.toolbarProps.onOpenCreate as () => void)());
    await waitFor(() => expect(mocks.setCreateOpen).toHaveBeenCalledWith(true));

    mocks.sessions = [{ id: 'lead-1', agentDeviceId: null, orcaRole: 'lead' }];
    rerender(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(true);
  });

  it('keeps execution devices independent of pending Lead Agent metadata', () => {
    mocks.sessionsLoading = true;
    const { rerender } = render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(true);
    expect(mocks.workerAgentInput?.controlledDeviceId).toBeUndefined();

    mocks.sessionsLoading = false;
    mocks.sessions = [{ id: 'lead-1', orcaRole: 'lead' }];
    rerender(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);
    expect(mocks.createProps.executionDevicesEnabled).toBe(true);
    expect(mocks.workerAgentInput?.controlledDeviceId).toBeNull();
  });
});
