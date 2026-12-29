// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { CreateWorkerPopoverProps } from '../CreateWorkerPopover';
import { OrcaTeamEnableDialog } from '../OrcaTeamEnableDialog';
import type { OrcaMemberCreationResult } from '../orcaMemberCreation';
import { registerLeadWorkerCreationDialog } from '../orcaLeadTeamEditor';
import { orcaTeamEnableRuns, type TeamEnableMember } from '../orcaTeamEnableRun';
import type { WorkerTeamDraft } from '../workerTeamDraft';

const mocks = vi.hoisted(() => ({ popover: null as CreateWorkerPopoverProps | null }));
const registrations: (() => void)[] = [];

vi.mock('../CreateWorkerPopover', () => ({
  CreateWorkerPopover: (props: CreateWorkerPopoverProps) => {
    mocks.popover = props;
    return null;
  },
}));
vi.mock('../OrcaTeamEnableProgress', () => ({
  useOrcaTeamCanvasProgress: (run: unknown) => run ? { run } : undefined,
}));
vi.mock('@/hooks/useAgentCapabilities', () => ({ useCachedLocalWorkerHostCapabilities: () => null }));

const viewId = 'enable-dialog';
const draft: WorkerTeamDraft = { members: [], pinnedDevices: [], customRoles: [] };
const member: TeamEnableMember = {
  id: 'review', displayName: '审查', form: { role: 'reviewer', model: 'gpt-6.2-sol', agent: 'codex', providerId: null, initialTask: '' },
};
const noTeam = { teamId: null, hardLimit: 5, workers: [] };

function created(leadSessionId: string): OrcaMemberCreationResult {
  return { status: 'created', leadSessionId, workerId: 'worker-1', workerSessionId: 'worker-session-1', label: 'reviewer', dispatched: true };
}

function startWatchedRun(sourceSessionId: string, result: OrcaMemberCreationResult) {
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId: sourceSessionId, members: [member],
    enableFirst: async () => result,
    append: vi.fn(), readActiveTeamState: async () => noTeam,
  }, draft, undefined, { viewId })!;
  return run;
}

function editable(leadSessionId: string, editTeam: Parameters<typeof registerLeadWorkerCreationDialog>[2]) {
  registrations.push(registerLeadWorkerCreationDialog(leadSessionId, null, editTeam));
}

function dialog(leadSessionId: string, eligible = false) {
  const props = {
    viewId, eligible, leadName: 'Lead', leadSessionId, open: false, onClose: vi.fn(), onCreate: vi.fn(),
    enableFirst: vi.fn(), onFirstCreated: vi.fn(),
  } as unknown as Parameters<typeof OrcaTeamEnableDialog>[0];
  return <OrcaTeamEnableDialog {...props} />;
}

beforeEach(() => {
  vi.stubEnv('DEV', false);
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', undefined);
  vi.stubGlobal('electronAPI', {
    maker: { send: vi.fn() },
    localDb: { messages: { create: vi.fn() }, orcaWorkflows: { listWorkersByLeads: vi.fn(async () => []) } },
  });
  setDataOwnerGeneration('settled-edit-owner');
  mocks.popover = null;
});

afterEach(() => {
  cleanup();
  for (const unregister of registrations.splice(0)) unregister();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('waits for the Lead team to become editable before replacing a watched clean run with the team editor', async () => {
  const lead = 'watched-lead';
  const run = startWatchedRun(lead, created(lead));
  render(dialog(lead, true));
  await act(async () => { await run.queue.start(); });
  expect(orcaTeamEnableRuns.isCleanlyFinished(run)).toBe(true);
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });
  expect(mocks.popover?.teamProgress).toEqual({ run });
  expect(mocks.popover?.open).toBe(false);

  const editTeam = vi.fn(async () => true);
  await act(async () => editable(lead, editTeam));
  expect(editTeam).toHaveBeenCalledExactlyOnceWith('team', expect.any(Function), undefined, ['worker-1']);
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull();
  expect(mocks.popover?.teamProgress).toBeUndefined();
  expect(mocks.popover?.open).toBe(false);
});

it('stays on the progress view when the team editor cannot open, and retries only after the view is reopened', async () => {
  const lead = 'unopened-lead';
  const run = startWatchedRun(lead, created(lead));
  const editTeam = vi.fn(async () => false);
  editable(lead, editTeam);
  const view = render(dialog(lead));
  await act(async () => { await run.queue.start(); });
  expect(editTeam).toHaveBeenCalledOnce();
  view.rerender(dialog(lead));
  expect(editTeam).toHaveBeenCalledOnce();
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });

  await act(async () => orcaTeamEnableRuns.background(viewId));
  await act(async () => orcaTeamEnableRuns.view(run, viewId));
  expect(editTeam).toHaveBeenCalledTimes(2);
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });
});

it.each([
  ['a failed member', 'failed-lead', (lead: string): OrcaMemberCreationResult => ({
    status: 'not-created', leadSessionId: lead, error: { code: 'OTHER', cause: new Error('Prepare failed') },
  })],
  ['a team created for another Lead', 'companion-source', () => created('companion-lead')],
] as const)('keeps the progress view for %s', async (_case, source, result) => {
  const run = startWatchedRun(source, result(source));
  const editTeam = vi.fn(async () => true);
  editable(source, editTeam);
  editable('companion-lead', editTeam);
  render(dialog(source));
  await act(async () => { await run.queue.start(); });
  expect(editTeam).not.toHaveBeenCalled();
  expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId });
});

it('forwards local SSH vs remote Lead props accurately to CreateWorkerPopover', () => {
  const localSshProps = {
    viewId,
    eligible: true,
    leadName: 'Lead',
    leadSessionId: 'lead-ssh-1',
    open: true,
    sshRemote: true,
    favoritesContext: { leadSessionId: 'lead-ssh-1', leadIsOnCurrentComputer: true, sshRemote: true },
    onClose: vi.fn(),
    onCreate: vi.fn(),
    enableFirst: vi.fn(),
    onFirstCreated: vi.fn(),
  } as unknown as Parameters<typeof OrcaTeamEnableDialog>[0];
  const { rerender } = render(<OrcaTeamEnableDialog {...localSshProps} />);
  expect(mocks.popover?.deviceId).toBeUndefined();
  expect(mocks.popover).toMatchObject({
    sshRemote: true,
    favoritesContext: { leadSessionId: 'lead-ssh-1', leadIsOnCurrentComputer: true, sshRemote: true, capabilities: null },
  });

  rerender(
    <OrcaTeamEnableDialog
      {...({
        ...localSshProps,
        deviceId: 'dev-office',
        remoteTeamDeviceId: 'dev-office',
      } as unknown as Parameters<typeof OrcaTeamEnableDialog>[0])}
    />,
  );
  expect(mocks.popover).toMatchObject({
    sshRemote: true,
    deviceId: 'dev-office',
    favoritesContext: undefined,
  });
});
