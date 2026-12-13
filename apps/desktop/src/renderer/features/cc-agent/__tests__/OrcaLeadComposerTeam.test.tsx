// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  runs: [] as { leadSessionId: string; blocking: boolean }[],
  createSingle: vi.fn(),
  dialog: null as CreateWorkerPopoverProps | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count: number }) => options ? `${key}:${options.count}` : key,
  }),
}));
vi.mock('../CreateWorkerPopover', () => ({
  CreateWorkerPopover: (props: CreateWorkerPopoverProps) => {
    mocks.dialog = props;
    return props.open ? <div role="dialog" /> : null;
  },
}));
vi.mock('../createSingleOrcaWorker', () => ({ createSingleOrcaWorker: mocks.createSingle }));
vi.mock('../OrcaTeamEnableDialog', () => ({ useOrcaTeamEnableRun: () => ({ viewing: false }) }));
vi.mock('../OrcaTeamEnableProgress', () => ({ useOrcaTeamCanvasProgress: () => undefined }));
vi.mock('../orcaTeamEnableRun', () => ({
  isTeamEnableRunBlocking: (run: { blocking: boolean }) => run.blocking,
  isTeamEnableRunForSession: (run: { leadSessionId: string }, sessionId: string) => run.leadSessionId === sessionId,
  orcaTeamEnableRuns: {
    background: mocks.background, getSnapshot: () => ({ runs: mocks.runs }), start: mocks.start, view: mocks.view,
  },
}));
vi.mock('../orcaMemberCreation', () => ({ requestCreateOrcaMember: vi.fn() }));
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
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
    vi.clearAllMocks();
    mocks.runs = [];
    mocks.dialog = null;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
  });

  it('only offers the chip to an operable Lead with the internal switch on', () => {
    const lead = { orcaRole: 'lead', status: 'active', remoteHostId: null } as const;
    expect(canShowOrcaLeadComposerTeam(lead, null, true)).toBe(true);
    expect(canShowOrcaLeadComposerTeam({ ...lead, orcaRole: null }, null, true)).toBe(false);
    expect(canShowOrcaLeadComposerTeam({ ...lead, orcaRole: 'worker' }, null, true)).toBe(false);
    expect(canShowOrcaLeadComposerTeam(lead, null, false)).toBe(false);
    expect(canShowOrcaLeadComposerTeam(lead, undefined, true)).toBe(false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    expect(canShowOrcaLeadComposerTeam(lead, null, true)).toBe(false);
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
