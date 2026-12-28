// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { canShowOrcaLeadComposerTeam, OrcaLeadComposerTeam } from '../OrcaLeadComposerTeam';
import type { CreateWorkerPopoverProps } from '../CreateWorkerPopover';
import type { WorkerInfo, WorkersSnapshot } from '../hooks/workerProjectionStore';
import { getLeadWorkerCreationDialog } from '../useOrcaWorkerCreationDialog';

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  readRoster: vi.fn(),
  start: vi.fn(),
  view: vi.fn(),
  background: vi.fn(),
  dismiss: vi.fn(),
  toastError: vi.fn(),
  runs: [] as { leadSessionId: string; blocking: boolean }[],
  enableRun: { viewing: false } as { run?: unknown; viewing: boolean },
  viewId: '',
  settled: false,
  createSingle: vi.fn(),
  archive: vi.fn(),
  dialog: null as CreateWorkerPopoverProps | null,
  reveal: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, options?: { count?: number; name?: string }) =>
      options?.count !== undefined ? `${key}:${options.count}`
        : options?.name !== undefined ? `${key}:${options.name}`
          : key,
  }),
}));
vi.mock('../CreateWorkerPopover', () => ({
  CreateWorkerPopover: (props: CreateWorkerPopoverProps) => {
    mocks.dialog = props;
    return props.open ? <div role="dialog" /> : null;
  },
}));
vi.mock('../createSingleOrcaWorker', () => ({ createSingleOrcaWorker: mocks.createSingle }));
vi.mock('../OrcaTeamEnableDialog', () => ({
  useOrcaTeamEnableRun: (_lead: string, viewId: string) => {
    mocks.viewId = viewId;
    return mocks.enableRun;
  },
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError } }));
vi.mock('../OrcaTeamEnableProgress', () => ({ useOrcaTeamCanvasProgress: () => undefined }));
vi.mock('../orcaTeamEnableRun', () => ({
  createdTeamWorkerIds: () => ['worker'],
  isTeamEnableRunBlocking: (run: { blocking: boolean }) => run.blocking,
  isTeamEnableRunForSession: (run: { leadSessionId: string }, sessionId: string) => run.leadSessionId === sessionId,
  orcaTeamEnableRuns: {
    background: mocks.background, dismiss: mocks.dismiss, start: mocks.start, view: mocks.view,
    getSnapshot: () => ({ runs: mocks.runs, viewing: mocks.enableRun.viewing ? { run: mocks.enableRun.run, viewId: mocks.viewId } : null }),
    isCleanlyFinished: () => mocks.settled,
  },
}));
vi.mock('../orcaMemberCreation', () => ({ requestCreateOrcaMember: vi.fn() }));
vi.mock('@/features/right-sidebar/plugins/orca-workers/actions', () => ({ revealOrcaWorkersTab: mocks.reveal }));
vi.mock('../orcaMemberCreationState', async importOriginal => ({
  ...await importOriginal<typeof import('../orcaMemberCreationState')>(),
  readOrcaCreationRoster: mocks.readRoster,
}));
vi.mock('../hooks/workerProjectionStore', async importOriginal => ({
  ...await importOriginal<typeof import('../hooks/workerProjectionStore')>(),
  refreshWorkerCreationState: mocks.refresh,
}));

const existing = {
  workerId: 'worker', sessionId: 'worker-session', teamId: 'team', leadSessionId: 'lead',
  role: 'reviewer', label: 'reviewer', agent: 'codex', status: 'idle',
} satisfies Partial<WorkerInfo>;

function roster(workerStatus: WorkersSnapshot['workerStatus'], workers: WorkersSnapshot['workers'] = []): WorkersSnapshot {
  return { workerStatus, workers, softLimit: 2, hardLimit: 3, requestId: 0, updatedAt: 0 };
}

function team(snapshot = roster('applied'), leadSessionId = 'lead') {
  return <OrcaLeadComposerTeam key={leadSessionId} leadSessionId={leadSessionId} leadTitle="Lead" deviceId={null} roster={snapshot} />;
}

describe('Orca Lead composer team entry', () => {
  beforeEach(() => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', undefined);
    vi.clearAllMocks();
    mocks.runs = [];
    mocks.dialog = null;
    mocks.enableRun = { viewing: false };
    mocks.settled = false;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('only offers the chip to an operable Lead in a production build with team mode available', () => {
    const lead = { orcaRole: 'lead', status: 'active', remoteHostId: null } as const;
    expect(canShowOrcaLeadComposerTeam(lead, null, true)).toBe(true);
    expect(canShowOrcaLeadComposerTeam({ ...lead, orcaRole: null }, null, true)).toBe(false);
    expect(canShowOrcaLeadComposerTeam({ ...lead, orcaRole: 'worker' }, null, true)).toBe(false);
    expect(canShowOrcaLeadComposerTeam(lead, null, false)).toBe(false);
    expect(canShowOrcaLeadComposerTeam(lead, undefined, true)).toBe(false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    expect(canShowOrcaLeadComposerTeam(lead, null, true)).toBe(false);
  });

  it('offers the team entry to a local SSH Lead and keeps SSH-incompatible choices closed', async () => {
    const sshLead = { orcaRole: 'lead', status: 'active', remoteHostId: 'ssh-host-1' } as const;
    expect(canShowOrcaLeadComposerTeam(sshLead, null, true)).toBe(true);
    expect(canShowOrcaLeadComposerTeam(sshLead, 'host-b', true)).toBe(false);
    expect(canShowOrcaLeadComposerTeam(sshLead, sharedTaskHostPeer('shared', 'host-b'), true)).toBe(false);
    expect(canShowOrcaLeadComposerTeam({ ...sshLead, status: 'archived' as const }, null, true)).toBe(false);
    mocks.refresh.mockResolvedValue({ status: 'applied', workers: [existing], hardLimit: 3 });
    render(<OrcaLeadComposerTeam leadSessionId="lead" leadTitle="Lead" deviceId={null} sshRemote
      roster={roster('applied', [existing as WorkerInfo])} />);
    fireEvent.click(screen.getByRole('button', { name: 'orca.newTaskTeam.teamCount:1' }));
    await screen.findByRole('dialog');
    expect(mocks.dialog).toMatchObject({
      sshRemote: true,
      executionDevicesEnabled: false,
      projectSelectionEnabled: false,
      pluginEnginesEnabled: false,
      favoritesContext: {
        leadSessionId: 'lead', leadIsOnCurrentComputer: true, sshRemote: true, capabilities: null,
      },
    });
  });

  it('keeps the append dialog closed when Device Link controls an SSH Lead on another computer', async () => {
    mocks.refresh.mockResolvedValue({ status: 'applied', workers: [existing], hardLimit: 3 });
    render(<OrcaLeadComposerTeam leadSessionId="lead" leadTitle="Lead" deviceId="host-b" sshRemote
      roster={roster('applied', [existing as WorkerInfo])} />);
    fireEvent.click(screen.getByRole('button', { name: 'orca.newTaskTeam.teamCount:1' }));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('shows the plain label until the empty team is known and opens it without a sidebar', async () => {
    const view = render(team(roster('idle')));
    expect(screen.getByRole('button', { name: 'orca.teamMode.team' })).toBeTruthy();
    view.rerender(team());
    const entry = screen.getByRole('button', { name: 'orca.newTaskTeam.teamCount:0' });
    mocks.refresh.mockResolvedValue({ status: 'applied', workers: [], hardLimit: 3 });
    mocks.readRoster.mockResolvedValue({ teamId: 'empty-team', workers: [] });
    fireEvent.click(entry);
    await screen.findByRole('dialog');
    expect(mocks.readRoster).toHaveBeenCalledExactlyOnceWith('lead', null, { confirmEmptyTeam: true });
    expect(mocks.dialog).toMatchObject({ forceInitialTeamMode: true, appendTeam: { id: 'empty-team', existingMembers: [] } });
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.createSingle).not.toHaveBeenCalled();
  });

  it('opens the roster at the hard limit and blocks the submit handler', async () => {
    mocks.refresh.mockResolvedValue({ status: 'applied', workers: [existing], hardLimit: 1 });
    render(team(roster('applied', [existing as WorkerInfo])));
    fireEvent.click(screen.getByRole('button', { name: 'orca.newTaskTeam.teamCount:1' }));
    await screen.findByRole('dialog');
    expect(mocks.dialog).toMatchObject({
      teamModeLockReason: 'orca.teamView.hardLimit:1', appendTeam: { existingMembers: [{ id: 'worker' }] },
    });
    expect(mocks.dialog?.teamEnable?.onSubmit([], { members: [], pinnedDevices: [], customRoles: [] }, {
      lead: { name: 'Lead' }, devices: [], members: {},
    })).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('opens the shared team entry quietly only while the expected members are still active', async () => {
    mocks.refresh.mockResolvedValue({ status: 'applied', workers: [existing], hardLimit: 3 });
    render(team(roster('applied', [existing as WorkerInfo])));
    const open = getLeadWorkerCreationDialog('lead', null)!;
    let opened: boolean | undefined;
    await act(async () => { opened = await open('team', undefined, undefined, ['worker', 'archived']); });
    expect(opened).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    mocks.refresh.mockResolvedValueOnce({ status: 'failed' });
    await act(async () => { opened = await open('team', undefined, undefined, ['worker']); });
    expect(opened).toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();

    await act(async () => { opened = await open('team', undefined, undefined, ['worker']); });
    expect(opened).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(mocks.dialog).toMatchObject({ forceInitialTeamMode: true, appendTeam: { id: 'team', existingMembers: [{ id: 'worker' }] } });
    await act(async () => { opened = await open('team'); });
    expect(opened).toBe(false);
  });

  it('turns a finished append progress view into the team editor and leaves an unsettled one alone', async () => {
    const run = { leadSessionId: 'lead', blocking: false };
    mocks.refresh.mockResolvedValue({ status: 'applied', workers: [existing], hardLimit: 3 });
    mocks.enableRun = { run, viewing: true };
    const view = render(team(roster('applied', [existing as WorkerInfo])));
    await act(async () => {});
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.dismiss).not.toHaveBeenCalled();

    mocks.settled = true;
    view.rerender(team(roster('applied', [existing as WorkerInfo])));
    await waitFor(() => expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(run, mocks.viewId));
    expect(mocks.refresh).toHaveBeenCalledOnce();
    mocks.enableRun = { viewing: false };
    view.rerender(team(roster('applied', [existing as WorkerInfo])));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(mocks.view).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('drops a pending open when the source session changes', async () => {
    const pending = Promise.withResolvers<unknown>();
    mocks.refresh.mockReturnValue(pending.promise);
    const view = render(team());
    fireEvent.click(screen.getByRole('button'));
    view.rerender(team(roster('applied'), 'other-lead'));
    await act(async () => pending.resolve({ status: 'applied', workers: [existing], hardLimit: 3 }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(getLeadWorkerCreationDialog('lead', null)).toBeUndefined();
    expect(getLeadWorkerCreationDialog('other-lead', null)).toBeDefined();
  });

  it('reopens the running batch through the shared entry and skips the roster refresh', async () => {
    const run = { leadSessionId: 'lead', blocking: true };
    mocks.runs = [run];
    render(team());
    await act(async () => getLeadWorkerCreationDialog('lead', null)?.());
    expect(mocks.view).toHaveBeenCalledExactlyOnceWith(run, expect.any(String));
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('refreshes the existing cards and capacity after archiving a member on another computer', async () => {
    const other = { ...existing, workerId: 'other', sessionId: 'other-session',
      executionDevice: { deviceId: 'studio', deviceName: 'Studio', remoteSessionId: 'remote-worker' } };
    const refreshed = Promise.withResolvers<{ status: 'applied'; workers: Partial<WorkerInfo>[]; hardLimit: number }>();
    mocks.refresh.mockResolvedValueOnce({ status: 'applied', workers: [existing, other], hardLimit: 2 })
      .mockReturnValueOnce(refreshed.promise);
    mocks.archive.mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { localDb: { orcaWorkflows: { archiveWorker: mocks.archive } } });
    render(team());
    fireEvent.click(screen.getByRole('button'));
    await screen.findByRole('dialog');
    const submit = mocks.dialog!.teamEnable!.onSubmit;
    const draft = { members: [], pinnedDevices: [], customRoles: [] };
    const canvas = { lead: { name: 'Lead' }, devices: [], members: {} };
    const confirm = vi.fn().mockResolvedValue(true);

    let archived!: Promise<void>;
    await act(async () => { archived = mocks.dialog!.appendMemberArchive!.request('other', confirm); });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('orca.rolePill.archiveRemoteWorkerConfirmDesc'),
    }));
    expect(mocks.archive).toHaveBeenCalledExactlyOnceWith('lead', 'other');
    expect(mocks.dialog?.appendMemberArchive?.pending).toBe(true);
    expect(submit([], draft, canvas)).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();

    await act(async () => {
      refreshed.resolve({ status: 'applied', workers: [existing], hardLimit: 2 });
      await archived;
    });
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(mocks.dialog?.appendTeam?.existingMembers.map(member => member.id)).toEqual(['worker']);
    expect(mocks.dialog?.appendTeamLimits).toMatchObject({ activeCount: 1, hardLimit: 2 });
    expect(mocks.dialog?.teamModeLockReason).toBeUndefined();
    expect(submit([], draft, canvas)).toBe(false);
    mocks.dialog!.teamEnable!.onSubmit([], draft, canvas);
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedTeamId: 'team' }), draft, undefined, expect.any(Object));
  });

  it('closes the team editor and opens the chosen member session in the workers panel', async () => {
    const other = { ...existing, workerId: 'other', sessionId: 'other-session',
      executionDevice: { deviceId: 'studio', deviceName: 'Studio', remoteSessionId: 'remote-worker' } };
    mocks.refresh.mockResolvedValue({ status: 'applied', workers: [existing, other], hardLimit: 3 });
    mocks.reveal.mockResolvedValue('attached');
    render(team());
    fireEvent.click(screen.getByRole('button'));
    await screen.findByRole('dialog');
    expect(mocks.dialog?.appendMemberOpenSession).toBeTypeOf('function');
    act(() => mocks.dialog!.appendMemberOpenSession!('missing'));
    expect(mocks.reveal).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => mocks.dialog!.appendMemberOpenSession!('other'));
    expect(mocks.reveal).toHaveBeenCalledExactlyOnceWith('lead', { focusWorkerSessionId: 'other-session' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('blocks single-worker creation while an archive is pending', async () => {
    const other = { ...existing, workerId: 'other', sessionId: 'other-session' };
    const archive = Promise.withResolvers<void>();
    mocks.refresh.mockResolvedValueOnce({ status: 'applied', workers: [existing, other], hardLimit: 3 })
      .mockResolvedValueOnce({ status: 'applied', workers: [other], hardLimit: 3 });
    mocks.archive.mockReturnValueOnce(archive.promise);
    vi.stubGlobal('electronAPI', { localDb: { orcaWorkflows: { archiveWorker: mocks.archive } } });
    render(team());
    fireEvent.click(screen.getByRole('button'));
    await screen.findByRole('dialog');
    const member = {
      id: 'new-worker', displayName: 'tester',
      form: { role: 'tester', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '' },
    } as const;
    const draft = { members: [], pinnedDevices: [], customRoles: [] };
    const confirm = vi.fn().mockResolvedValue(true);

    let archived!: Promise<void>;
    await act(async () => { archived = mocks.dialog!.appendMemberArchive!.request('worker', confirm); });
    expect(mocks.archive).toHaveBeenCalledExactlyOnceWith('lead', 'worker');
    expect(mocks.dialog?.appendMemberArchive?.pending).toBe(true);
    expect(mocks.dialog!.onSingleSubmit!(member, draft)).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();

    await act(async () => {
      archive.resolve();
      await archived;
    });
    expect(mocks.dialog?.appendTeamLimits).toMatchObject({ activeCount: 1, hardLimit: 3 });
    mocks.start.mockReturnValueOnce({ id: 'single-run' });
    await act(async () => {
      expect(mocks.dialog!.onSingleSubmit!(member, draft)).toBe(true);
    });
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ expectedTeamId: 'team', members: [member], single: true }),
      draft, expect.any(Function), expect.objectContaining({ viewId: undefined }),
    );
  });

  it.each(['ended', 'replaced'])('closes the append panel when archiving the last member leaves the team %s', async (outcome) => {
    const replacement = { ...existing, workerId: 'replacement', sessionId: 'replacement-session', teamId: 'new-team' };
    mocks.refresh.mockResolvedValueOnce({ status: 'applied', workers: [existing], hardLimit: 3 })
      .mockResolvedValueOnce({ status: 'applied', workers: outcome === 'ended' ? [] : [replacement], hardLimit: 3 });
    mocks.archive.mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { localDb: { orcaWorkflows: { archiveWorker: mocks.archive } } });
    render(team());
    fireEvent.click(screen.getByRole('button'));
    await screen.findByRole('dialog');
    const submit = mocks.dialog!.teamEnable!.onSubmit;
    const confirm = vi.fn().mockResolvedValue(true);
    await act(async () => mocks.dialog!.appendMemberArchive!.request('worker', confirm));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('newChat.collaboration.archiveWorkerConfirmDesc'),
    }));
    expect(mocks.archive).toHaveBeenCalledExactlyOnceWith('lead', 'worker');
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(submit([], { members: [], pinnedDevices: [], customRoles: [] }, { lead: { name: 'Lead' }, devices: [], members: {} })).toBe(false);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('uses the latest roster when a deferred archive runs after saving member edits', async () => {
    const other = { ...existing, workerId: 'other', sessionId: 'other-session', role: 'developer', label: 'developer' };
    const renamed = { ...existing, role: 'developer', label: 'dev-renamed' };
    const updateWorker = vi.fn().mockResolvedValue({ ok: true, workerId: 'worker', role: 'developer', label: 'dev-renamed' });
    mocks.refresh
      .mockResolvedValueOnce({ status: 'applied', workers: [existing, other], hardLimit: 3 })
      .mockResolvedValueOnce({ status: 'applied', workers: [renamed, other], hardLimit: 3 })
      .mockResolvedValueOnce({ status: 'applied', workers: [renamed], hardLimit: 3 });
    mocks.archive.mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { localDb: { orcaWorkflows: { archiveWorker: mocks.archive, updateWorker } } });
    render(team());
    fireEvent.click(screen.getByRole('button'));
    await screen.findByRole('dialog');

    const staleArchive = mocks.dialog!.appendMemberArchive!.request;
    await act(async () => {
      expect(await mocks.dialog!.appendMemberEdit!('worker', { role: 'developer', label: 'dev-renamed' })).toBe(true);
    });
    const confirmRenamed = vi.fn().mockResolvedValue(false);
    await act(async () => { await staleArchive('worker', confirmRenamed); });
    expect(confirmRenamed).toHaveBeenCalledWith(expect.objectContaining({
      title: 'newChat.collaboration.archiveWorkerConfirmTitleName:orca.createWorker.templates.developer.name #dev-renamed',
    }));

    const staleArchiveRemoved = mocks.dialog!.appendMemberArchive!.request;
    updateWorker.mockResolvedValueOnce({ ok: true, workerId: 'worker', role: 'developer', label: 'dev-renamed' });
    await act(async () => {
      expect(await mocks.dialog!.appendMemberEdit!('worker', { label: 'dev-renamed' })).toBe(true);
    });
    const confirmRemoved = vi.fn().mockResolvedValue(true);
    await act(async () => { await staleArchiveRemoved('other', confirmRemoved); });
    expect(confirmRemoved).not.toHaveBeenCalled();
    expect(mocks.archive).not.toHaveBeenCalled();
  });

  it('binds every submit to the team opened by the composer', async () => {
    mocks.refresh.mockResolvedValue({ status: 'applied', workers: [existing], hardLimit: 3 });
    const view = render(team());
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.dialog?.appendTeam?.id).toBe('team'));
    const submit = mocks.dialog!.teamEnable!.onSubmit;
    const draft = { members: [], pinnedDevices: [], customRoles: [] };
    const canvas = { lead: { name: 'Lead' }, devices: [], members: {} };
    expect(submit([], draft, canvas)).toBe(false);
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ expectedTeamId: 'team' }), draft, undefined, expect.any(Object));
    view.unmount();
    expect(submit([], draft, canvas)).toBe(false);
    expect(mocks.start).toHaveBeenCalledOnce();
  });
});
