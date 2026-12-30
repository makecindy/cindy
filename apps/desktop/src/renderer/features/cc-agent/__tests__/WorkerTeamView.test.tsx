// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppearanceMotionContext } from '@/appearance/AppearanceMotionContext';
import { Tooltip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { refreshLocalCapabilities } from '@/hooks/useAgentCapabilities';
import englishCommon from '@/i18n/locales/en/common.json';
import type { Session } from '@/lib/ccAgent.types';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { createMemoryOrcaSavedTeamsIpc } from '../../../../test/orcaSavedTeamsMemory';
import { listOrcaTeamFavorites, removeOrcaTeamFavorite, saveOrcaTeamFavorite, type OrcaTeamFavoriteMember } from '@/state/orcaTeamFavorites';
import { dataOwnerStorageKey } from '../../../../main/dataOwnerPath';
import type { UseFieldVoiceInputOptions } from '@/voice-input/useFieldVoiceInput';
import { MODEL_GROUPS_DEFAULTS } from '../../../../shared/modelGroups';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES } from '../../../../shared/orca-worker-project';
import { WorkerModelSourceMark } from '../WorkerModelSourceMark';
import { WorkerTeamMemberFields, type WorkerTeamEditorProps } from '../WorkerTeamMemberFields';
import { WorkerTeamView } from '../WorkerTeamView';
import { workerTeamAppendDraftScope } from '../workerTeamDraftMemory';
import { createOrcaEnableRequest } from '../orcaMemberCreation';
import { buildWorkerRequest, createWorkerDraft, type WorkerDraftValues, type WorkerMemberDraft } from '../workerFormDraft';
import type { SelectableCompanion } from '../WorkerFormFields';
import { workerTeamMemberDraft, type WorkerTeamDevice, type WorkerTeamDraft, type WorkerTeamExistingMember, type WorkerTeamLimits } from '../workerTeamDraft';
import { readNewTaskTeamDraft } from '../newTaskTeamDraft';
import { createFavoriteProjectCheck, favoriteFieldValue, restoreWorkerTeamFavoriteMember, snapshotWorkerTeamMember, workerTeamDraftSignature, type WorkerTeamFavoritesContext } from '../workerTeamFavoriteDraft';

const recognition = vi.hoisted(() => new Map<string, PromiseWithResolvers<string | null>>());
const liveMembers = vi.hoisted(() => ({
  statuses: new Map<string, { status: 'idle' | 'running' | 'done' | 'error'; running: boolean; kind: string | null }>(),
  listeners: new Set<() => void>(),
}));
const refiningAfterStop = vi.hoisted(() => new Set<string>());
const directorySnapshot = vi.hoisted(() => ({ devices: [] as DeviceLinkDeviceView[] }));
const limitsWithRoom = { activeCount: 0, softLimit: 5, hardLimit: 8 };
const ownerId = 'team-favorite-owner';
const localFavoriteContext = {
  leadSessionId: 'lead',
  leadIsOnCurrentComputer: true,
  capabilities: { supportsOrcaWorkerProject: true, supportsOrcaWorkerDialogue: true },
} satisfies WorkerTeamFavoritesContext;

vi.mock('../teamMemberLiveStatus', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    liveMembers.listeners.add(listener);
    return () => liveMembers.listeners.delete(listener);
  };
  return {
    useTeamMemberLiveStatus: (leadSessionId: string | undefined, workerId: string) => {
      const read = () => leadSessionId ? liveMembers.statuses.get(workerId) ?? null : null;
      return useSyncExternalStore(subscribe, read, read);
    },
  };
});
vi.mock('@/components/new-chat/ModelIconMark', () => ({
  ModelIconMark: ({ providerId }: { providerId: string }) => <span data-model-icon={providerId} />,
}));
vi.mock('../../../../shared/brandRegion', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../shared/brandRegion')>(),
  CURRENT_CINDY_REGION: 'cn',
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => directorySnapshot.devices,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, options?: {
    count?: number; available?: number; excess?: number; active?: number; limit?: number; name?: string;
  }) => {
    if (key === 'orca.teamView.hardLimitWithResolution') {
      return englishCommon.orca.teamView.hardLimitWithResolution
        .replace('{{active}}', String(options?.active))
        .replace('{{limit}}', String(options?.limit));
    }
    if (key === 'orca.teamView.overHardLimit') {
      return englishCommon.orca.teamView.overHardLimit
        .replace('{{limit}}', String(options?.limit))
        .replace('{{available}}', String(options?.available))
        .replace('{{excess}}', String(options?.excess));
    }
    if (key === 'orca.teamView.reachesHardLimit') {
      return englishCommon.orca.teamView.reachesHardLimit.replace('{{count}}', String(options?.count));
    }
    if (key === 'orca.teamView.submitDeviceOffline' || key === 'orca.teamView.submitDeviceNeedsUpdate') return `${key} ${options?.name}`;
    return options?.count === undefined ? key : `${key} ${options.count}`;
  } }),
}));

vi.mock('@/voice-input/useFieldVoiceInput', async () => {
  const { useCallback, useRef, useState } = await import('react');
  return {
    useFieldVoiceInput: ({ draftKey, value, onChange }: UseFieldVoiceInputOptions) => {
      const current = useRef(onChange);
      current.current = onChange;
      const stateRef = useRef<'idle' | 'listening' | 'refining' | 'error'>('idle');
      const [state, setState] = useState(stateRef.current);
      const changeState = useCallback((next: typeof stateRef.current) => {
        stateRef.current = next;
        setState(next);
      }, []);
      const getState = useCallback(() => stateRef.current, []);
      const stop = useCallback(async () => {
        const text = await recognition.get(draftKey!)!.promise;
        if (text === null) {
          changeState('error');
          return null;
        }
        current.current(text, { start: 0, end: text.length, caret: text.length });
        changeState(refiningAfterStop.has(draftKey!) ? 'refining' : 'idle');
        return text;
      }, [changeState, draftKey]);
      const cancel = useCallback(async () => changeState('idle'), [changeState]);
      return {
        getState, stop, cancel,
        isBusy: state === 'listening' || state === 'refining',
        displayText: value,
        noticeProps: { error: state === 'error' ? 'Recognition failed' : null },
        buttonProps: {
          state,
          onStart: () => {
            recognition.set(draftKey!, Promise.withResolvers<string | null>());
            changeState('listening');
            return true;
          },
          onStop: async () => { await stop(); },
        },
      };
    },
  };
});

function Editor(props: WorkerTeamEditorProps) {
  return <WorkerTeamMemberFields {...props} identity={null} permission={null} model={{ selector: null, savedModelUnavailable: false }} moreSettings={null} />;
}

function Planner({ onSubmit, limits, favoritesContext, devices = [], companions = [], devicesReady, draftMemoryScope, directory, directoryDeviceId, worktreeChecked = false, autoOpenAddMember, initiallyEmpty, initialMembers, activeCreationDeviceIds, leadComputer, leadName = 'Lead', leadSource, firstMemberValues, engineName, memberStatus, memberPermission, memberWarning, memberError, existingMembers, onSaveExistingMember, onArchiveExistingMember, existingMemberRuntime, archivingExistingMember, existingLeadSessionId, onOpenExistingMemberSession, onClose, submitHint, onOpenLimitSettings, validateMember = () => true, restoreMember = () => createWorkerDraft(false) }: {
  onSubmit: (members: readonly WorkerMemberDraft[]) => void;
  limits: WorkerTeamLimits | null;
  favoritesContext?: WorkerTeamFavoritesContext;
  devices?: readonly WorkerTeamDevice[];
  companions?: readonly SelectableCompanion[];
  devicesReady?: boolean;
  draftMemoryScope?: React.ComponentProps<typeof WorkerTeamView>['draftMemoryScope'];
  directory?: string;
  directoryDeviceId?: string;
  worktreeChecked?: boolean;
  autoOpenAddMember?: boolean;
  initiallyEmpty?: boolean;
  initialMembers?: WorkerMemberDraft[];
  existingMembers?: readonly WorkerTeamExistingMember[];
  existingMemberRuntime?: React.ComponentProps<typeof WorkerTeamView>['existingMemberRuntime'];
  onSaveExistingMember?: React.ComponentProps<typeof WorkerTeamView>['onSaveExistingMember'];
  onArchiveExistingMember?: React.ComponentProps<typeof WorkerTeamView>['onArchiveExistingMember'];
  archivingExistingMember?: boolean;
  existingLeadSessionId?: string;
  onOpenExistingMemberSession?: (workerId: string) => void;
  onClose?: () => void;
  activeCreationDeviceIds?: ReadonlySet<string | null>;
  leadComputer?: React.ComponentProps<typeof WorkerTeamView>['lead']['computer'];
  leadName?: string;
  leadSource?: Partial<React.ComponentProps<typeof WorkerTeamView>['lead']>;
  firstMemberValues?: Partial<WorkerMemberDraft['values']>;
  engineName?: (id: string) => string | undefined;
  submitHint?: string;
  onOpenLimitSettings?: () => void;
  memberStatus?: React.ComponentProps<typeof WorkerTeamView>['memberStatus'];
  memberPermission?: React.ComponentProps<typeof WorkerTeamView>['memberPermission'];
  memberWarning?: React.ComponentProps<typeof WorkerTeamView>['memberWarning'];
  validateMember?: React.ComponentProps<typeof WorkerTeamView>['validateMember'];
  memberError?: React.ComponentProps<typeof WorkerTeamView>['memberError'];
  restoreMember?: React.ComponentProps<typeof WorkerTeamView>['restoreMember'];
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<WorkerTeamDraft>({
    members: initialMembers ?? (initiallyEmpty ? [] : [
      { id: 'first', values: {
        ...createWorkerDraft(false),
        selectedRole: 'developer',
        initialTask: 'Draft: ',
        ...firstMemberValues,
        ...(directory && (directoryDeviceId
          ? { executionDeviceId: directoryDeviceId, remoteDirMode: 'path', remoteDir: directory }
          : { project: { target: { directory }, worktreeChecked, sourceBranch: '' } })),
      } },
      { id: 'second', values: { ...createWorkerDraft(false), selectedRole: 'reviewer', initialTask: 'Check the patch.' } },
    ]),
    pinnedDevices: [],
    customRoles: [],
  });
  return (
    <Tooltip.Provider>
      <button type="button" onClick={() => setOpen(true)}>Open planner</button>
      <WorkerTeamView
        open={open}
        onClose={() => { onClose?.(); setOpen(false); }}
        lead={{ name: leadName, computer: leadComputer, ...leadSource }}
        draft={draft}
        existingMembers={existingMembers}
        onSaveExistingMember={onSaveExistingMember}
        existingMemberRuntime={existingMemberRuntime}
        onArchiveExistingMember={onArchiveExistingMember}
        archivingExistingMember={archivingExistingMember}
        existingLeadSessionId={existingLeadSessionId}
        onOpenExistingMemberSession={onOpenExistingMemberSession}
        submitHint={submitHint}
        onDraftChange={setDraft}
        devices={devices}
        devicesReady={devicesReady}
        draftMemoryScope={draftMemoryScope}
        roles={['developer', 'reviewer']}
        companions={companions}
        limits={limits}
        onOpenLimitSettings={onOpenLimitSettings}
        favoritesContext={favoritesContext}
        autoOpenAddMember={autoOpenAddMember}
        activeCreationDeviceIds={activeCreationDeviceIds}
        restoreMember={restoreMember}
        changeRole={(values) => values}
        validateMember={validateMember}
        modelLabel={() => undefined}
        engineName={engineName}
        memberStatus={memberStatus}
        memberPermission={memberPermission}
        memberWarning={memberWarning}
        memberError={memberError}
        Editor={Editor}
        onSubmit={onSubmit}
      />
    </Tooltip.Provider>
  );
}

it('explains the hard limit on both disabled team actions and offers collaboration settings', async () => {
  const user = userEvent.setup();
  const onSubmit = vi.fn();
  const onOpenLimitSettings = vi.fn();
  render(<Planner onSubmit={onSubmit} onOpenLimitSettings={onOpenLimitSettings}
    limits={{ activeCount: 7, softLimit: 5, hardLimit: 8 }} existingMembers={[]} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const reason = 'orca.teamView.hardLimit 8';
  const forecast = 'Adding these members would exceed the limit of 8. You can add 1 more. Remove 1 from this draft, archive a member, or raise the limit in Settings.';
  const add = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 2' });
  for (const [button, blockedReason] of [[add, forecast], [submit, reason]] as const) {
    expect(button.disabled).toBe(true);
    const wrapper = button.parentElement!;
    expect(wrapper.tabIndex).toBe(0);
    expect(wrapper.getAttribute('aria-description')).toBe(blockedReason);
    expect(button.getAttribute('aria-description')).toBe(blockedReason);
    await user.hover(wrapper);
    expect((await screen.findByRole('tooltip')).textContent).toBe(blockedReason);
    fireEvent.pointerLeave(wrapper);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  }
  const settings = screen.getByRole('button', { name: 'orca.rolePill.settingsCollaboration' });
  settings.focus();
  await user.tab();
  expect(document.activeElement).toBe(submit.parentElement);
  expect((await screen.findByRole('tooltip')).textContent).toBe(reason);
  const status = screen.getByRole('status');
  expect(status.textContent).toBe(forecast);
  expect(status.classList.contains('text-[var(--text-secondary)]')).toBe(true);
  expect(status.querySelector('svg')?.classList.contains('text-[var(--warning-fg)]')).toBe(true);
  await user.click(settings);
  expect(onOpenLimitSettings).toHaveBeenCalledOnce();
  expect(onSubmit).not.toHaveBeenCalled();
});

it('allows submission at the exact limit and shows the add button reason on Tab', async () => {
  const user = userEvent.setup();
  const onSubmit = vi.fn();
  render(<Planner onSubmit={onSubmit} onOpenLimitSettings={vi.fn()}
    limits={{ activeCount: 6, softLimit: 5, hardLimit: 8 }} existingMembers={[]} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));

  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Adding these members will reach the 8-member limit. To add more members, raise the limit in Settings.');
  expect(status.querySelector('svg')).toBeNull();
  expect(screen.getByRole('button', { name: 'orca.rolePill.settingsCollaboration' })).toBeTruthy();

  const grid = within(screen.getByTestId('worker-team-local-device'));
  const add = grid.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
  expect(add.disabled).toBe(true);
  const reviewer = grid.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
  within(reviewer.parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }).focus();
  await user.tab();
  expect(document.activeElement).toBe(add.parentElement);
  expect((await screen.findByRole('tooltip')).textContent).toBe(status.textContent);

  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 2' });
  expect(submit.disabled).toBe(false);
  await user.click(submit);
  expect(onSubmit).toHaveBeenCalledOnce();
});

it('uses the same over-limit forecast in the footer and on Add member for three existing and seven draft members', async () => {
  const user = userEvent.setup();
  const initialMembers = Array.from({ length: 7 }, (_, index) => ({
    id: `draft-${index}`,
    values: { ...createWorkerDraft(false), selectedRole: 'developer' },
  }));
  const existingMembers = Array.from({ length: 3 }, (_, index) => ({
    id: `existing-${index}`, name: `Existing ${index}`, executionDeviceId: null,
  }));
  render(<Planner onSubmit={vi.fn()} onOpenLimitSettings={vi.fn()} initialMembers={initialMembers}
    existingMembers={existingMembers} limits={{ activeCount: 3, softLimit: 5, hardLimit: 8 }} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const add = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
  const footer = screen.getByRole('status').textContent;
  expect(footer).toBe('Adding these members would exceed the limit of 8. You can add 5 more. Remove 2 from this draft, archive a member, or raise the limit in Settings.');
  expect(add.disabled).toBe(true);
  expect(add.getAttribute('aria-description')).toBe(footer);
  await user.hover(add.parentElement!);
  expect((await screen.findByRole('tooltip')).textContent).toBe(footer);
  expect(screen.getByRole('button', { name: 'orca.rolePill.settingsCollaboration' })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 7' }).disabled).toBe(true);
});

it('says the limit is already reached when there are no draft members', async () => {
  const user = userEvent.setup();
  const existingMembers = [{ id: 'existing', name: 'Existing member', executionDeviceId: null }];
  render(<Planner initiallyEmpty existingMembers={existingMembers} onSubmit={vi.fn()} onOpenLimitSettings={vi.fn()}
    limits={{ activeCount: 1, softLimit: 1, hardLimit: 1 }} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const canvas = within(screen.getByTestId('worker-team-local-device'));
  const add = canvas.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
  const footer = screen.getByRole('status').textContent;
  expect(footer).toBe('The team has reached its limit of 1. The current team size is 1. Archive a member or raise the limit in Settings.');
  expect(add.disabled).toBe(true);
  await user.hover(add.parentElement!);
  expect((await screen.findByRole('tooltip')).textContent).toBe(footer);
  expect(screen.getByRole('button', { name: 'orca.rolePill.settingsCollaboration' })).toBeTruthy();
});

it('removes an unselected draft member with the keyboard', async () => {
  const user = userEvent.setup();
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const canvas = within(screen.getByTestId('worker-team-canvas'));
  const reviewer = canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name', pressed: false });
  const remove = within(reviewer.parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' });
  reviewer.focus();
  await user.tab();
  expect(document.activeElement).toBe(remove);
  await user.keyboard('{Enter}');
  expect(canvas.queryByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeNull();
  expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeTruthy();
});

it('keeps editing the selected member while removing another draft member', async () => {
  const user = userEvent.setup();
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const canvas = within(screen.getByTestId('worker-team-canvas'));
  const developer = canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
  await user.click(developer);
  const reviewer = canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name', pressed: false });
  const remove = within(reviewer.parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' });
  await user.hover(reviewer);
  await user.click(remove);
  expect(canvas.queryByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeNull();
  expect(developer.getAttribute('aria-pressed')).toBe('true');
  const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
  expect(settings.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' })).toBeTruthy();
});

it('uses the project picker’s Dialogue label on draft member cards', async () => {
  const user = userEvent.setup();
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom}
    firstMemberValues={{ project: { target: { dialogue: true }, worktreeChecked: false, sourceBranch: '' } }} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const canvas = within(screen.getByTestId('worker-team-canvas'));
  const developer = within(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
  expect(developer.getByText('newChat.folderPicker.dialogue')).toBeTruthy();
});

it.each([8, 9])('offers a resolution when %i active members already fill the team and the draft is empty', async (activeCount) => {
  const user = userEvent.setup();
  render(<Planner onSubmit={vi.fn()} onOpenLimitSettings={vi.fn()} initiallyEmpty existingMembers={[]}
    limits={{ activeCount, softLimit: 5, hardLimit: 8 }} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  expect(screen.getByRole('status').textContent).toBe(`The team has reached its limit of 8. The current team size is ${activeCount}. Archive a member or raise the limit in Settings.`);
  expect(screen.getByRole('button', { name: 'orca.rolePill.settingsCollaboration' })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamProgress.done' }).disabled).toBe(false);
});

it.each([8, 9])('preserves both draft members when %i active members already fill the team', async (activeCount) => {
  const user = userEvent.setup();
  const onSubmit = vi.fn();
  const onOpenLimitSettings = vi.fn();
  const planner = (hardLimit: number) => <Planner onSubmit={onSubmit} onOpenLimitSettings={onOpenLimitSettings}
    existingMembers={[]} limits={{ activeCount, softLimit: 5, hardLimit }} />;
  const view = render(planner(8));
  await user.click(screen.getByRole('button', { name: 'Open planner' }));

  expect(screen.getByRole('status').textContent).toBe(`The team has reached its limit of 8. The current team size is ${activeCount}. Archive a member or raise the limit in Settings.`);
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 2' });
  expect(submit.disabled).toBe(true);
  await user.click(screen.getByRole('button', { name: 'orca.rolePill.settingsCollaboration' }));
  expect(onOpenLimitSettings).toHaveBeenCalledOnce();
  expect(onSubmit).not.toHaveBeenCalled();

  view.rerender(planner(activeCount + 2));
  expect(screen.getByRole('status').textContent).toBe(`Adding these members will reach the ${activeCount + 2}-member limit. To add more members, raise the limit in Settings.`);
  const enabledSubmit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 2' });
  expect(enabledSubmit.disabled).toBe(false);
  await user.click(enabledSubmit);
  expect(onSubmit).toHaveBeenCalledOnce();
});

it.each([
  [false, 'ccAgent.sidebar.deviceGroup.offline', 'orca.teamView.submitDeviceOffline'],
  [true, 'orca.createWorker.deviceNeedsUpdate', 'orca.teamView.submitDeviceNeedsUpdate'],
])('describes why the remote add and append actions are disabled (online: %s)', async (online, addReason, submitReason) => {
  const user = userEvent.setup();
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[]}
    firstMemberValues={{ executionDeviceId: 'remote' }}
    devices={[{ deviceId: 'remote', name: 'Remote', platform: null, online, supported: false }]} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const remote = within(screen.getByRole('region', { name: 'Remote' }));
  const add = remote.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 2' });
  for (const [button, reason] of [[add, addReason], [submit, `${submitReason} Remote`]] as const) {
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-description')).toBe(reason);
    await user.hover(button.parentElement!);
    expect((await screen.findByRole('tooltip')).textContent).toBe(reason);
    fireEvent.pointerLeave(button.parentElement!);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  }
});

const editingMember: WorkerTeamExistingMember = {
  id: 'existing',
  name: 'Demo companion',
  identity: { workerId: 'existing', role: 'developer', label: 'developer-3', bot: { name: 'Demo companion' } },
  executionDeviceId: null,
  modelId: 'nova-pro',
  effort: 'high',
  status: 'running',
  worktreeBranch: 'demo-worktree',
};

const existingIdentity = () => within(screen.getByRole('region', { name: 'orca.teamView.existingEdit.identity' }));
const expandExistingIdentity = () => fireEvent.click(existingIdentity().getByRole('button', { expanded: false }));

it('puts runtime and permissions first, and opens each member with a collapsed identity summary', () => {
  const other = { ...editingMember, id: 'other', identity: { workerId: 'other', role: 'design review', label: null } };
  render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom}
    existingMembers={[editingMember, other]} onSaveExistingMember={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const select = (name: string) => fireEvent.click(within(screen.getByRole('group', { name })).getByRole('button', { name }));
  select('Demo companion');
  const identity = screen.getByRole('region', { name: 'orca.teamView.existingEdit.identity' });
  const runtime = screen.getByRole('region', { name: 'orca.teamView.existingEdit.runtime' });
  const permission = screen.getByRole('region', { name: 'orca.createWorker.permissionLabel' });
  expect(runtime.compareDocumentPosition(permission) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(permission.compareDocumentPosition(identity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(existingIdentity().getByRole('button', { expanded: false }).textContent).toBe('orca.createWorker.templates.developer.name#developer-3');
  expect(existingIdentity().queryByRole('textbox')).toBeNull();
  expandExistingIdentity();
  const collapse = existingIdentity().getByRole('button', { expanded: true });
  expect(existingIdentity().getByRole('textbox').getAttribute('value')).toBe('developer-3');
  fireEvent.click(collapse);
  expect(existingIdentity().queryByRole('textbox')).toBeNull();

  expandExistingIdentity();
  select('design review');
  expect(existingIdentity().getByRole('button', { expanded: false }).textContent).toBe('design review');
  expect(existingIdentity().queryByRole('textbox')).toBeNull();
  select('Demo companion');
  expect(existingIdentity().getByRole('button', { expanded: false })).toBeTruthy();
});

it.each([3, 8])('hides settings while an unsaved edit covers the limit hint (hard limit %i)', async (hardLimit) => {
  const user = userEvent.setup();
  const onOpenLimitSettings = vi.fn();
  render(<Planner onSubmit={vi.fn()} limits={{ activeCount: 1, softLimit: 2, hardLimit }}
    existingMembers={[editingMember]} onSaveExistingMember={vi.fn()} onOpenLimitSettings={onOpenLimitSettings} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const settings = () => screen.queryByRole('button', { name: 'orca.rolePill.settingsCollaboration' });
  expect(settings()).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Demo companion' }));
  expandExistingIdentity();
  fireEvent.change(screen.getByRole('textbox', { name: 'orca.editWorker.labelLabel' }), { target: { value: 'demo-next' } });
  expect(screen.getByRole('status').textContent).toBe('orca.teamView.existingEdit.finishBeforeAdding');
  expect(settings()).toBeNull();
  await user.click(screen.getByRole('button', { name: 'orca.teamView.existingEdit.discard' }));
  expect(settings()).toBeTruthy();
  await user.click(settings()!);
  expect(onOpenLimitSettings).toHaveBeenCalledOnce();
});

it('finishes viewing the team and confirms unsaved edits before closing', async () => {
  const user = userEvent.setup();
  const submit = vi.fn();
  render(<Planner initiallyEmpty onSubmit={submit} limits={limitsWithRoom} existingMembers={[editingMember]}
    onSaveExistingMember={vi.fn().mockResolvedValue(true)} />);
  const open = () => user.click(screen.getByRole('button', { name: 'Open planner' }));
  await open();
  const done = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamProgress.done' });
  const footer = within(done.closest('footer')!);
  expect(done.disabled).toBe(false);
  expect(footer.queryByRole('button', { name: 'orca.teamView.appendMembers 0' })).toBeNull();
  expect(footer.queryByText('orca.teamView.waitForLead')).toBeNull();

  const member = within(screen.getByRole('group', { name: 'Demo companion' })).getByRole('button', { name: 'Demo companion' });
  await user.click(member);
  const editor = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
  const discard = 'orca.teamView.existingEdit.discard';
  expect(editor.queryByRole('button', { name: discard })).toBeNull();
  expandExistingIdentity();
  fireEvent.change(editor.getByRole('textbox', { name: 'orca.editWorker.labelLabel' }), { target: { value: 'demo-next' } });
  expect(editor.getByRole('button', { name: discard })).toBeTruthy();
  expect(footer.queryByText('orca.teamView.existingEdit.unsavedMember')).toBeNull();
  expect(footer.queryByText('orca.teamView.existingEdit.finishBeforeAdding')).toBeNull();
  await user.click(done);
  const confirm = within(screen.getByRole('alertdialog', { name: 'orca.teamView.existingEdit.unsaved' }));
  expect(confirm.getAllByRole('button')).toHaveLength(3);
  expect(confirm.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.existingEdit.saveAndContinue' }).disabled).toBe(false);
  await user.click(confirm.getByRole('button', { name: discard }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(submit).not.toHaveBeenCalled();

  await open();
  const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
  await user.click(settings.getByRole('button', { name: 'orca.teamView.addMember' }));
  const picker = within(screen.getByRole('dialog', { name: 'orca.teamView.addMember' }));
  await user.click(picker.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 1' }).disabled).toBe(false);
  expect(screen.queryByRole('button', { name: 'orca.teamProgress.done' })).toBeNull();
});

it('ignores normalized no-op labels, follows untouched role changes and blocks conflicting edits', async () => {
  const save = vi.fn().mockResolvedValue(true);
  const planner = (member: WorkerTeamExistingMember) => <Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom}
    existingMembers={[member]} onSaveExistingMember={save} />;
  const view = render(planner(editingMember));
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  fireEvent.click(screen.getByRole('button', { name: 'Demo companion' }));
  const editor = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
  expandExistingIdentity();
  const label = editor.getByRole<HTMLInputElement>('textbox', { name: 'orca.editWorker.labelLabel' });
  const saveName = 'orca.teamView.existingEdit.saveChanges';
  expect(editor.queryByRole('button', { name: saveName })).toBeNull();
  fireEvent.change(label, { target: { value: 'DEVELOPER-3 ' } });
  expect(editor.queryByRole('button', { name: saveName })).toBeNull();
  fireEvent.change(label, { target: { value: 'next-label' } });
  const updated = { ...editingMember, identity: { ...editingMember.identity!, role: 'reviewer' } };
  view.rerender(planner(updated));
  expect(editor.getByRole('combobox', { name: 'orca.createWorker.roleLabel' }).textContent).toContain('orca.createWorker.templates.reviewer.name');
  view.rerender(planner({ ...updated, identity: { ...updated.identity, label: 'remote-label' } }));
  expect(editor.getByText('orca.teamView.existingEdit.identityConflict')).toBeTruthy();
  const button = editor.getByRole<HTMLButtonElement>('button', { name: saveName });
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(editor.getByRole('button', { name: 'orca.teamView.existingEdit.discard' }));
  expect(label.value).toBe('remote-label');
  expect(editor.queryByRole('button', { name: saveName })).toBeNull();
});

it('uses the shared footer on a narrow viewport and validates custom role input', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('innerWidth', 640);
  const onSave = vi.fn().mockResolvedValue(true);
  render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom}
    existingMembers={[editingMember]} onSaveExistingMember={onSave} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  await user.click(screen.getByRole('button', { name: 'Demo companion' }));
  const editor = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
  expandExistingIdentity();
  const trigger = editor.getByRole('combobox', { name: 'orca.createWorker.roleLabel' });
  const identity = trigger.closest('[data-existing-identity]')!;
  const fields = () => [...identity.querySelectorAll('[role="combobox"], input')];
  const label = editor.getByRole('textbox', { name: 'orca.editWorker.labelLabel' });
  expect(identity.classList.contains('grid-cols-2')).toBe(false);
  expect(fields()).toEqual([trigger, label]);
  fireEvent.keyDown(trigger, { key: 'Enter' });
  fireEvent.keyDown(screen.getByRole('option', { name: 'orca.teamView.existingEdit.customRole' }), { key: 'Enter' });
  expect(fields()).toEqual([trigger, editor.getByRole('textbox', { name: /orca.teamView.existingEdit.roleName/ }), label]);
  expect(editor.getByText('orca.teamView.existingEdit.customRoleRequired')).toBeTruthy();
  expect(existingIdentity().queryByRole('button', { expanded: true })).toBeNull();
  const saveName = 'orca.teamView.existingEdit.saveChanges';
  expect(editor.queryByRole('button', { name: saveName })).toBeNull();
  const save = screen.getByRole<HTMLButtonElement>('button', { name: saveName });
  expect(save.closest('footer')).not.toBeNull();
  expect(save.disabled).toBe(true);
  fireEvent.change(editor.getByRole('textbox', { name: /orca.teamView.existingEdit.roleName/ }), { target: { value: 'release' } });
  expect(save.disabled).toBe(false);
  await act(async () => fireEvent.click(save));
  expect(onSave).toHaveBeenCalledExactlyOnceWith('existing', { role: 'release' }, expect.anything());
  expect(screen.queryByRole('button', { name: saveName })).toBeNull();
});

it('confirms unsaved identity changes before archiving another member', async () => {
  const user = userEvent.setup();
  const archive = vi.fn();
  const otherMember = { id: 'other', name: 'Other member', executionDeviceId: null };
  render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom}
    existingMembers={[editingMember, otherMember]} onSaveExistingMember={vi.fn()} onArchiveExistingMember={archive} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const editorCard = within(screen.getByRole('group', { name: 'Demo companion' }));
  await user.click(editorCard.getByRole('button', { name: 'Demo companion' }));
  expandExistingIdentity();
  const label = screen.getByRole<HTMLInputElement>('textbox', { name: 'orca.editWorker.labelLabel' });
  fireEvent.change(label, { target: { value: 'demo-next' } });

  const otherCard = within(screen.getByRole('group', { name: 'Other member' }));
  const archiveButton = otherCard.getByRole('button', { name: 'orca.rolePill.archiveWorkerAria' });
  await user.click(archiveButton);
  const confirmation = () => within(screen.getByRole('alertdialog', { name: 'orca.teamView.existingEdit.unsaved' }));
  expect(archive).not.toHaveBeenCalled();
  await user.click(confirmation().getByRole('button', { name: 'orca.teamView.existingEdit.continue' }));
  expect(label.value).toBe('demo-next');
  expect(archive).not.toHaveBeenCalled();

  await user.click(archiveButton);
  await user.click(confirmation().getByRole('button', { name: 'orca.teamView.existingEdit.discard' }));
  expect(archive).toHaveBeenCalledExactlyOnceWith('other');
});

it('keeps the existing team dialog open while a member is being archived', async () => {
  const user = userEvent.setup();
  const close = vi.fn();
  render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom}
    existingMembers={[editingMember]} archivingExistingMember onClose={close} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const dialog = within(screen.getByRole('dialog'));
  const done = dialog.getByRole<HTMLButtonElement>('button', { name: 'orca.teamProgress.done' });
  expect(done.disabled).toBe(true);
  await user.click(done);
  await user.click(dialog.getByRole('button', { name: 'orca.teamView.close' }));
  await user.keyboard('{Escape}');
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('keeps a running companion edit and the append draft separate, including a duplicate label error', async () => {
  const onSave = vi.fn<NonNullable<React.ComponentProps<typeof WorkerTeamView>['onSaveExistingMember']>>()
    .mockResolvedValueOnce('DUPLICATE_LABEL').mockResolvedValueOnce(true);
  const submit = vi.fn();
  render(<Planner onSubmit={submit} limits={limitsWithRoom} existingMembers={[editingMember]} onSaveExistingMember={onSave} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const card = screen.getByRole('group', { name: 'Demo companion' });
  fireEvent.click(within(card).getByRole('button', { name: 'Demo companion' }));
  expect(within(card).getByRole('button', { name: 'Demo companion' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText(/orca.rolePill.status.running/)).toBeTruthy();
  expandExistingIdentity();
  expect(screen.getByText('orca.teamView.existingEdit.companionHint')).toBeTruthy();
  const label = screen.getByRole<HTMLInputElement>('textbox', { name: 'orca.editWorker.labelLabel' });
  const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.existingEdit.saveChanges' });
  const append = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 2' });
  fireEvent.change(label, { target: { value: '' } });
  expect(save().disabled).toBe(true);
  expect(append.disabled).toBe(true);
  fireEvent.change(label, { target: { value: 'DEMO-NEXT' } });
  expect(existingIdentity().queryByRole('button', { expanded: true })).toBeNull();
  fireEvent.click(save());
  expect((await screen.findByRole('alert')).textContent).toBe('DUPLICATE_LABEL');
  expect(existingIdentity().queryByRole('button', { expanded: true })).toBeNull();
  expect(label.value).toBe('DEMO-NEXT');
  expect(onSave).toHaveBeenLastCalledWith('existing', { label: 'demo-next' }, expect.objectContaining({ baseline: editingMember.identity }));

  fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
  const confirm = within(screen.getByRole('alertdialog'));
  fireEvent.click(confirm.getByRole('button', { name: 'orca.teamView.existingEdit.continue' }));
  expect(label.value).toBe('DEMO-NEXT');
  fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'orca.teamView.existingEdit.continue' }));
  fireEvent.click(save());
  await waitFor(() => expect(append.disabled).toBe(false));
  fireEvent.click(append);
  expect(submit.mock.calls[0]?.[0].map((member: WorkerMemberDraft) => member.values.initialTask)).toEqual(['Draft: ', 'Check the patch.']);
});

it('guards member switches and teammate archive for a permission draft and blocks archive while saving', async () => {
  const task = {
    id: 'settings-task', status: 'active', orcaRole: 'worker', workingDir: '/demo/layout', orcaLeadSessionId: 'lead-task', agentKind: 'codex',
    model: 'nova', providerId: 'provider', effort: 'high', fastMode: false, permissionMode: 'ask',
  } as Session;
  const commit = Promise.withResolvers<void>();
  const write = vi.fn(async () => { await commit.promise; task.permissionMode = 'auto'; });
  vi.stubGlobal('electronAPI', {
    maker: {
      getCapabilities: async () => ({
        availableModels: [], effortLevels: [], hasFastMode: false,
        permissionModes: [{ id: 'ask', displayName: 'Ask' }, { id: 'auto', displayName: 'Auto' }],
      }),
      getSessionAgentSwitchIntent: async () => null,
      setPermissionMode: write,
    },
    modelGroups: { getSessionBinding: async () => null, get: async () => MODEL_GROUPS_DEFAULTS },
    localDb: { sessions: { get: async () => ({ ...task }) } },
  });
  const archive = vi.fn();
  const teammate = { id: 'teammate', name: 'Teammate', executionDeviceId: null };
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[editingMember, teammate]} onArchiveExistingMember={archive}
    existingMemberRuntime={{
      key: 'settings',
      run: (_id, active, _writing, operation) => operation(
        { deviceId: null, sessionId: task.id, crossDevice: false },
        { id: 'team', leadDeviceId: null, localDeviceId: null, leadSessionId: 'lead-task' },
        () => { if (!active()) throw new Error('stale'); },
        async () => ({ ...task }),
      ),
      observe: () => {},
    }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const card = within(screen.getByRole('group', { name: 'Demo companion' }));
  fireEvent.click(card.getByRole('button', { name: 'Demo companion' }));
  const permissionField = within(await screen.findByRole('region', { name: 'orca.createWorker.permissionLabel' }));
  fireEvent.click(await permissionField.findByRole('button', { name: /permissionSelector.triggerAria/ }));
  fireEvent.click(await screen.findByRole('option', { name: 'newChat.permissionSelector.modes.codex.auto.label' }));
  const append = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 2' });
  expect(append.disabled).toBe(true);
  const teammateCard = within(screen.getByRole('group', { name: 'Teammate' }));
  fireEvent.click(teammateCard.getByRole('button', { name: 'orca.rolePill.archiveWorkerAria' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'orca.teamView.existingEdit.continue' }));
  expect(archive).not.toHaveBeenCalled();
  expect(append.disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'orca.teamView.existingEdit.continue' }));
  fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.existingEdit.saveChanges' }));
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(screen.getByRole('button', { name: 'orca.teamView.existingEdit.saving' }).getAttribute('aria-busy')).toBe('true');
  const archiveButton = card.getByRole<HTMLButtonElement>('button', { name: 'orca.rolePill.archiveWorkerAria' });
  expect(archiveButton.disabled).toBe(true);
  fireEvent.click(archiveButton);
  expect(archive).not.toHaveBeenCalled();
  await act(async () => commit.resolve());
  expect(await permissionField.findByText('orca.teamView.existingEdit.effective')).toBeTruthy();
  expect(append.disabled).toBe(false);
});

it.each(['permission conflict', 'write failure'] as const)(
  'preflights every section and retries only the remaining changes after %s', async scenario => {
    setDataOwnerGeneration(`unified-save-${scenario}`);
    const task = {
      id: 'settings-task', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead-task',
      workingDir: '/demo/layout', agentKind: 'codex', model: 'nova', permissionMode: 'ask',
    } as Session;
    const order: string[] = [];
    const onSaveIdentity = vi.fn(async () => { order.push('identity'); return true as const; });
    const write = vi.fn(async () => {
      order.push('permission');
      if (order.filter(section => section === 'permission').length === 1) throw new Error('permission unavailable');
      task.permissionMode = 'bypassPermissions';
    });
    vi.stubGlobal('electronAPI', {
      maker: {
        listAvailableAgents: async () => ['codex'],
        getCapabilities: async () => ({
          availableModels: [], effortLevels: [], hasFastMode: false,
          permissionModes: [{ id: 'ask', displayName: 'Ask' }, { id: 'bypassPermissions', displayName: 'Full access' }],
        }),
        getSessionAgentSwitchIntent: async () => null,
        setPermissionMode: write,
      },
      modelGroups: { getSessionBinding: async () => null, get: async () => MODEL_GROUPS_DEFAULTS },
      localDb: { sessions: { get: async () => ({ ...task }) } },
    });
    await refreshLocalCapabilities();
    render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[editingMember]}
      onSaveExistingMember={onSaveIdentity} existingMemberRuntime={{
        key: 'settings',
        run: (_id, active, _writing, operation) => operation(
          { deviceId: null, sessionId: task.id, crossDevice: false },
          { id: 'team', leadDeviceId: null, localDeviceId: null, leadSessionId: 'lead-task' },
          () => { if (!active()) throw new Error('stale'); },
          async () => ({ ...task }),
        ),
        observe: () => {},
      }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    fireEvent.click(screen.getByRole('button', { name: 'Demo companion' }));
    const editor = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    expandExistingIdentity();
    const label = editor.getByRole<HTMLInputElement>('textbox', { name: 'orca.editWorker.labelLabel' });
    const saveName = 'orca.teamView.existingEdit.saveChanges';
    const permission = within(editor.getByRole('region', { name: 'orca.createWorker.permissionLabel' }));
    fireEvent.click(await permission.findByRole('button', { name: /permissionSelector.triggerAria/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'newChat.permissionSelector.modes.codex.bypassPermissions.label' }));
    fireEvent.change(label, { target: { value: 'demo-next' } });
    if (scenario === 'permission conflict') task.permissionMode = 'auto';
    await act(async () => fireEvent.click(editor.getByRole('button', { name: saveName })));
    expect(await permission.findByRole('alert')).toBeTruthy();
    if (scenario === 'permission conflict') {
      expect(order).toEqual([]);
      expect(label.value).toBe('demo-next');
    } else {
      expect(order).toEqual(['identity', 'permission']);
      expect(editor.getByText('orca.teamView.existingEdit.remainingChanges')).toBeTruthy();
      const trigger = permission.getByRole('button', { name: /permissionSelector.triggerAria/ });
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole('option', { name: 'newChat.permissionSelector.modes.codex.ask.label' }));
      expect(editor.queryByRole('button', { name: saveName })).toBeNull();
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole('option', { name: 'newChat.permissionSelector.modes.codex.bypassPermissions.label' }));
      expect(editor.queryByText('orca.teamView.existingEdit.remainingChanges')).toBeNull();
      await act(async () => fireEvent.click(editor.getByRole('button', { name: saveName })));
      expect(order).toEqual(['identity', 'permission', 'permission']);
      expect(editor.queryByRole('button', { name: saveName })).toBeNull();
      expect(editor.getByText('orca.teamView.existingEdit.saved')).toBeTruthy();
    }
  },
);

it.each(['ask', 'bypassPermissions'] as const)(
  'shows the Full access warning only on a new selection and saves directly from %s', async original => {
    setDataOwnerGeneration(`permission-edit-${original}`);
    const task = {
      id: 'settings-task', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead-task',
      workingDir: '/demo/layout', agentKind: 'codex', model: 'nova', permissionMode: original,
    } as Session;
    const write = vi.fn(async (_id: string, mode: Session['permissionMode']) => { task.permissionMode = mode; });
    vi.stubGlobal('electronAPI', {
      maker: {
        listAvailableAgents: async () => ['codex'],
        getCapabilities: async () => ({
          availableModels: [], effortLevels: [], hasFastMode: false,
          permissionModes: [{ id: 'ask', displayName: 'Ask' }, { id: 'bypassPermissions', displayName: 'Full access' }],
        }),
        getSessionAgentSwitchIntent: async () => null,
        setPermissionMode: write,
      },
      modelGroups: { getSessionBinding: async () => null, get: async () => MODEL_GROUPS_DEFAULTS },
      localDb: { sessions: { get: async () => ({ ...task }) } },
    });
    await refreshLocalCapabilities();
    const onSaveIdentity = vi.fn().mockResolvedValue(true);
    render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[editingMember]}
      onSaveExistingMember={onSaveIdentity} existingMemberRuntime={{
        key: 'settings',
        run: (_id, active, _writing, operation) => operation(
          { deviceId: null, sessionId: task.id, crossDevice: false },
          { id: 'team', leadDeviceId: null, localDeviceId: null, leadSessionId: 'lead-task' },
          () => { if (!active()) throw new Error('stale'); },
          async () => ({ ...task }),
        ),
        observe: () => {},
      }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Demo companion' })).getByRole('button', { name: 'Demo companion' }));
    const editor = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    const field = within(await editor.findByRole('region', { name: 'orca.createWorker.permissionLabel' }));
    const trigger = await field.findByRole('button', { name: /permissionSelector.triggerAria/ });
    const hint = 'orca.teamView.existingEdit.fullAccessInlineHint';
    const discard = 'orca.teamView.existingEdit.discard';
    const save = () => editor.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.existingEdit.saveChanges' });
    expect(editor.queryByRole('button', { name: 'orca.teamView.existingEdit.saveChanges' })).toBeNull();
    expect(editor.queryByText('orca.createWorker.initialTaskLabel')).toBeNull();
    expect(editor.queryByRole('button', { name: discard })).toBeNull();
    expect(field.queryByText(hint)).toBeNull();
    if (original === 'bypassPermissions') {
      expect(write).not.toHaveBeenCalled();
      return;
    }

    const chooseFullAccess = async () => {
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole('option', { name: 'newChat.permissionSelector.modes.codex.bypassPermissions.label' }));
    };
    await chooseFullAccess();
    expect(field.getByText(hint)).toBeTruthy();
    expect(editor.getAllByRole('button', { name: discard })).toHaveLength(1);

    const done = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamProgress.done' });
    const footer = within(done.closest('footer')!);
    expect(footer.queryByText('orca.teamView.existingEdit.unsavedMember')).toBeNull();
    expect(footer.queryByText('orca.teamView.existingEdit.finishBeforeAdding')).toBeNull();
    fireEvent.click(done);
    const confirmation = within(screen.getByRole('alertdialog'));
    expect(confirmation.getByText(/orca.teamView.existingEdit.fullAccessInlineHint/)).toBeTruthy();
    expect(confirmation.getAllByRole<HTMLButtonElement>('button')).toHaveLength(3);
    expect(confirmation.getAllByRole<HTMLButtonElement>('button').every(button => !button.disabled)).toBe(true);
    expect(confirmation.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.existingEdit.saveAndContinue' }).disabled).toBe(false);
    fireEvent.click(confirmation.getByRole('button', { name: 'orca.teamView.existingEdit.continue' }));

    fireEvent.click(editor.getByRole('button', { name: discard }));
    expect(editor.queryByRole('button', { name: discard })).toBeNull();
    expect(field.queryByText(hint)).toBeNull();
    expect(write).not.toHaveBeenCalled();
    await chooseFullAccess();
    fireEvent.click(save());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith(task.id, 'bypassPermissions'));
    expect(await field.findByText('orca.teamView.existingEdit.effective')).toBeTruthy();
    expect(field.queryByText(hint)).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('option', { name: 'newChat.permissionSelector.modes.codex.ask.label' }));
    expandExistingIdentity();
    fireEvent.change(editor.getByRole('textbox', { name: 'orca.editWorker.labelLabel' }), { target: { value: 'demo-next' } });
    fireEvent.click(done);
    const leaveBoth = within(screen.getByRole('alertdialog'));
    expect(leaveBoth.getAllByRole('button')).toHaveLength(3);
    fireEvent.click(leaveBoth.getByRole('button', { name: discard }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(write).toHaveBeenCalledOnce();
    expect(onSaveIdentity).not.toHaveBeenCalled();
  },
);

it('shows a read-only member with a separately focusable archive action and clears a removed selection', () => {
  const archive = vi.fn();
  const planner = (members: WorkerTeamExistingMember[]) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
    existingMembers={members} onArchiveExistingMember={archive} />;
  const view = render(planner([editingMember]));
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const card = within(screen.getByRole('group', { name: 'Demo companion' }));
  const select = card.getByRole('button', { name: 'Demo companion' });
  const archiveButton = card.getByRole('button', { name: 'orca.rolePill.archiveWorkerAria' });
  expect(select.parentElement).toBe(archiveButton.parentElement);
  fireEvent.click(select);
  expect(screen.getByRole('heading', { name: 'Demo companion' })).toBeTruthy();
  expect(screen.getByText('demo-worktree')).toBeTruthy();
  expect(screen.getAllByText('orca.teamView.existingEdit.unsupported')).toHaveLength(1);
  expect(screen.queryByRole('textbox', { name: 'orca.editWorker.labelLabel' })).toBeNull();
  expect(existingIdentity().queryByRole('button')).toBeNull();
  expect(existingIdentity().getByText('#developer-3')).toBeTruthy();
  fireEvent.click(archiveButton);
  expect(archive).toHaveBeenCalledWith('existing');
  view.rerender(planner([]));
  expect(screen.queryByRole('heading', { name: 'Demo companion' })).toBeNull();
});

it('shows only the project name on the existing member card and keeps both paths in the editor tooltips', async () => {
  const user = userEvent.setup();
  const projectPath = '/projects/demo-repo';
  const worktreePath = '/projects/demo-repo/.cindy-worktrees/demo-worktree';
  const member = { ...editingMember, projectLabel: 'demo-repo', projectPath, worktreePath };
  render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[member]} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const card = within(screen.getByRole('group', { name: member.name }));
  expect(card.getByTitle(projectPath).textContent).toBe(member.projectLabel);
  expect(card.queryByText('demo-worktree')).toBeNull();

  await user.click(card.getByRole('button', { name: member.name }));
  const editor = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
  expect(editor.getByText('orca.workerProject.label').nextElementSibling?.textContent).toBe(member.projectLabel);
  expect(editor.getByTitle(projectPath).textContent).toBe(member.projectLabel);
  expect(editor.getByText('orca.teamView.existingEdit.worktree').nextElementSibling?.textContent).toBe(member.worktreeBranch);
  expect(editor.getByTitle(worktreePath).textContent).toBe(member.worktreeBranch);
});

it('shows permission icons only on existing members with a known effective mode', () => {
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[
    { id: 'auto', name: 'Automatic', executionDeviceId: null, permissionMode: 'auto' },
    { id: 'full', name: 'Full access', executionDeviceId: null, permissionMode: 'bypassPermissions' },
    { id: 'unknown', name: 'Unknown', executionDeviceId: null },
  ]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const card = (name: string) => within(screen.getByText(name).closest('[data-existing-team-member]') as HTMLElement);
  expect(card('Automatic').getByRole('img', { name: 'orca.teamView.memberPermissionLabel' }).classList.contains('lucide-sparkles')).toBe(true);
  expect(card('Full access').getByRole('img', { name: 'orca.teamView.memberPermissionLabel' }).classList.contains('lucide-lock-open')).toBe(true);
  expect(card('Unknown').queryByRole('img', { name: 'orca.teamView.memberPermissionLabel' })).toBeNull();
});

it.each([
  { projectLabel: 'Release workspace', hasModel: true },
  { projectLabel: undefined, hasModel: true },
  { projectLabel: undefined, hasModel: false },
])('places the team membership indicator on the final row ($projectLabel, model: $hasModel)', ({ projectLabel, hasModel }) => {
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[{
    id: 'existing', name: 'Existing member', executionDeviceId: null,
    modelGroupRouteName: hasModel ? 'Demo route' : undefined, projectLabel,
  }]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));

  const member = within(screen.getByRole('group', { name: 'Existing member' }));
  const indicator = member.getByRole('img', { name: 'orca.teamView.alreadyOnTeam' });
  expect(indicator.hasAttribute('title')).toBe(false);
  expect(indicator.tabIndex).toBe(-1);
  expect(member.queryByText('orca.teamView.alreadyOnTeam')).toBeNull();
  expect(indicator.parentElement?.textContent).toBe(projectLabel ?? (hasModel ? 'Demo route' : ''));
  const select = member.getByRole('button', { name: 'Existing member' });
  expect(select.hasAttribute('title')).toBe(false);
  expect(member.getByText('Existing member').classList.contains('text-[var(--text-primary)]')).toBe(true);
  if (hasModel) expect(member.getByText('Demo route').getAttribute('title')).toBe('Demo route');
  const text = projectLabel ?? (hasModel ? 'Demo route' : 'Existing member');
  expect(member.getByText(text).getAttribute('title')).toBe(text);
  fireEvent.click(member.getByText(text));
  expect(select.getAttribute('aria-pressed')).toBe('true');
});

it('keeps the membership indicator in the trailing icon slot when archive is unavailable', () => {
  const archive = vi.fn();
  const planner = (onArchiveExistingMember?: (id: string) => void) => <Planner
    onSubmit={vi.fn()} limits={limitsWithRoom} onArchiveExistingMember={onArchiveExistingMember}
    existingMembers={[{ id: 'existing', name: 'Existing member', executionDeviceId: null, permissionMode: 'auto' }]} />;
  const view = render(planner(archive));
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const card = within(screen.getByRole('group', { name: 'Existing member' }));
  const button = card.getByRole('button', { name: 'orca.rolePill.archiveWorkerAria' });
  const indicator = card.getByRole('img', { name: 'orca.teamView.alreadyOnTeam' });
  expect(button.classList.contains('size-6')).toBe(true);
  expect(button.classList.contains('-me-1.5')).toBe(true);
  expect(indicator.classList.contains('w-6')).toBe(true);
  expect(indicator.classList.contains('-me-1.5')).toBe(true);
  fireEvent.click(button);
  expect(archive).toHaveBeenCalledWith('existing');

  view.rerender(planner());
  expect(card.queryByRole('button', { name: 'orca.rolePill.archiveWorkerAria' })).toBeNull();
  expect(card.getByRole('img', { name: 'orca.teamView.memberPermissionLabel' })).toBeTruthy();
  expect(card.getByRole('img', { name: 'orca.teamView.alreadyOnTeam' })).toBe(indicator);
});

it.each([
  { warning: 'Remote project could not be loaded', error: undefined },
  { warning: 'Model unavailable', error: 'Permission conflict' },
])('shows the member warning on hover and preserves the card description', async ({ warning, error }) => {
  const user = userEvent.setup();
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom}
    validateMember={(_values, id) => id !== 'first'}
    memberWarning={id => id === 'first' ? warning : undefined}
    memberError={id => id === 'first' ? error : undefined} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  const card = screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
  expect(card.querySelector('button')).toBeNull();
  expect(card.getAttribute('aria-describedby')?.split(' ')).toContain('first-error');
  expect(document.getElementById('first-error')?.textContent).toBe(error ?? warning);
  await user.hover(card.querySelector('.lucide-triangle-alert')!.parentElement!);
  expect((await screen.findByRole('tooltip')).textContent).toBe(error ?? warning);
});

it('shows the team membership tooltip on hover', async () => {
  const user = userEvent.setup();
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[{
    id: 'existing', name: 'Existing member', executionDeviceId: null,
  }]} />);
  await user.click(screen.getByRole('button', { name: 'Open planner' }));
  await user.hover(screen.getByRole('img', { name: 'orca.teamView.alreadyOnTeam' }));
  expect((await screen.findByRole('tooltip')).textContent).toBe('orca.teamView.alreadyOnTeam');
});

function recordForFirstMember() {
  const submit = vi.fn<(members: readonly WorkerMemberDraft[]) => void>();
  const view = render(<Planner onSubmit={submit} limits={limitsWithRoom} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
  fireEvent.click(screen.getByTestId('collab-task-voice'));
  return { submit, updateLimits: (limits: WorkerTeamLimits) => view.rerender(<Planner onSubmit={submit} limits={limits} />) };
}

function tasksSubmitted(submit: ReturnType<typeof recordForFirstMember>['submit']) {
  return submit.mock.calls[0]?.[0].map(({ id, values }) => [id, values.initialTask]);
}

afterEach(() => {
  cleanup();
  directorySnapshot.devices = [];
  setCurrentAuthDeviceId(null);
  window.localStorage.clear();
  setDataOwnerGeneration(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  recognition.clear();
  refiningAfterStop.clear();
});

describe('team planner voice tasks', () => {
  it('waits for the full task before submitting it under the recorded member ID', async () => {
    const { submit } = recordForFirstMember();
    const start = screen.getByRole('button', { name: 'orca.teamView.start 2' });
    fireEvent.click(start);
    expect(submit).not.toHaveBeenCalled();
    expect((start as HTMLButtonElement).disabled).toBe(true);

    await act(async () => recognition.get('first')!.resolve('Draft: inspect the release notes.'));

    expect(submit).toHaveBeenCalledTimes(1);
    expect(tasksSubmitted(submit)).toEqual([
      ['first', 'Draft: inspect the release notes.'],
      ['second', 'Check the patch.'],
    ]);
  });

  it('finishes recording before switching the only mounted editor to another member', async () => {
    const { submit } = recordForFirstMember();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Draft: ');

    await act(async () => recognition.get('first')!.resolve('Draft: check the project settings.'));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Check the patch.');
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(tasksSubmitted(submit)).toEqual([
      ['first', 'Draft: check the project settings.'],
      ['second', 'Check the patch.'],
    ]);
  });

  it('keeps the original editor and text when recognition fails', async () => {
    const { submit } = recordForFirstMember();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    await act(async () => recognition.get('first')!.resolve(null));

    expect(submit).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Draft: ');
    expect(screen.getByRole('dialog').isConnected).toBe(true);
  });

  it.each([
    ['submit', 'orca.teamView.start 2'],
    ['switch members', 'orca.createWorker.templates.reviewer.name'],
  ])('does not %s when stop returns text while refinement continues', async (_action, button) => {
    const { submit } = recordForFirstMember();
    refiningAfterStop.add('first');
    fireEvent.click(screen.getByRole('button', { name: button }));

    await act(async () => recognition.get('first')!.resolve('Draft: intermediate recognition.'));

    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }).getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Draft: intermediate recognition.');
  });

  it.each(['add member', 'apply template'])('keeps the existing drafts when %s no longer fits after recognition', async (action) => {
    const { submit, updateLimits } = recordForFirstMember();
    if (action === 'add member') {
      fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.addMember' }));
      fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    }
    updateLimits({ ...limitsWithRoom, activeCount: action === 'add member' ? 6 : 7 });

    await act(async () => recognition.get('first')!.resolve('Draft: finish the original assignment.'));

    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Draft: finish the original assignment.');
    updateLimits(limitsWithRoom);
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(tasksSubmitted(submit)).toEqual([
      ['first', 'Draft: finish the original assignment.'],
      ['second', 'Check the patch.'],
    ]);
  });
});

describe('team planner header and footer', () => {
  it('keeps two header lines and marks the selected template after an edit', () => {
    render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} initiallyEmpty />);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const header = within(screen.getByRole('dialog').querySelector('header')!);
    expect(header.getByText('orca.teamView.emptyTeam')).toBeTruthy();
    expect(header.queryByText('orca.teamView.planner')).toBeNull();

    const template = within(screen.getByRole('navigation')).getByRole('button', { name: 'orca.teamView.developmentReview' });
    fireEvent.click(template);
    expect(template.getAttribute('aria-pressed')).toBe('true');
    expect(header.getByText('orca.teamView.memberCount 2 · orca.teamView.computerCount 1')).toBeTruthy();
    expect(within(template).queryByText('orca.teamView.modifiedTemplate')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Review the release.' } });
    expect(template.getAttribute('aria-pressed')).toBe('true');
    expect(within(template).getByText('orca.teamView.modifiedTemplate')).toBeTruthy();
    expect(header.queryByText('orca.teamView.modifiedTemplate')).toBeNull();

    fireEvent.click(template);
    expect(within(template).queryByText('orca.teamView.modifiedTemplate')).toBeNull();
  });

  it('replaces the normal footer hint with the soft limit warning and restores it when there is room', () => {
    const openSettings = vi.fn();
    const planner = (softLimit: number, onOpenLimitSettings?: () => void, valid = true) => <Planner onSubmit={vi.fn()} limits={{ ...limitsWithRoom, softLimit }}
      validateMember={() => valid} onOpenLimitSettings={onOpenLimitSettings} submitHint="Send a first message to create the team." />;
    const view = render(planner(2, openSettings));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const footer = within(screen.getByRole('dialog').querySelector('footer')!);
    expect(footer.getByText('Send a first message to create the team.')).toBeTruthy();
    const settingsName = 'orca.rolePill.settingsCollaboration';
    expect(footer.queryByRole('button', { name: settingsName })).toBeNull();
    view.rerender(planner(1, openSettings));
    const settings = footer.getByRole('button', { name: settingsName });
    const hint = footer.getByRole('status');
    expect(settings.previousElementSibling).toBe(hint);
    expect(settings.parentElement?.contains(footer.getByRole('button', { name: 'orca.teamView.start 2' }))).toBe(false);
    fireEvent.click(settings);
    expect(openSettings).toHaveBeenCalledOnce();
    view.rerender(planner(1, openSettings, false));
    expect(footer.getByRole('status').textContent).toBe('orca.teamView.invalidMember');
    expect(footer.queryByRole('button', { name: settingsName })).toBeNull();
    view.rerender(planner(1, openSettings));
    expect(footer.getByRole('button', { name: settingsName })).toBeTruthy();
    view.rerender(planner(1));
    expect(footer.queryByRole('button', { name: settingsName })).toBeNull();
    expect(footer.getByRole('status').textContent).toBe('orca.rolePill.softLimitHint 1');
    expect(footer.queryByText('Send a first message to create the team.')).toBeNull();
    view.rerender(planner(2));
    expect(footer.queryByRole('status')).toBeNull();
    expect(footer.getByText('Send a first message to create the team.')).toBeTruthy();
  });
});

describe('narrow team planner navigation', () => {
  it('reveals the editor once per explicit activation and returns focus without clearing the draft', async () => {
    vi.stubGlobal('innerWidth', 640);
    const user = userEvent.setup();
    render(<AppearanceMotionContext.Provider value>
      <Planner onSubmit={vi.fn()} limits={limitsWithRoom} />
    </AppearanceMotionContext.Provider>);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const canvas = screen.getByTestId('worker-team-canvas');
    const scrollArea = canvas.parentElement!;
    const scrollTo = vi.fn();
    Object.defineProperties(scrollArea, { scrollTo: { value: scrollTo }, clientHeight: { value: 400 } });
    let editorTop = 500;
    const rect = (top: number, height: number) => new DOMRect(0, top, 300, height);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'TEXTAREA') return rect(editorTop + 40, 88);
      if (this.querySelector(':scope > button[aria-label="orca.teamView.returnToCanvas"]')) return rect(editorTop, 24);
      if (this.dataset.teamMemberId) return rect(-100, 60);
      return rect(0, 400);
    });
    const card = within(canvas).getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
    expect(scrollTo).not.toHaveBeenCalled();
    card.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 484, behavior: 'instant' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep this draft.' } });
    expect(scrollTo).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.returnToCanvas' }));
    expect(document.activeElement).toBe(card);
    expect(card.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Keep this draft.');
    expect(scrollTo).toHaveBeenLastCalledWith({ top: -100, behavior: 'instant' });

    editorTop = 120;
    fireEvent.click(card);
    await act(async () => { await new Promise(requestAnimationFrame); });
    expect(scrollTo).toHaveBeenCalledTimes(2);
    editorTop = 500;
    fireEvent.click(card);
    await waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(3));

    vi.stubGlobal('innerWidth', 720);
    fireEvent.click(card);
    await act(async () => { await new Promise(requestAnimationFrame); });
    expect(scrollTo).toHaveBeenCalledTimes(3);
  });

  it('scrolls the narrow existing editor into view and returns focus with edits intact', async () => {
    vi.stubGlobal('innerWidth', 640);
    const user = userEvent.setup();
    render(<AppearanceMotionContext.Provider value>
      <Planner onSubmit={vi.fn()} limits={limitsWithRoom} onSaveExistingMember={async () => true}
        existingMembers={[{ id: 'existing', name: 'Existing reviewer', executionDeviceId: null,
          identity: { workerId: 'existing', role: 'reviewer', label: 'reviewer' } }]} />
    </AppearanceMotionContext.Provider>);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const scrollArea = screen.getByTestId('worker-team-canvas').parentElement!;
    const scrollTo = vi.fn();
    Object.defineProperties(scrollArea, { scrollTo: { value: scrollTo }, clientHeight: { value: 400 } });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-existing-runtime')) return new DOMRect(0, 540, 300, 68);
      if (this.querySelector(':scope > div > button[aria-label="orca.teamView.returnToCanvas"]')) return new DOMRect(0, 500, 300, 24);
      if (this.dataset.teamMemberId === 'existing') return new DOMRect(0, -100, 300, 60);
      return new DOMRect(0, 0, 300, 400);
    });
    const reviewer = 'orca.createWorker.templates.reviewer.name';
    const card = within(screen.getByRole('group', { name: reviewer })).getByRole('button', { name: reviewer });
    card.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 484, behavior: 'instant' }));
    expandExistingIdentity();
    const label = screen.getByRole<HTMLInputElement>('textbox', { name: 'orca.editWorker.labelLabel' });
    fireEvent.change(label, { target: { value: 'review-layout' } });
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.returnToCanvas' }));
    expect(document.activeElement).toBe(card);
    expect(card.getAttribute('aria-pressed')).toBe('true');
    expect(label.value).toBe('review-layout');
    expect(scrollTo).toHaveBeenLastCalledWith({ top: -100, behavior: 'instant' });
  });

  it('preserves both append counts when the lead name has too little room', () => {
    const observers = new Map<Element, () => void>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly callback: () => void) {}
      observe(element: Element) { observers.set(element, this.callback); }
      disconnect() {}
    });
    const planner = (leadName: string) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      existingMembers={[{ id: 'existing', name: 'Researcher', executionDeviceId: null }]} leadName={leadName} />;
    const view = render(planner('Example Lead'));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const counts = screen.getByText('orca.teamView.existingCount 1 · orca.teamView.appendCount 2');
    const subtitle = counts.parentElement!;
    let available = 140;
    Object.defineProperty(subtitle, 'clientWidth', { get: () => available });
    Object.defineProperty(counts, 'scrollWidth', { value: 120 });
    const separator = () => within(subtitle).queryByText('·');
    act(() => observers.get(subtitle)!());
    expect(within(subtitle).queryByTitle('Example Lead')).toBeNull();
    expect(separator()).toBeNull();
    expect(subtitle.firstElementChild).toBe(counts);

    available = 225;
    act(() => observers.get(subtitle)!());
    expect(within(subtitle).getByTitle('Example Lead')).toBeTruthy();
    expect(separator()).toBeTruthy();
    view.rerender(planner('  '));
    expect(separator()).toBeNull();
    expect(subtitle.firstElementChild).toBe(counts);
  });

  it('keeps the append counts at full width when a long lead name still shares the header row', () => {
    render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      existingMembers={[{ id: 'existing', name: 'Researcher', executionDeviceId: null }]}
      leadName="Fix the team planner header layout for long session titles" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const counts = screen.getByText('orca.teamView.existingCount 1 · orca.teamView.appendCount 2');
    const lead = within(counts.parentElement!).getByTitle('Fix the team planner header layout for long session titles');
    expect(lead.classList.contains('truncate')).toBe(true);
    expect(counts.classList.contains('min-w-0')).toBe(false);
    expect(counts.classList.contains('shrink-0')).toBe(true);
  });

  it('keeps the footer quiet while the open local picker remains usable during device loading', () => {
    vi.useFakeTimers();
    try {
      render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} initiallyEmpty devicesReady={false}
        existingMembers={[{ id: 'existing', name: 'Researcher', executionDeviceId: null }]} />);
      fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
      const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
      fireEvent.click(settings.getByRole('button', { name: 'orca.teamView.addMember' }));
      expect(screen.getByRole('dialog', { name: 'orca.teamView.addMember' })).toBeTruthy();
      act(() => vi.advanceTimersByTime(300));
      const footer = within(screen.getByRole('button', { name: 'orca.teamProgress.done' }).closest('footer')!);
      expect(footer.queryByRole('status')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the footer delay only while an add action is blocked, and restores the normal hint', () => {
    vi.useFakeTimers();
    try {
      const planner = (devicesReady: boolean, limits = limitsWithRoom) => <Planner
        onSubmit={vi.fn()} limits={limits} devicesReady={devicesReady} submitHint="Keep this footer ready." />;
      const view = render(planner(false));
      fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
      const footer = within(screen.getByRole('dialog').querySelector('footer')!);
      const add = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
      const submit = footer.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start 2' });
      expect(add.disabled).toBe(true);
      expect(submit.disabled).toBe(false);
      act(() => vi.advanceTimersByTime(299));
      expect(footer.queryByRole('status')).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(footer.getByRole('status').textContent).toBe('bots.cloud.loadingDevices');
      expect(submit.disabled).toBe(false);
      view.rerender(planner(true));
      expect(footer.queryByRole('status')).toBeNull();
      expect(footer.getByText('Keep this footer ready.').closest('[aria-hidden="true"]')).toBeNull();

      view.rerender(planner(false, { ...limitsWithRoom, activeCount: 8 }));
      act(() => vi.advanceTimersByTime(300));
      expect(footer.getByRole('status').textContent).not.toBe('bots.cloud.loadingDevices');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('team planner device layout', () => {
  it('reserves space for remote computers before enabling the local add button', () => {
    const remote = { deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, online: true } as const;
    const planner = (ready: boolean) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      devicesReady={ready} devices={ready ? [remote] : []} />;
    const view = render(planner(false));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const local = screen.getByTestId('worker-team-local-device');
    const grid = local.parentElement!;
    const add = () => within(local).getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
    expect(grid.getAttribute('aria-busy')).toBe('true');
    expect(within(grid).getByText('bots.cloud.loadingDevices')).toBeTruthy();
    expect(grid.parentElement?.hasAttribute('data-local-columns')).toBe(false);
    expect(add().disabled).toBe(true);

    view.rerender(planner(true));
    expect(grid.getAttribute('aria-busy')).not.toBe('true');
    expect(within(grid).queryByText('bots.cloud.loadingDevices')).toBeNull();
    expect(within(grid).getByRole('region', { name: 'orca.teamView.anotherComputer' })).toBeTruthy();
    expect(grid.parentElement?.hasAttribute('data-local-columns')).toBe(false);
    expect(add().disabled).toBe(false);
  });

  it('keeps the fixed local add action available while checking remote residents', () => {
    const planner = (devicesReady: boolean) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      existingMembers={[{ id: 'member', name: 'Reviewer', executionDeviceId: 'remote' }]} initiallyEmpty devicesReady={devicesReady} />;
    const view = render(planner(false));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    expect(screen.queryByText('ccAgent.sidebar.deviceGroup.offline')).toBeNull();
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    fireEvent.click(settings.getByRole('button', { name: 'orca.teamView.addMember' }));
    expect(screen.getByRole('dialog', { name: 'orca.teamView.addMember' })).toBeTruthy();
    view.rerender(planner(true));
    expect(screen.getByText('ccAgent.sidebar.deviceGroup.offline')).toBeTruthy();
  });

  it('keeps loaded remote members and their controls during refresh only for the same Lead', () => {
    setDataOwnerGeneration(ownerId);
    const owner = getDataOwnerGeneration();
    const remote = { deviceId: 'remote', name: 'Mini', platform: 'darwin', supported: true, online: true } as const;
    const onArchiveExistingMember = vi.fn();
    const initialMembers = [{
      id: 'draft',
      values: { ...createWorkerDraft(false), selectedRole: 'developer', executionDeviceId: remote.deviceId },
    }];
    const planner = (team: string, ready: boolean, name: string, online = true) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      draftMemoryScope={workerTeamAppendDraftScope(owner, team)} devicesReady={ready} devices={ready ? [{ ...remote, online }] : []}
      initialMembers={initialMembers} existingMembers={[{ id: 'member', name, executionDeviceId: remote.deviceId }]}
      onArchiveExistingMember={onArchiveExistingMember} />;
    const view = render(planner('first', false, 'Reviewer'));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const dialog = within(screen.getByRole('dialog'));
    const selectionName = 'orca.createWorker.templates.developer.name';
    const archiveName = 'orca.rolePill.archiveWorkerAria';
    expect(dialog.getAllByText('bots.cloud.loadingDevices').length).toBeGreaterThan(0);
    expect(dialog.queryByText('Reviewer')).toBeNull();
    expect(dialog.queryByRole('button', { name: selectionName })).toBeNull();

    view.rerender(planner('first', true, 'Reviewer'));
    const device = within(dialog.getByRole('region', { name: remote.name }));
    const selectMember = device.getByRole('button', { name: selectionName });
    const archiveMember = device.getByRole('button', { name: archiveName });
    const submit = () => dialog.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 1' });
    expect(selectMember.getAttribute('aria-describedby')).toBe('draft-pending');
    expect(submit().disabled).toBe(false);

    view.rerender(planner('first', false, 'Reviewer'));
    expect(dialog.queryByText('bots.cloud.loadingDevices')).toBeNull();
    expect(device.getByText('Reviewer')).toBeTruthy();
    expect(device.getByRole('button', { name: selectionName })).toBe(selectMember);
    expect(device.getByRole('button', { name: archiveName })).toBe(archiveMember);
    expect(selectMember.getAttribute('aria-describedby')).toBe('draft-pending');
    expect(submit().disabled).toBe(true);
    fireEvent.click(selectMember);
    expect(selectMember.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(archiveMember);
    expect(onArchiveExistingMember).toHaveBeenCalledWith('member');

    view.rerender(planner('first', true, 'Reviewer', false));
    const offlineMember = dialog.getByRole('button', { name: selectionName });
    expect(offlineMember.getAttribute('aria-describedby')).toBe('draft-pending draft-error');
    expect(dialog.getAllByText('orca.teamView.invalidMember').length).toBeGreaterThan(0);
    expect(submit().disabled).toBe(true);

    view.rerender(planner('second', true, 'Other reviewer'));
    const nextDeviceCard = dialog.getByRole('region', { name: remote.name });
    const nextDevice = within(nextDeviceCard);
    const nextSelect = nextDevice.getByRole('button', { name: selectionName });
    const nextArchive = nextDevice.getByRole('button', { name: archiveName });

    view.rerender(planner('second', false, 'Other reviewer'));
    expect(dialog.getByRole('region', { name: remote.name })).toBe(nextDeviceCard);
    expect(nextDevice.getByText('Other reviewer')).toBeTruthy();
    expect(nextDevice.getByRole('button', { name: selectionName })).toBe(nextSelect);
    expect(nextDevice.getByRole('button', { name: archiveName })).toBe(nextArchive);

    view.rerender(planner('third', false, 'Unloaded reviewer'));
    expect(dialog.getAllByText('bots.cloud.loadingDevices').length).toBeGreaterThan(0);
    expect(dialog.queryByRole('region', { name: remote.name })).toBeNull();
    expect(dialog.queryByText('Unloaded reviewer')).toBeNull();
    expect(dialog.queryByRole('button', { name: archiveName })).toBeNull();
  });

  it('keeps an open remote add-member popover during refresh and closes it if the device goes offline', () => {
    setDataOwnerGeneration(ownerId);
    const owner = getDataOwnerGeneration();
    const remote = { deviceId: 'remote', name: 'Mini', platform: 'darwin', supported: true, online: true } as const;
    const planner = (ready: boolean, online = true) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      draftMemoryScope={workerTeamAppendDraftScope(owner, 'refresh-add-popover')}
      devicesReady={ready} devices={ready ? [{ ...remote, online }] : []}
      existingMembers={[{ id: 'member', name: 'Reviewer', executionDeviceId: remote.deviceId }]} />;
    const view = render(planner(true));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const device = within(screen.getByRole('region', { name: remote.name }));
    fireEvent.click(device.getByRole('button', { name: 'orca.teamView.addToComputer' }));
    expect(screen.getByRole('dialog', { name: 'orca.teamView.addToComputer' })).toBeTruthy();

    view.rerender(planner(false));
    expect(screen.getByRole('dialog', { name: 'orca.teamView.addToComputer' })).toBeTruthy();

    view.rerender(planner(true, false));
    expect(screen.queryByRole('dialog', { name: 'orca.teamView.addToComputer' })).toBeNull();
  });

  it('waits for remote execution options before adding a role from an open popover', () => {
    const remote = { deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, online: true } as const;
    const planner = (ready: boolean) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      devicesReady={ready} devices={ready ? [remote] : []} />;
    const view = render(planner(true));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mini orca.createWorker.deviceOnline' }));
    const picker = screen.getByRole('dialog', { name: 'orca.teamView.addToComputer' });
    const role = within(picker).getByRole('radio', { name: 'orca.createWorker.templates.developer.name' });
    fireEvent.click(within(picker).getByRole('button', { name: 'orca.createWorker.addRole' }));
    const input = within(picker).getByRole<HTMLInputElement>('textbox');
    fireEvent.change(input, { target: { value: 'Reviewer' } });

    view.rerender(planner(false));
    expect(role.matches(':disabled')).toBe(true);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('dialog', { name: 'orca.teamView.addToComputer' })).toBe(picker);

    view.rerender(planner(true));
    expect(input.value).toBe('Reviewer');
    expect(role.matches(':disabled')).toBe(false);
    fireEvent.click(role);
    expect(within(screen.getByRole('region', { name: 'Mini' })).getByRole('button', { pressed: true })).toBeTruthy();
  });

  it('keeps the selected existing remote member device name during refresh', () => {
    setDataOwnerGeneration(ownerId);
    const owner = getDataOwnerGeneration();
    const remote = { deviceId: 'remote', name: 'Mini', platform: 'darwin', supported: true, online: true } as const;
    const planner = (ready: boolean, devices: readonly WorkerTeamDevice[] = ready ? [remote] : []) => (
      <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
        draftMemoryScope={workerTeamAppendDraftScope(owner, 'refresh-existing-device')}
        devicesReady={ready} devices={[...devices]} initiallyEmpty
        existingMembers={[{ id: 'member', name: 'Reviewer', executionDeviceId: remote.deviceId }]} />
    );
    const view = render(planner(true));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reviewer' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    expect(settings.getByText(remote.name)).toBeTruthy();
    expect(settings.queryByText('orca.rolePill.unknownDevice')).toBeNull();

    view.rerender(planner(false));
    expect(settings.getByText(remote.name)).toBeTruthy();
    expect(settings.queryByText('orca.rolePill.unknownDevice')).toBeNull();

    view.rerender(planner(true, []));
    expect(settings.getByText('orca.rolePill.unknownDevice')).toBeTruthy();
  });

  it('keeps real warnings and never reuses a valid card for a different draft during refresh', () => {
    const remote = { deviceId: 'remote', name: 'Mini', platform: 'darwin', supported: true, online: true } as const;
    const valid = { id: 'dev', values: { ...createWorkerDraft(false), selectedRole: 'developer', executionDeviceId: remote.deviceId } };
    const invalid = { id: 'qa', values: { ...valid.values, selectedRole: 'tester', model: 'missing' } };
    const planner = (ready: boolean, developer = valid) => (
      <Tooltip.Provider>
        <WorkerTeamView open onClose={vi.fn()} lead={{ name: 'Lead' }}
          draft={{ members: [developer, invalid], pinnedDevices: [], customRoles: [] }} onDraftChange={vi.fn()}
          devicesReady={ready} devices={ready ? [remote] : []} roles={['developer', 'tester']} companions={[]}
          limits={limitsWithRoom} Editor={Editor} restoreMember={() => createWorkerDraft(false)} changeRole={(values) => values}
          validateMember={values => ready && values.model !== 'missing'} modelLabel={() => 'Model'} onSubmit={vi.fn()}
          memberWarning={id => id === 'dev' && developer.values.model !== 'missing' ? 'Stale preparation warning' : undefined} />
      </Tooltip.Provider>
    );
    const view = render(planner(true));
    expect(document.getElementById('dev-error')).toBeNull();
    expect(document.getElementById('qa-error')?.textContent).toBe('orca.teamView.invalidMember');
    view.rerender(planner(false));
    expect(document.getElementById('dev-error')).toBeNull();
    expect(document.getElementById('qa-error')?.textContent).toBe('orca.teamView.invalidMember');
    view.rerender(planner(false, { ...valid, values: { ...valid.values, model: 'missing' } }));
    expect(document.getElementById('dev-error')?.textContent).toBe('orca.teamView.invalidMember');
  });

  it('reuses a single-computer layout on remount only for the same team', () => {
    setDataOwnerGeneration(ownerId);
    const open = (team: string, ready: boolean) => {
      const view = render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} devicesReady={ready}
        draftMemoryScope={workerTeamAppendDraftScope(getDataOwnerGeneration(), team)} />);
      fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
      return view;
    };
    const columns = () => screen.getByRole('region', { name: 'orca.teamView.members' }).getAttribute('data-local-columns');
    const first = open('first', true);
    expect(columns()).toBe('1');
    first.unmount();
    const reopened = open('first', false);
    expect(columns()).toBe('1');
    reopened.unmount();
    open('second', false);
    expect(columns()).toBeNull();
  });

  it('labels an unrecognized engine with its full name on the generic icon', () => {
    render(<WorkerModelSourceMark agent="acp" label="Studio Engine" />);
    const mark = screen.getByRole('img', { name: 'Studio Engine' });
    expect(mark.getAttribute('title')).toBe('Studio Engine');
    expect(mark.querySelector('svg.lucide-puzzle')).toBeTruthy();
  });

  it('labels the member icon with the explicit plugin engine name even with a model source', () => {
    render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      firstMemberValues={{ pluginEngine: { providerId: 'acp-plugin:dsh', modelId: 'dsh-pro' }, modelGroup: 'dsh-source' }}
      engineName={(id) => id === 'first' ? 'DSH' : undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const member = screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
    const mark = within(member).getByRole('img', { name: 'DSH' });
    expect(mark.getAttribute('title')).toBe('DSH');
    expect(mark.querySelector('svg.lucide-puzzle')).toBeTruthy();
    expect(member.getAttribute('aria-description')).toBe('DSH');
    expect(within(member).getByText('dsh-pro')).toBeTruthy();
  });

  it('shows the permission for a status-marked member only when its mode is known', () => {
    const memberStatus = new Map([['first', 'Already on the team'], ['second', 'Already on the team']]);
    render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} memberStatus={memberStatus}
      memberPermission={(id) => id === 'first' ? { mode: 'auto', followingDefault: false } : undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const known = screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
    const unknown = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    expect(known.getAttribute('aria-describedby')?.split(' ')).toEqual(['first-status', 'first-permission', 'first-task']);
    expect(within(known).getByRole('img', { name: 'orca.teamView.memberPermissionLabel' }).classList.contains('lucide-sparkles')).toBe(true);
    expect(within(known).getByText('Draft:').parentElement?.querySelector('svg.lucide-message-square-text')).toBeTruthy();
    expect(unknown.getAttribute('aria-describedby')?.split(' ')).toEqual(['second-status', 'second-task']);
    expect(within(unknown).queryByRole('img', { name: 'orca.teamView.memberPermissionLabel' })).toBeNull();
  });

  it('opens the local add popover on entry and keeps member settings empty until selection', async () => {
    const onSubmit = vi.fn();
    const planner = (limits: WorkerTeamLimits) => <Planner onSubmit={onSubmit} limits={limits} autoOpenAddMember initiallyEmpty />;
    const view = render(planner(limitsWithRoom));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));

    const device = within(screen.getByTestId('worker-team-local-device'));
    const add = device.getByRole('button', { name: 'orca.teamView.addMember' });
    const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));

    expect(add.getAttribute('aria-expanded')).toBe('true');
    expect(picker.getByText('orca.createWorker.memberLabel')).toBeTruthy();
    expect(picker.getByText('orca.createWorker.templateLabel')).toBeTruthy();
    expect(settings.getByText('orca.teamView.selectMember')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'orca.teamView.anotherComputer' })).toBeNull();
    expect(device.getByText('orca.createWorker.deviceOnline')).toBeTruthy();

    fireEvent.click(picker.getByRole('button', { name: 'orca.teamView.closeAddMember' }));
    expect(add.getAttribute('aria-expanded')).toBe('false');
    view.rerender(planner({ ...limitsWithRoom, hardLimit: 2 }));
    view.rerender(planner(limitsWithRoom));
    expect(add.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(add);
    expect(add.getAttribute('aria-expanded')).toBe('true');
  });

  it.each(['limits', 'devices'] as const)('waits for late %s before opening the add popover', async (late) => {
    const onSubmit = vi.fn();
    const planner = (limits: WorkerTeamLimits | null, devicesReady: boolean) => (
      <Planner onSubmit={onSubmit} limits={limits} devicesReady={devicesReady} autoOpenAddMember initiallyEmpty />
    );
    const view = render(planner(late === 'limits' ? null : limitsWithRoom, late !== 'devices'));
    await userEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    expect(screen.queryByRole('dialog', { name: 'orca.teamView.addMember' })).toBeNull();

    view.rerender(planner(limitsWithRoom, true));
    expect(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' })).toBeTruthy();
  });

  it('waits for the team canvas entrance animation to finish before opening the add popover', async () => {
    const onSubmit = vi.fn();
    const planner = (limits: WorkerTeamLimits | null) => (
      <Planner onSubmit={onSubmit} limits={limits} autoOpenAddMember initiallyEmpty />
    );
    const view = render(planner(null));
    await userEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const panel = screen.getByRole('dialog');
    const entrance = Promise.withResolvers<void>();
    Object.defineProperty(panel, 'getAnimations', {
      value: () => [{ playState: 'running', finished: entrance.promise }],
    });
    view.rerender(planner(limitsWithRoom));
    expect(screen.queryByRole('dialog', { name: 'orca.teamView.addMember' })).toBeNull();

    await act(async () => entrance.resolve());
    expect(screen.getByRole('dialog', { name: 'orca.teamView.addMember' })).toBeTruthy();
  });

  it('identifies an unnamed local computer in the member settings', () => {
    const onSubmit = vi.fn();
    const localLabel = 'orca.createWorker.thisComputer';
    const planner = (name: string) => <Planner onSubmit={onSubmit} limits={limitsWithRoom}
      leadComputer={{ name, platform: 'darwin', isCurrent: true }} />;
    const view = render(planner(localLabel));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const card = within(screen.getByRole('region', { name: 'orca.teamView.members' }));
    fireEvent.click(card.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    expect(card.getByText('orca.createWorker.deviceOnline')).toBeTruthy();
    expect(settings.getByText('orca.teamView.localComputerDescription')).toBeTruthy();

    view.rerender(planner('MacBook Pro'));
    expect(settings.getByText(`MacBook Pro · ${localLabel}`)).toBeTruthy();
  });

  it.each([true, false])('leaves the add popover closed for an existing team (limits loaded: %s)', async (limitsLoaded) => {
    const onSubmit = vi.fn();
    const planner = (limits: WorkerTeamLimits | null) => <Planner onSubmit={onSubmit} limits={limits} autoOpenAddMember />;
    const view = render(planner(limitsLoaded ? limitsWithRoom : null));
    await userEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const add = screen.getByRole('button', { name: 'orca.teamView.addMember' });

    expect(add.getAttribute('aria-expanded')).toBe('false');
    view.rerender(planner(limitsWithRoom));
    expect(add.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('dialog', { name: 'orca.teamView.addMember' })).toBeNull();

    await userEvent.click(add);
    expect(screen.getByRole('dialog', { name: 'orca.teamView.addMember' })).toBeTruthy();
  });

  it('opens the existing add menu from the settings pane when only existing members are present', async () => {
    const user = userEvent.setup();
    render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} initiallyEmpty
      existingMembers={[{ id: 'existing', name: 'Existing reviewer', executionDeviceId: null }]} />);
    await user.click(screen.getByRole('button', { name: 'Open planner' }));

    const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
    const grid = within(screen.getByTestId('worker-team-local-device'));
    expect(settings.getByText('orca.teamView.selectMember')).toBeTruthy();
    expect(grid.getByRole('button', { name: 'Existing reviewer' }).getAttribute('aria-pressed')).toBe('false');

    const shortcut = settings.getByRole('button', { name: 'orca.teamView.addMember' });
    await user.click(shortcut);
    expect(grid.getByRole('button', { name: 'orca.teamView.addMember' }).getAttribute('aria-expanded')).toBe('true');
    const picker = within(screen.getByRole('dialog', { name: 'orca.teamView.addMember' }));
    await user.click(picker.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    expect(settings.queryByText('orca.teamView.selectMember')).toBeNull();
    expect(settings.getByRole('button', { name: 'orca.teamView.changeRole' })).toBeTruthy();
  });

  it('does not reopen automatically when an empty team first reaches the hard limit', async () => {
    const onSubmit = vi.fn();
    const planner = (limits: WorkerTeamLimits | null) => <Planner onSubmit={onSubmit} limits={limits} autoOpenAddMember initiallyEmpty />;
    const view = render(planner(null));
    await userEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const add = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' });
    expect(add.disabled).toBe(true);
    view.rerender(planner({ ...limitsWithRoom, activeCount: 8 }));
    expect(add.disabled).toBe(true);

    view.rerender(planner(limitsWithRoom));
    expect(add.disabled).toBe(false);
    expect(add.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens roles for the chosen computer without focusing its connection tooltip', async () => {
    const device: WorkerTeamDevice = { deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, online: true, protocol: 'agent-net' };
    const user = userEvent.setup();
    render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} devices={[device]} />);
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    await user.click(screen.getByRole('button', { name: 'Mini orca.createWorker.deviceOnline' }));
    const picker = screen.getByRole('dialog', { name: 'orca.teamView.addToComputer' });
    await waitFor(() => expect(picker.contains(document.activeElement)).toBe(true));
    expect(screen.queryByRole('tooltip')).toBeNull();
    await user.click(within(picker).getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    const remote = screen.getByRole('region', { name: 'Mini' });
    expect(within(remote).getByRole('button', { pressed: true })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'orca.teamView.addToComputer' })).toBeNull();
  });

  it.each(['full team', 'offline device'] as const)('forgets an open add popover when it becomes unavailable (%s)', (reason) => {
    const device: WorkerTeamDevice = { deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, online: true };
    const onSubmit = vi.fn();
    const planner = (limits: WorkerTeamLimits, online: boolean) =>
      <Planner onSubmit={onSubmit} limits={limits} devices={[{ ...device, online }]} />;
    const view = render(planner(limitsWithRoom, true));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mini orca.createWorker.deviceOnline' }));
    const add = within(screen.getByRole('region', { name: 'Mini' })).getByRole('button', {
      name: 'orca.teamView.addToComputer',
    }) as HTMLButtonElement;
    expect(add.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('dialog', { name: 'orca.teamView.addToComputer' })).toBeTruthy();

    view.rerender(planner({ ...limitsWithRoom, hardLimit: reason === 'full team' ? 2 : 8 }, reason !== 'offline device'));
    expect(add.disabled).toBe(true);
    expect(add.getAttribute('aria-expanded')).toBe('false');
    view.rerender(planner(limitsWithRoom, true));
    const restoredAdd = within(screen.getByRole('region', { name: 'Mini' }))
      .getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addToComputer' });
    expect(restoredAdd.disabled).toBe(false);
    expect(restoredAdd.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps an offline pinned computer removable until it is removed from the draft', () => {
    const device: WorkerTeamDevice = { deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, online: true };
    const onSubmit = vi.fn();
    const planner = (online: boolean) => <Planner onSubmit={onSubmit} limits={limitsWithRoom} devices={[{ ...device, online }]} />;
    const view = render(planner(true));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mini orca.createWorker.deviceOnline' }));

    view.rerender(planner(false));
    expect(screen.getByTestId('worker-team-local-device')).toBe(screen.getByRole('region', { name: 'orca.createWorker.thisComputer' }));
    const remote = within(screen.getByRole('region', { name: 'Mini' }));
    expect(remote.getByText('ccAgent.sidebar.deviceGroup.offline')).toBeTruthy();
    fireEvent.click(remote.getByRole('button', { name: 'orca.teamView.removeComputer' }));
    expect(screen.queryByRole('region', { name: 'Mini' })).toBeNull();
    expect(screen.getByTestId('worker-team-local-device')).toBeTruthy();
  });

  it('uses the current device directory name even when the canvas initially had only the local label', () => {
    setCurrentAuthDeviceId('this-mac');
    const leadComputer = { name: 'orca.createWorker.thisComputer', platform: 'darwin', isCurrent: true };
    const onSubmit = vi.fn();
    const devices = [{ deviceId: 'other-mac', name: 'Studio Mac', platform: 'darwin', online: true, supported: true }];
    const view = render(<Planner onSubmit={onSubmit} limits={limitsWithRoom} devices={devices} leadComputer={leadComputer} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    expect(screen.getByRole('region', { name: leadComputer.name })).toBeTruthy();

    const row = {
      appVersion: null, lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true,
    };
    directorySnapshot.devices = [
      { ...row, deviceId: 'other-mac', name: 'Studio Mac', isSelf: false, platform: 'darwin' },
      { ...row, deviceId: 'this-mac', name: 'MacBook Pro', isSelf: false, platform: 'darwin' },
    ];
    view.rerender(<Planner onSubmit={onSubmit} limits={limitsWithRoom} devices={devices} leadComputer={leadComputer} />);
    const card = screen.getByRole('region', { name: 'MacBook Pro' });
    expect(within(card).getByText('orca.createWorker.deviceOnline')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Studio Mac' })).toBeNull();

    view.rerender(<Planner onSubmit={onSubmit} limits={limitsWithRoom} devices={devices}
      leadComputer={{ ...leadComputer, isCurrent: false, name: 'Remote Lead' }} />);
    expect(screen.getByRole('region', { name: 'Remote Lead' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'MacBook Pro' })).toBeNull();
  });

  it('shows local and remote device status in the subtitle without coloring the card', async () => {
    const mini: WorkerTeamDevice = {
      deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, online: true, protocol: 'device-link',
    };
    const onSubmit = vi.fn();
    const planner = (devices: WorkerTeamDevice[]) => <Planner onSubmit={onSubmit} limits={limitsWithRoom}
      devices={devices} firstMemberValues={{ executionDeviceId: mini.deviceId }} />;
    const view = render(planner([mini]));
    await userEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const local = screen.getByRole('region', { name: 'orca.createWorker.thisComputer' });
    const remote = screen.getByRole('region', { name: mini.name });
    const expectDot = (card: HTMLElement, label: string, color: string) => {
      const subtitle = within(card).getByText(label);
      expect(subtitle.previousElementSibling?.getAttribute('aria-hidden')).toBe('true');
      expect(subtitle.previousElementSibling?.classList.contains(color)).toBe(true);
    };

    expect(remote.className).toBe(local.className);
    expect(remote.hasAttribute('data-online')).toBe(false);
    expectDot(local, 'orca.createWorker.deviceOnline', 'bg-[var(--status-success)]');
    expectDot(remote, 'orca.createWorker.deviceOnline', 'bg-[var(--status-success)]');
    view.rerender(planner([{ ...mini, supported: false }]));
    expectDot(remote, 'orca.createWorker.deviceNeedsUpdate', 'bg-[var(--warning-fg)]');
    view.rerender(planner([{ ...mini, online: false }]));
    expectDot(remote, 'ccAgent.sidebar.deviceGroup.offline', 'bg-[var(--text-tertiary)]');
  });

  it.each([
    ['agent-net', 'agentNet'],
    ['device-link', 'deviceLink'],
  ] as const)('shows %s only in the canvas device status tooltip', async (protocol, protocolKey) => {
    const device: WorkerTeamDevice = { deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, online: true, protocol };
    const user = userEvent.setup();
    const planner = (creating: boolean) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      devices={[device]} firstMemberValues={{ executionDeviceId: device.deviceId }}
      activeCreationDeviceIds={creating ? new Set([device.deviceId]) : undefined} />;
    const view = render(planner(false));
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    const card = within(screen.getByRole('region', { name: device.name }));
    const connection = `settings.remoteControl.v2.protocol.${protocolKey}`;

    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(card.queryByText(connection)).toBeNull();
    await user.hover(card.getByText('orca.createWorker.deviceOnline'));
    expect((await screen.findByRole('tooltip')).textContent).toBe(connection);
    await user.hover(card.getByRole('heading', { name: device.name }));
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());

    view.rerender(planner(true));
    expect(card.getByText('orca.teamProgress.status.creating')).toBeTruthy();
    expect(card.queryByText(connection)).toBeNull();
    await user.hover(card.getByText('orca.createWorker.deviceOnline'));
    expect((await screen.findByRole('tooltip')).textContent).toBe(connection);
  });

  it.each([
    { available: true, remoteDraft: false, remoteExisting: false, single: false },
    { available: false, remoteDraft: true, remoteExisting: false, single: false },
    { available: false, remoteDraft: false, remoteExisting: true, single: false },
    { available: false, remoteDraft: false, remoteExisting: false, single: true },
  ])('keeps the local computer first and the remaining computers last ($available, $remoteDraft, $remoteExisting)', ({ available, remoteDraft, remoteExisting, single }) => {
    render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      devices={[{ deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, online: available }]}
      firstMemberValues={{ executionDeviceId: remoteDraft ? 'mini' : null }}
      existingMembers={[{ id: 'existing', name: 'Existing member', executionDeviceId: remoteExisting ? 'mini' : null }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const local = screen.getByTestId('worker-team-local-device');
    const devices = local.parentElement!;
    expect(devices.firstElementChild).toBe(local);
    expect(within(local).getByText('orca.createWorker.deviceOnline')).toBeTruthy();
    expect(devices.childElementCount).toBe(single ? 1 : 2);
    expect(devices.parentElement?.hasAttribute('data-local-columns')).toBe(single);
    if (available) expect(devices.lastElementChild).toBe(screen.getByRole('region', { name: 'orca.teamView.anotherComputer' }));
    if (remoteDraft || remoteExisting) expect(devices.lastElementChild).toBe(screen.getByRole('region', { name: 'Mini' }));
    const existingDevice = remoteExisting ? screen.getByRole('region', { name: 'Mini' }) : local;
    expect(existingDevice.querySelector('.worker-team-device-members')?.firstElementChild?.textContent).toContain('Existing member');
    expect(within(existingDevice).getByRole('img', { name: 'orca.teamView.alreadyOnTeam' })).toBeTruthy();
    expect(local.lastElementChild?.contains(within(local).getByRole('button', { name: 'orca.teamView.addMember' }))).toBe(true);
  });

  it.each([[2, 1], [3, 1], [4, 2], [5, 2], [6, 2], [7, 3], [8, 3]])(
    'allocates columns for %i local members including existing and new members',
    (total, columns) => {
      const existingMembers = Array.from({ length: total - 2 }, (_, index) => ({
        id: `existing-${index}`, name: `Existing ${index}`, executionDeviceId: null,
      }));
      render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={existingMembers}
        leadComputer={{ name: 'MacBook Pro', platform: 'darwin', isCurrent: true }} />);
      fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
      const local = screen.getByRole('region', { name: 'MacBook Pro' });
      expect(local.style.getPropertyValue('--requested-columns')).toBe(String(columns));
      expect(screen.getByRole('region', { name: 'orca.teamView.members' }).getAttribute('data-local-columns')).toBe(String(columns));
      expect(local.querySelector('.worker-team-device-members')?.childElementCount).toBe(total);
      expect(within(local).getByRole('heading', { name: 'MacBook Pro' })).toBeTruthy();
    },
  );

  it('shows the restored suggestion on an appended member and lets the user clear or edit it', () => {
    const submitted = vi.fn();
    const remembered = 'Review the release checklist.';
    render(<Planner onSubmit={submitted} limits={limitsWithRoom} initiallyEmpty
      restoreMember={() => ({ ...createWorkerDraft(false), initialTask: remembered })}
      existingMembers={[{ id: 'existing', name: 'Existing member', executionDeviceId: null }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const grid = within(screen.getByTestId('worker-team-local-device'));
    fireEvent.click(grid.getByRole('button', { name: 'orca.teamView.addMember' }));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.reviewer.name' }));
    const task = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    const reviewer = grid.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    expect(task.value).toBe(remembered);
    expect(reviewer.getAttribute('title')).toBe(remembered);
    expect(grid.getByText('Existing member')).toBeTruthy();
    fireEvent.change(task, { target: { value: '   ' } });
    expect(reviewer.getAttribute('title')).toBeNull();
    expect(within(reviewer).queryByText('orca.createWorker.initialTaskLabel:', { exact: false })).toBeNull();
    fireEvent.change(task, { target: { value: 'Check the result.' } });
    expect(within(reviewer).getByText('Check the result.')).toBeTruthy();
    expect(reviewer.getAttribute('title')).toBe('Check the result.');
  });

  it('keeps the selected member and edited task when a remote device becomes available', () => {
    const onSubmit = vi.fn();
    const planner = (online: boolean) => <Planner onSubmit={onSubmit} limits={limitsWithRoom}
      devices={[{ deviceId: 'mini', name: 'Mini', platform: 'darwin', supported: true, online }]} />;
    const view = render(planner(false));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const member = () => screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
    fireEvent.click(member());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep this draft.' } });
    expect(screen.queryByTestId('worker-execution-device')).toBeNull();
    view.rerender(planner(true));
    expect(screen.getByTestId('worker-team-local-device')).toBe(screen.getByRole('region', { name: 'orca.createWorker.thisComputer' }));
    expect(screen.getByRole('region', { name: 'orca.teamView.anotherComputer' })).toBeTruthy();
    expect(member().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByDisplayValue('Keep this draft.')).toBeTruthy();
  });

  it('keeps the Lead connector active across devices and restores it after creation', () => {
    const devices: WorkerTeamDevice[] = ['Mini', 'Studio', 'Other'].map(name => ({
      deviceId: name, name, platform: 'darwin', supported: true, online: true,
    }));
    const onSubmit = vi.fn();
    const planner = (creating: ReadonlySet<string | null>) => (
      <Planner onSubmit={onSubmit} limits={limitsWithRoom} devices={devices} activeCreationDeviceIds={creating} />
    );
    const view = render(planner(new Set()));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    for (const { name } of devices) fireEvent.click(screen.getByRole('button', { name: `${name} orca.createWorker.deviceOnline` }));
    const canvas = screen.getByTestId('worker-team-canvas');
    const line = canvas.querySelector('.worker-team-lead-line');
    expect(line?.hasAttribute('data-team-creating')).toBe(false);

    view.rerender(planner(new Set([null, 'Mini', 'Studio'])));
    const creating = ['orca.createWorker.thisComputer', 'Mini', 'Studio'];
    expect(creating.map(name => screen.getByRole('region', { name }).getAttribute('data-creating')))
      .toEqual(['true', 'true', 'true']);
    expect(screen.getByRole('region', { name: 'Other' }).hasAttribute('data-creating')).toBe(false);
    expect(line?.getAttribute('height')).toBe('40');
    expect(line?.getAttribute('data-team-creating')).toBe('true');
    expect(line?.querySelector('path')?.getAttribute('d')).toBe('M1 0v40');

    view.rerender(planner(new Set([null, 'Mini', 'Studio'])));
    view.rerender(planner(new Set(['Studio'])));
    expect(canvas.querySelector('.worker-team-lead-line')).toBe(line);
    expect(line?.getAttribute('data-team-creating')).toBe('true');

    view.rerender(planner(new Set()));
    expect(line?.hasAttribute('data-team-creating')).toBe(false);
  });

  it.each(['system', 'Cindy'])('keeps the creation connector visible with %s reduced motion', setting => {
    if (setting === 'system') {
      vi.stubGlobal('matchMedia', vi.fn(() => ({
        matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })));
    }
    render(
      <AppearanceMotionContext.Provider value={setting === 'Cindy'}>
        <Planner onSubmit={vi.fn()} limits={limitsWithRoom} activeCreationDeviceIds={new Set([null])} />
      </AppearanceMotionContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    expect(canvas.getByTestId('worker-team-local-device')).toBeTruthy();
    expect(within(canvas.getByTestId('worker-team-local-device')).getByText('orca.teamProgress.status.creating')).toBeTruthy();
    expect(screen.getByTestId('worker-team-canvas').querySelector('.worker-team-lead-line')?.getAttribute('data-team-creating')).toBe('true');
  });
});


function statPathOnly(statPath: ReturnType<typeof vi.fn>) {
  return (deviceId: string, channel: string, args: unknown[]) => channel === 'fs:stat-path'
    ? statPath(deviceId, channel, args) : Promise.resolve({ providers: [] });
}

function setUpFavoriteStorage() {
  setDataOwnerGeneration(ownerId);
  const projectContext = vi.fn(async (_leadId: string, directory?: string) => {
    const selected = {
      directory: directory ?? '/lead',
      baseRepo: directory?.startsWith('/repo') ? '/repo' : null,
      branch: directory === '/repo' ? 'main' : null,
      exists: directory !== '/deleted',
    };
    return directory === undefined ? { selected, inherited: selected, dialogue: false } : selected;
  });
  const locks = { request: async <T,>(_key: string, callback: () => T) => callback() };
  vi.stubGlobal('navigator', { locks });
  vi.stubGlobal('electronAPI', {
    workerPrefsOwnerScopeKey: dataOwnerStorageKey,
    orcaSavedTeams: createMemoryOrcaSavedTeamsIpc(),
    localDb: { orcaWorkflows: { projectContext } },
    worktreeListBranches: vi.fn(async () => ({ branches: ['main', 'release'] })),
    getNewMakerWorktreeBranchPreference: vi.fn(async () => null),
  });
  return projectContext;
}

function openFavorites(
  context: WorkerTeamFavoritesContext = localFavoriteContext,
  options: { devices?: readonly WorkerTeamDevice[]; directory?: string; directoryDeviceId?: string; worktreeChecked?: boolean } = {},
) {
  const submit = vi.fn<(members: readonly WorkerMemberDraft[]) => void>();
  const result = render(<Planner onSubmit={submit} limits={limitsWithRoom} favoritesContext={context} {...options} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  return { result, submit };
}

function removeDeveloper() {
  const canvas = within(screen.getByTestId('worker-team-canvas'));
  fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
  const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
  fireEvent.click(settings.getByRole('button', { name: 'orca.teamView.removeMember' }));
}

async function makeFavorite(name: string, workingDir?: string, settings?: Partial<OrcaTeamFavoriteMember>) {
  const result = await saveOrcaTeamFavorite(ownerId, {
    name,
    members: [{ role: 'reviewer', agent: 'codex', model: 'saved-model', providerId: 'saved-provider', workingDir, ...settings }],
  });
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

describe('team favorites', () => {
  beforeEach(() => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
  });

  it.each(['orca.workerProject.missingDirectory', 'orca.createWorker.savedModelUnavailable', undefined])(
    'preserves the validation reason %s in a changed team draft',
    (warning) => {
      setUpFavoriteStorage();
      render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} favoritesContext={localFavoriteContext}
        draftMemoryScope={workerTeamAppendDraftScope(getDataOwnerGeneration(), 'validation')}
        validateMember={(_, id) => id !== 'second'} memberWarning={id => id === 'second' ? warning : undefined} />);
      fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
      const card = within(screen.getByTestId('worker-team-canvas')).getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
      fireEvent.click(card);
      const start = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start 2' });
      const reason = warning ?? 'orca.teamView.invalidMember';
      expect(start.disabled).toBe(true);
      expect(document.getElementById('second-error')?.textContent).toBe(reason);
      expect(start.closest('footer')?.textContent).toContain(reason);
      const settings = within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
      if (warning) expect(settings.getByText(warning)).toBeTruthy();
      expect(screen.queryByText('orca.teamView.favorites.fix.model')).toBeNull();
    },
  );

  it.each([
    { name: '  Release companion with a very long name  ', expected: 'Release companion with a very lo' },
    { name: '   ', expected: 'teammate' },
    { name: undefined, expected: 'teammate' },
  ])('snapshots a companion with a blank draft role and name $name', async ({ name, expected }) => {
    setUpFavoriteStorage();
    const values = { ...createWorkerDraft(false), selectedRole: null, customRole: '  ', selectedBotKey: 'local:release-bot' };
    const companion = name === undefined ? undefined : { name };
    const snapshot = snapshotWorkerTeamMember(values, companion);
    expect(snapshot.role).toBe(expected);
    expect(snapshotWorkerTeamMember(restoreWorkerTeamFavoriteMember(snapshot), companion)).toEqual(snapshot);
    const result = await saveOrcaTeamFavorite(ownerId, { name: 'Release', members: [snapshot] });
    expect(result.ok).toBe(true);
  });

  it('matches the saved companion role without masking changes to identity, settings or unsent tasks', () => {
    const values = { ...createWorkerDraft(false), selectedRole: null, selectedBotKey: 'local:release-bot' };
    const companion = { name: 'Release buddy' };
    const companionByKey = new Map([[values.selectedBotKey, companion], ['local:other', companion]]);
    const snapshot = snapshotWorkerTeamMember(values, companion);
    const restored = restoreWorkerTeamFavoriteMember(snapshot);
    const saved = workerTeamDraftSignature([{ id: 'saved', values: restored }]);
    const signature = (changes: Partial<WorkerDraftValues>) =>
      workerTeamDraftSignature([{ id: 'draft', values: { ...values, ...changes } }], { companionByKey });
    expect(signature({})).toBe(saved);
    expect(signature({ selectedRole: 'developer' })).not.toBe(saved);
    expect(signature({ selectedBotKey: 'local:other' })).not.toBe(saved);
    expect(signature({ modelSelectionChosen: true, model: 'another-model' })).not.toBe(saved);
    expect(signature({ permissionChosen: true })).not.toBe(saved);
    expect(signature({ project: { ...values.project, target: { dialogue: true } } })).not.toBe(saved);
    expect(signature({ initialTask: 'Keep this task' })).not.toBe(saved);
    companionByKey.delete(values.selectedBotKey);
    expect(signature({})).not.toBe(saved);
    companionByKey.set(values.selectedBotKey, { name: 'Renamed' });
    expect(signature({})).not.toBe(saved);
    expect(signature({ selectedRole: companion.name })).toBe(saved);
  });

  it.each(['src:luna', 'team-route'])('keeps a companion on the current default effort of %s', (modelGroup) => {
    for (const harness of ['codex', 'acp'] as const) {
      const companion: SelectableCompanion = {
        key: 'local:routed-bot', id: 'routed-bot', kind: 'local', name: 'Routed buddy',
        description: '', deviceId: null, deviceName: null, supported: true,
        bot: {
          id: 'routed-bot', name: 'Routed buddy', description: '', avatar: '', avatarColor: '',
          enabled: true, skills: [], createdAt: 1, sessions: [],
          capabilities: {
            harness, model: 'gpt-5.4', providerId: harness === 'acp' ? 'acp-plugin:demo:h' : 'openai',
            effort: 'high', fastMode: false,
            modelChain: [{
              harness, model: 'gpt-5.4', providerId: harness === 'acp' ? 'acp-plugin:demo:h' : 'openai',
              effort: 'high', fastMode: false, agentDeviceId: null, modelGroup,
            }],
            skillMode: 'inherit', skillsExcluded: [], toolsetMode: 'inherit', toolsets: [],
            mcpMode: 'inherit', mcpServers: [], memory: true, permissions: 'auto',
          },
        },
      };
      const values = workerTeamMemberDraft({ kind: 'companion', companion }, () => ({ ...createWorkerDraft(false), selectedRole: null }));
      expect(values).toMatchObject({ modelGroup, routeTaskEffort: null });
      const request = buildWorkerRequest(values, {
        role: companion.name,
        botId: companion.id,
        submittedTask: '',
        followingPermission: true,
        executionDevice: null,
        remoteDirMode: 'dialogue',
        agentLocationSelectable: true,
        activePluginEngine: harness === 'acp' && values.pluginEngine
          ? {
              engine: { providerId: values.pluginEngine.providerId, name: 'Demo', models: [] } as never,
              modelId: values.pluginEngine.modelId,
              permissionMode: 'auto',
              effort: values.pluginEngine.effort ?? null,
              fastMode: values.pluginEngine.fastMode ?? false,
            }
          : null,
        modelGroupsAllowed: true,
        usingCompanionDefaults: false,
        submitProviderId: values.providerSource,
        submitEffort: values.effort,
        currentModelSupportsFast: false,
      });
      expect(request).toMatchObject({ modelGroup, routeTaskEffort: null });
      if (harness === 'acp' && modelGroup === 'team-route') {
        expect(request).toMatchObject({ agent: 'acp', providerId: 'acp-plugin:demo:h', model: 'gpt-5.4' });
        expect(values.pluginEngine).toMatchObject({ providerId: 'acp-plugin:demo:h', modelId: 'gpt-5.4' });
        expect(request).not.toHaveProperty('effort');
      }
      const snapshot = snapshotWorkerTeamMember(values, companion);
      expect(snapshot).toMatchObject({ modelGroup });
      expect(snapshot).not.toHaveProperty('effort');
      expect(restoreWorkerTeamFavoriteMember(snapshot).routeTaskEffort).toBeNull();
    }
  });

  it('saves a companion model route with an empty provider and optional location fields', async () => {
    setUpFavoriteStorage();
    const companion: SelectableCompanion = {
      key: 'local:release-bot', id: 'release-bot', kind: 'local', name: 'Release buddy',
      description: '', deviceId: null, deviceName: null, supported: true,
      bot: {
        id: 'release-bot', name: 'Release buddy', description: '', avatar: '', avatarColor: '',
        enabled: true, skills: [], createdAt: 1, sessions: [],
        capabilities: {
          harness: 'codex', model: 'companion-model', effort: '', fastMode: false,
          modelChain: [{ harness: 'codex', model: 'companion-model', providerId: '', effort: '', fastMode: false, agentDeviceId: '', modelGroup: '' }],
          skillMode: 'inherit', skillsExcluded: [], toolsetMode: 'inherit', toolsets: [],
          mcpMode: 'inherit', mcpServers: [], memory: true, permissions: 'auto',
        },
      },
    };
    const values = workerTeamMemberDraft({ kind: 'companion', companion }, () => ({ ...createWorkerDraft(false), selectedRole: null }));
    expect(values.providerSource).toBe('');
    const snapshot = snapshotWorkerTeamMember(values, companion);
    expect(snapshot).toMatchObject({ role: companion.name, providerId: null, model: 'companion-model' });
    expect(snapshot).not.toHaveProperty('agentDeviceId');
    expect(snapshot).not.toHaveProperty('modelGroup');
    const result = await saveOrcaTeamFavorite(ownerId, { name: 'Release', members: [snapshot] });
    expect(result.ok).toBe(true);
  });

  it('saves a directly added remote companion and retains its role when reapplied', async () => {
    setUpFavoriteStorage();
    const device = { deviceId: 'remote', name: 'Mini', platform: null, supported: true, online: true, supportsCompanionWorker: true };
    const bot = {
      deviceId: device.deviceId, deviceName: device.name, id: 'reviewer', name: 'Tutor', online: true,
      avatar: '', avatarColor: '', description: '', preview: '', activityAt: 1, sessionId: null,
    };
    const companion = { ...bot, bot, key: 'remote:reviewer', kind: 'remote' as const, supported: true };
    const planner = (ready: boolean) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom} initiallyEmpty
      favoritesContext={localFavoriteContext} devicesReady={ready} devices={ready ? [device] : []} companions={ready ? [companion] : []}
      restoreMember={() => ({ ...createWorkerDraft(false), selectedRole: null })} />;
    const user = userEvent.setup();
    const view = render(planner(true));
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    await user.click(screen.getByRole('button', { name: 'Mini orca.createWorker.deviceOnline' }));
    const picker = within(screen.getByRole('dialog', { name: 'orca.teamView.addToComputer' }));
    await user.click(picker.getByRole('radio', { name: 'Tutor· Mini' }));
    await user.click(picker.getByRole('button', { name: 'orca.teamView.addMember' }));
    const nav = within(screen.getByRole('navigation'));
    await user.click(nav.getByRole('button', { name: 'orca.teamView.favorites.saveNew' }));
    expect(listOrcaTeamFavorites(ownerId)[0]?.members).toMatchObject([{ botId: bot.id, executionDeviceId: device.deviceId, role: bot.name }]);
    const favorite = nav.getByRole('button', { name: bot.name });
    expect(within(favorite).queryByText('orca.teamView.favorites.modified')).toBeNull();
    view.rerender(planner(false));
    expect(within(favorite).queryByText('orca.teamView.favorites.modified')).toBeNull();
    view.rerender(planner(true));
    const [saved] = listOrcaTeamFavorites(ownerId);
    const stamp = { scope: dataOwnerStorageKey(ownerId), generation: getDataOwnerGeneration().generation };
    await act(async () => {
      expect(await window.electronAPI.orcaSavedTeams.apply(stamp, {
        kind: 'rename', id: saved.id, expectedRevision: saved.revision, name: 'Renamed',
      })).toMatchObject({ ok: true });
    });
    expect(nav.getByRole('button', { name: 'Renamed' })).toBeTruthy();
    expect(screen.getByText('orca.teamView.favorites.saved')).toBeTruthy();
    await user.click(nav.getByRole('button', { name: 'orca.teamView.favorites.blank' }));
    await user.click(favorite);
    expect(within(favorite).queryByText('orca.teamView.favorites.modified')).toBeNull();
    expect(screen.getByText('orca.teamView.favorites.saved')).toBeTruthy();
  });

  it('flags a missing favorite computer only after the device list resolves', async () => {
    setUpFavoriteStorage();
    await makeFavorite('Remote setup', '/repo', { executionDeviceId: 'remote' });
    await makeFavorite('Local setup');
    const planner = (ready: boolean) => <Planner onSubmit={vi.fn()} limits={limitsWithRoom}
      favoritesContext={localFavoriteContext} devicesReady={ready} />;
    const view = render(planner(false));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    const favorite = await within(screen.getByRole('navigation')).findByRole('button', { name: 'Remote setup' });
    const warning = () => within(favorite).queryByRole('img', { name: 'orca.teamView.favorites.invalid' });
    expect(warning()).toBeNull();
    expect(favorite.hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Local setup' }).hasAttribute('disabled')).toBe(false);
    view.rerender(planner(true));
    expect(favorite.hasAttribute('disabled')).toBe(false);
    expect(warning()).toBeTruthy();
  });

  it('describes a changed favorite as a one-time adjustment when appending members', async () => {
    setUpFavoriteStorage();
    const favorite = await makeFavorite('Review team');
    const user = userEvent.setup();
    render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} initiallyEmpty
      existingMembers={[{ id: 'existing', name: 'Existing', executionDeviceId: null }]}
      favoritesContext={localFavoriteContext} />);
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    const saved = await screen.findByRole('button', { name: favorite.name });
    await user.click(saved);
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    await user.click(canvas.getByRole('button', { name: 'orca.teamView.addMember' }));
    await user.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    expect(within(saved).getByText('orca.teamView.favorites.adjustedForThisRun')).toBeTruthy();
    expect(within(saved).queryByText('orca.teamView.favorites.modified')).toBeNull();
    expect(screen.queryByRole('button', { name: 'orca.teamView.favorites.saveNew' })).toBeNull();
    expect(listOrcaTeamFavorites(ownerId)).toEqual([favorite]);
  });

  it('explains the append hard limit while allowing templates above the soft limit', async () => {
    setUpFavoriteStorage();
    await makeFavorite('One reviewer');
    const favorite = await saveOrcaTeamFavorite(ownerId, {
      name: 'Review team',
      members: ['developer', 'reviewer'].map(role => ({ role, agent: 'codex' as const, model: 'saved-model', providerId: 'saved-provider' })),
    });
    expect(favorite.ok).toBe(true);
    const user = userEvent.setup();
    const existingMembers = Array.from({ length: 7 }, (_, index) => ({
      id: String(index), name: `Existing ${index}`, executionDeviceId: null,
    }));
    const planner = (limits: WorkerTeamLimits) => <Planner onSubmit={vi.fn()} limits={limits}
      initiallyEmpty existingMembers={existingMembers} favoritesContext={localFavoriteContext} />;
    const view = render(planner({ activeCount: 7, softLimit: 5, hardLimit: 8 }));
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    const template = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.developmentReview' });
    const saved = await screen.findByRole<HTMLButtonElement>('button', { name: 'Review team' });
    for (const item of [template, saved]) {
      expect(item.disabled).toBe(true);
      await user.hover(item.parentElement!);
      const hint = await screen.findByRole('tooltip');
      expect(hint.textContent).toBe('orca.teamView.applyHardLimit 8');
      fireEvent.pointerLeave(item.parentElement!);
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    }
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'One reviewer' }).disabled).toBe(false);
    const canvas = within(screen.getByRole('region', { name: 'orca.teamView.members' }));
    expect(canvas.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.addMember' }).disabled).toBe(false);
    view.rerender(planner({ activeCount: 7, softLimit: 5, hardLimit: 10 }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.developmentReview' }).disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review team' }).disabled).toBe(false);
    await user.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    expect(screen.getByText('orca.rolePill.softLimitHint 5')).toBeTruthy();
  });

  it('restores a manually edited Device Link append plan after applying a template', async () => {
    setUpFavoriteStorage();
    const user = userEvent.setup();
    const scope = workerTeamAppendDraftScope(getDataOwnerGeneration(), 'remote-append-team')!;
    function RemoteAppend() {
      const [draft, setDraft] = useState<WorkerTeamDraft>({
        members: [{ id: 'manual', values: { ...createWorkerDraft(false), selectedRole: 'tester' } }],
        pinnedDevices: [], customRoles: [],
      });
      return <WorkerTeamView open onClose={vi.fn()} lead={{ name: 'Remote task' }}
        draft={draft} onDraftChange={setDraft} draftMemoryScope={scope}
        existingMembers={[{ id: 'existing', name: 'Existing worker', executionDeviceId: null }]}
        favoritesContext={{ leadSessionId: 'remote-lead', leadHostDeviceId: 'remote-pc', leadIsOnCurrentComputer: false, capabilities: null }}
        devices={[]} roles={['developer', 'reviewer', 'tester']} companions={[]}
        limits={{ ...limitsWithRoom, activeCount: 1 }} Editor={Editor}
        restoreMember={() => createWorkerDraft(false)} changeRole={(values) => values}
        validateMember={() => true} modelLabel={() => 'Model'} onSubmit={vi.fn()} />;
    }
    render(<Tooltip.Provider><RemoteAppend /></Tooltip.Provider>);
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const tester = () => canvas.getByRole('button', { name: 'orca.createWorker.templates.tester.name' });
    const task = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    await user.click(tester());
    await user.type(task(), 'Keep this remote instruction');
    await user.click(screen.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    expect(canvas.queryByRole('button', { name: 'orca.createWorker.templates.tester.name' })).toBeNull();
    expect(canvas.getByText('Existing worker')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 2' }).disabled).toBe(false);
    await user.click(screen.getByRole('button', { name: 'orca.teamView.existingEdit.clearPendingMembers' }));
    expect(screen.queryByRole('button', { name: 'orca.teamView.existingEdit.clearPendingMembers' })).toBeNull();
    expect(screen.queryByText('orca.teamView.appendCount 0')).toBeNull();
    expect(screen.queryByText('orca.teamView.leadAssignsWork')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamProgress.done' }).disabled).toBe(false);
    expect(canvas.queryByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeNull();
    expect(canvas.queryByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeNull();
    expect(canvas.getByText('Existing worker')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    await user.click(tester());
    expect(task().value).toBe('Keep this remote instruction');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.appendMembers 1' }).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'orca.teamView.existingEdit.clearPendingMembers', pressed: false })).toBeTruthy();
    expect(canvas.queryByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeNull();
    expect(canvas.getByText('Existing worker')).toBeTruthy();
  });

  it('restores the pending members cleared from an append plan', async () => {
    setUpFavoriteStorage();
    const user = userEvent.setup();
    const scope = workerTeamAppendDraftScope(getDataOwnerGeneration(), 'cleared-append-team')!;
    render(<Planner onSubmit={vi.fn()} limits={{ ...limitsWithRoom, activeCount: 1 }} initiallyEmpty
      draftMemoryScope={scope} favoritesContext={localFavoriteContext}
      existingMembers={[{ id: 'existing', name: 'Existing worker', executionDeviceId: null }]} />);
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    const device = within(screen.getByTestId('worker-team-local-device'));
    await user.click(device.getByRole('button', { name: 'orca.teamView.addMember' }));
    const picker = within(await screen.findByRole('dialog', { name: 'orca.teamView.addMember' }));
    await user.click(picker.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeTruthy();
    expect(screen.getByText(/orca\.teamView\.appendCount 1/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'orca.teamView.existingEdit.clearPendingMembers' }));
    expect(canvas.queryByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'orca.teamView.existingEdit.clearPendingMembers' })).toBeNull();
    expect(canvas.getByText('Existing worker')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeTruthy();
    expect(screen.getByText(/orca\.teamView\.appendCount 1/)).toBeTruthy();
    expect(canvas.getByText('Existing worker')).toBeTruthy();
  });

  it('hides favorites in a production build with team mode disabled even when the host supports them', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '0');
    setUpFavoriteStorage();
    await makeFavorite('Existing favorite');
    openFavorites();

    expect(screen.queryByText('Existing favorite')).toBeNull();
    expect(screen.queryByText('orca.teamView.favorites.title')).toBeNull();
    expect(screen.queryByText('orca.teamView.favorites.unavailable')).toBeNull();
    expect(screen.queryByRole('button', { name: 'orca.teamView.favorites.save' })).toBeNull();
    expect(screen.getByRole('button', { name: 'orca.teamView.start 2' })).toBeTruthy();
  });

  it.each([[undefined], ['low']] as const)('keeps ACP effort %s independent of the previous built-in effort', (effort) => {
    const saved = snapshotWorkerTeamMember({
      ...createWorkerDraft(false),
      effort: 'high',
      pluginEngine: { providerId: 'fixture-acp', modelId: 'fixture-model', effort },
    });

    expect(saved.agent).toBe('acp');
    expect(saved.effort).toBe(effort);
    expect(restoreWorkerTeamFavoriteMember(saved).pluginEngine?.effort).toBe(effort);
  });

  it.each([
    { ...localFavoriteContext, leadIsOnCurrentComputer: false },
    { ...localFavoriteContext, capabilities: { supportsOrcaWorkerProject: false, supportsOrcaWorkerDialogue: true } },
  ])('keeps stored favorites inaccessible when the Lead cannot use local Worker projects', async (context) => {
    const projectContext = setUpFavoriteStorage();
    await makeFavorite('Existing favorite');
    openFavorites(context);
    expect(screen.getAllByText('orca.teamView.favorites.unavailable').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Existing favorite' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'orca.teamView.favorites.save' })).toBeNull();
    expect(projectContext).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'orca.teamView.start 2' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('saves the current configuration without task text and can reapply a named favorite', async () => {
    setUpFavoriteStorage();
    const { submit } = openFavorites();
    const nav = screen.getByRole('navigation');
    removeDeveloper();
    expect(screen.queryByText('orca.teamView.modifiedTemplate')).toBeNull();
    expect(within(nav).queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
    await act(async () => fireEvent.click(within(nav).getByRole('button', { name: 'orca.teamView.favorites.saveNew' })));
    const [favorite] = listOrcaTeamFavorites(ownerId);
    expect(favorite.members).toMatchObject([{ role: 'reviewer' }]);
    expect(favorite.members[0]).not.toHaveProperty('initialTask');
    expect(screen.getByText('orca.teamView.favorites.saved')).not.toBeNull();

    fireEvent.click(within(nav).getByRole('button', { name: 'orca.teamView.favorites.renameNamed' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'orca.teamView.favorites.name' }), { target: { value: 'Release review' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.rename' })));
    const renamed = within(nav).getByRole('button', { name: 'Release review' });
    fireEvent.click(within(nav).getByRole('button', { name: 'orca.teamView.developmentTest' }));
    await act(async () => fireEvent.click(renamed));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(submit.mock.calls[0][0].map(({ values }) => [values.selectedRole, values.initialTask]))
      .toEqual([['reviewer', 'Check the patch.']]);
  });

  it('keeps favorite rename and removal reachable with the keyboard', async () => {
    const user = userEvent.setup();
    setUpFavoriteStorage();
    await makeFavorite('Review');
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    nav.getByRole('button', { name: 'Review' }).focus();
    await user.tab();
    expect(document.activeElement).toBe(nav.getByRole('button', { name: 'orca.teamView.favorites.renameNamed' }));
    await user.keyboard('{Enter}');
    const name = await screen.findByRole('textbox', { name: 'orca.teamView.favorites.name' });
    await user.clear(name);
    await user.type(name, 'Release review{Enter}');

    const renamed = await nav.findByRole('button', { name: 'Release review' });
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'orca.teamView.favorites.name' })).toBeNull());
    renamed.focus();
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(nav.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' }));
    await user.keyboard('{Enter}');
    const confirmation = await screen.findByRole('alertdialog');
    expect(listOrcaTeamFavorites(ownerId)).toHaveLength(1);
    await user.tab();
    expect(document.activeElement).toBe(within(confirmation).getByRole('button', { name: 'orca.teamView.favorites.removeConfirm' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(listOrcaTeamFavorites(ownerId)).toHaveLength(0));
  });

  it('marks a missing project on the restored member and keeps it from being submitted', async () => {
    const projectContext = setUpFavoriteStorage();
    await makeFavorite('Removed project', '/deleted');
    const { submit } = openFavorites();
    const nav = screen.getByRole('navigation');
    await act(async () => fireEvent.click(within(nav).getByRole('button', { name: 'Removed project' })));
    expect(projectContext).toHaveBeenCalledWith('lead', '/deleted');
    const card = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    expect(document.getElementById(card.getAttribute('aria-describedby')!)?.textContent)
      .toBe('orca.teamView.favorites.fix.project');
    expect((screen.getByRole('button', { name: 'orca.teamView.start 1' }) as HTMLButtonElement).disabled).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });

  it('applies saved SSH templates as draft-only with specific incompatibility issues and no local project reads', async () => {
    const projectContext = setUpFavoriteStorage();
    const worktreeListBranches = vi.mocked(window.electronAPI.worktreeListBranches);
    const sshContext = {
      leadSessionId: 'lead', leadIsOnCurrentComputer: true, sshRemote: true, capabilities: null,
    } satisfies WorkerTeamFavoritesContext;
    const member = { agent: 'codex' as const, model: 'saved-model', providerId: 'saved-provider' };
    const members: OrcaTeamFavoriteMember[] = [
      { ...member, role: 'reviewer' },
      { ...member, role: 'developer', workingDir: '/repo' },
      { ...member, role: 'tester', worktree: { sourceBranch: 'release' } },
      { ...member, role: 'cloud', workerDialogue: true },
      { ...member, role: 'buddy', botId: 'bot-1' },
      { ...member, role: 'driver', executionDeviceId: 'other-pc' },
    ];
    expect((await saveOrcaTeamFavorite(ownerId, { name: 'SSH mix', members })).ok).toBe(true);
    const { submit } = openFavorites(sshContext);
    const favorite = within(screen.getByRole('navigation')).getByRole<HTMLButtonElement>('button', { name: 'SSH mix' });
    await waitFor(() => expect(favorite.disabled).toBe(false));
    await act(async () => fireEvent.click(favorite));
    await waitFor(() => expect(favorite.getAttribute('aria-pressed')).toBe('true'));
    expect(projectContext).not.toHaveBeenCalled();
    expect(worktreeListBranches).not.toHaveBeenCalled();
    const issue = (name: string) => {
      const card = screen.getByRole('button', { name });
      return document.getElementById(card.getAttribute('aria-describedby')!)?.textContent;
    };
    expect(issue('orca.createWorker.templates.reviewer.name')).toBeUndefined();
    expect(issue('orca.createWorker.templates.developer.name')).toBe('orca.teamView.favorites.fix.project');
    expect(issue('orca.createWorker.templates.tester.name')).toBe('orca.teamView.favorites.fix.worktree');
    expect(issue('cloud')).toBe('orca.teamView.favorites.fix.project');
    expect(issue('orca.teamView.companionUnavailable')).toBe('orca.teamView.favorites.fix.companion');
    expect(issue('driver')).toBe('orca.teamView.favorites.fix.executionDevice');
    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start 6' });
    expect(start.disabled).toBe(true);
    fireEvent.click(start);
    expect(submit).not.toHaveBeenCalled();
    expect(listOrcaTeamFavorites(ownerId)[0]?.members).toEqual(members);
  });

  it.each([
    { reset: 'capabilities', edited: false },
    { reset: 'closed panel', edited: false },
    { reset: 'capabilities', edited: true },
    { reset: 'closed panel', edited: true },
  ])('rechecks the unsaved team directory after resetting $reset with edited=$edited', async ({ reset, edited }) => {
    setUpFavoriteStorage();
    const invoke = vi.fn().mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce({ kind: 'dir' });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const device = { deviceId: 'remote', name: 'Remote', platform: null, supported: true, online: true };
    const directory = '/remote/project';
    const options = { devices: [device], directory, directoryDeviceId: device.deviceId };
    const { result, submit } = openFavorites(localFavoriteContext, options);
    if (edited) {
      const reviewer = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
      fireEvent.click(reviewer);
      fireEvent.click(within(reviewer.parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
    }
    const save = () => screen.getAllByRole('button', { name: 'orca.teamView.favorites.save' }).at(-1)! as HTMLButtonElement;
    const start = () => screen.getByRole('button', { name: `orca.teamView.start ${edited ? 1 : 2}` }) as HTMLButtonElement;

    await act(async () => fireEvent.click(save()));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(listOrcaTeamFavorites(ownerId)).toHaveLength(0);
    expect(start().disabled).toBe(true);

    if (reset === 'capabilities') {
      result.rerender(<Planner onSubmit={submit} limits={limitsWithRoom}
        favoritesContext={{ ...localFavoriteContext, capabilities: null }} {...options} />);
      expect(start().disabled).toBe(true);
      result.rerender(<Planner onSubmit={submit} limits={limitsWithRoom} favoritesContext={localFavoriteContext} {...options} />);
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    }
    expect(start().disabled).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);

    expect(save().disabled).toBe(false);
    await act(async () => fireEvent.click(save()));
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith(device.deviceId, 'fs:stat-path', [{ path: directory, canonicalDirectory: true }]);
    const [favorite] = listOrcaTeamFavorites(ownerId);
    expect(favorite.members[0]).toMatchObject({ executionDeviceId: device.deviceId, workingDir: directory });
    expect(start().disabled).toBe(false);
    fireEvent.click(start());
    expect(submit.mock.calls[0][0][0].values).toMatchObject({ executionDeviceId: device.deviceId, remoteDir: directory });
  });

  it.each(['dir', 'missing', 'both missing', 'file', 'EACCES', 'offline', 'timeout'])(
    'checks the remote favorite path before saving when the original reports %s', async (status) => {
      setUpFavoriteStorage();
      const device = { deviceId: 'remote', name: 'Remote', platform: 'darwin', supported: true, online: true };
      const directory = '/work/Interview ';
      const stat = vi.fn(async (_id, _channel, [{ path }]) => {
        if (status === 'both missing') return { kind: 'missing' };
        if (path === directory.trim()) return { kind: 'dir' };
        if (['dir', 'missing', 'file'].includes(status)) return { kind: status };
        throw new Error(status);
      });
      Object.assign(window.electronAPI, { deviceLink: { invoke: statPathOnly(stat) } });
      const { result } = openFavorites(localFavoriteContext, { devices: [device], directory, directoryDeviceId: device.deviceId });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.save' })));
      const favorites = listOrcaTeamFavorites(ownerId);
      const start = () => screen.getByRole('button', { name: 'orca.teamView.start 2' }) as HTMLButtonElement;
      if (status === 'dir' || status === 'missing') {
        const selected = status === 'dir' ? directory : directory.trim();
        expect(favorites[0]?.members[0].workingDir).toBe(selected);
        expect(start().disabled).toBe(false);
        result.unmount();
        const { submit } = openFavorites(localFavoriteContext, { devices: [device] });
        const nav = within(screen.getByRole('navigation'));
        await act(async () => fireEvent.click(nav.getByRole('button', { name: favorites[0].name })));
        fireEvent.click(start());
        expect(submit.mock.calls[0][0][0].values.remoteDir).toBe(selected);
      } else {
        expect(favorites).toHaveLength(0);
        expect(start().disabled).toBe(true);
        expect(stat).toHaveBeenCalledTimes(status === 'both missing' ? 2 : 1);
      }
    },
  );

  it.each(['/work/absent/../Interview ', '/work/absent/.. '])(
    'does not switch directories when saving a remote favorite path with a parent segment: %s', async (directory) => {
      setUpFavoriteStorage();
      const device = { deviceId: 'remote', name: 'Remote', platform: 'darwin', supported: true, online: true };
      const { posix } = await import('node:path');
      const stat = vi.fn(async (_id, _channel, [{ path }]) => ({
        kind: ['/work', '/work/Interview'].includes(posix.resolve(path)) ? 'dir' : 'missing',
      }));
      Object.assign(window.electronAPI, { deviceLink: { invoke: statPathOnly(stat) } });
      openFavorites(localFavoriteContext, { devices: [device], directory, directoryDeviceId: device.deviceId });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.save' })));
      expect(listOrcaTeamFavorites(ownerId)).toHaveLength(0);
      expect((screen.getByRole('button', { name: 'orca.teamView.start 2' }) as HTMLButtonElement).disabled).toBe(true);
      expect(stat).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a long saved remote directory and strips only its final ASCII spaces for fallback', async () => {
    setUpFavoriteStorage();
    const directory = '/work/' + ' '.repeat(100_000) + 'notes ';
    const fallback = directory.slice(0, -1);
    const stat = vi.fn(async (_id, _channel, [{ path }]) => ({ kind: path === fallback ? 'dir' : 'missing' }));
    Object.assign(window.electronAPI, { deviceLink: { invoke: statPathOnly(stat) } });
    const snapshot = { role: 'developer', agent: 'codex' as const, model: '', providerId: null, executionDeviceId: 'remote', workingDir: directory };
    const replace = RegExp.prototype[Symbol.replace];
    const scopedReplace = vi.spyOn(RegExp.prototype, Symbol.replace).mockImplementation(function (this: RegExp, value, replacement) {
      if (value === directory && this.source === ' +$') throw new Error('Unbounded trailing-space search');
      return replace.call(this, value, replacement);
    });
    try {
      await expect(createFavoriteProjectCheck(localFavoriteContext)(snapshot, true)).resolves.toEqual({
        snapshot: { ...snapshot, workingDir: fallback },
        fields: [],
      });
    } finally {
      scopedReplace.mockRestore();
    }
  });

  it('still falls back for a remote favorite path whose names only begin with dots', async () => {
    setUpFavoriteStorage();
    const device = { deviceId: 'remote', name: 'Remote', platform: 'darwin', supported: true, online: true };
    const stat = vi.fn(async (_id, _channel, [{ path }]) => ({ kind: path === '/work/..notes' ? 'dir' : 'missing' }));
    Object.assign(window.electronAPI, { deviceLink: { invoke: statPathOnly(stat) } });
    const { result } = openFavorites(localFavoriteContext, { devices: [device], directory: '/work/..notes ', directoryDeviceId: device.deviceId });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.save' })));
    const [saved] = listOrcaTeamFavorites(ownerId);
    expect(saved?.members[0].workingDir).toBe('/work/..notes');
    result.unmount();
    const { submit } = openFavorites(localFavoriteContext, { devices: [device] });
    const nav = within(screen.getByRole('navigation'));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: saved.name })));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(submit.mock.calls[0][0][0].values.remoteDir).toBe('/work/..notes');
  });

  it('updates a remote favorite path when only the trimmed directory remains', async () => {
    setUpFavoriteStorage();
    const device = { deviceId: 'remote', name: 'Remote', platform: 'darwin', supported: true, online: true };
    const saved = await makeFavorite('Remote review', '/work/Interview ', { executionDeviceId: device.deviceId });
    const stat = vi.fn(async (_id, _channel, [{ path }]) => ({ kind: path === '/work/Interview' ? 'dir' : 'missing' }));
    Object.assign(window.electronAPI, { deviceLink: { invoke: statPathOnly(stat) } });
    openFavorites(localFavoriteContext, { devices: [device] });
    const nav = within(screen.getByRole('navigation'));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: saved.name })));
    const canvas = within(screen.getByTestId('worker-team-local-device'));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.teamView.addMember' }));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.update' })));
    const [updated] = listOrcaTeamFavorites(ownerId);
    expect(updated.id).toBe(saved.id);
    expect(updated.members).toHaveLength(2);
    expect(updated.members[0].workingDir).toBe('/work/Interview');
  });

  it('applies a favorite that follows the new Lead while blocking pinned projects until a Lead exists', async () => {
    const projectContext = setUpFavoriteStorage();
    await makeFavorite('Follow the new task');
    await makeFavorite('Pinned project', '/repo');
    const { submit } = openFavorites({ ...localFavoriteContext, leadSessionId: undefined });
    const nav = screen.getByRole('navigation');
    await act(async () => fireEvent.click(within(nav).getByRole('button', { name: 'Pinned project' })));
    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start 1' });
    expect(start.disabled).toBe(true);
    await act(async () => fireEvent.click(within(nav).getByRole('button', { name: 'Follow the new task' })));
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(projectContext).not.toHaveBeenCalled();
  });

  it('saves the selected project root separately and rejects a directory that moved to another repository', async () => {
    const projectContext = setUpFavoriteStorage();
    const directory = '/repo/modules/service';
    const { submit } = openFavorites(localFavoriteContext, { directory });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.save' })));
    const [favorite] = listOrcaTeamFavorites(ownerId);
    expect(favorite.members[0]).toMatchObject({ projectPath: '/repo', workingDir: directory });
    expect(favorite.members[1]).not.toHaveProperty('projectPath');
    expect(favorite.members[1]).not.toHaveProperty('workingDir');

    projectContext.mockImplementation(async (_leadId, path) => {
      const selected = { directory: path ?? '/lead', baseRepo: path ? '/new-repo' : null, branch: null, exists: true };
      return path === undefined ? { selected, inherited: selected, dialogue: false } : selected;
    });
    const nav = within(screen.getByRole('navigation'));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: favorite.name })));
    expect(projectContext).not.toHaveBeenCalledWith('lead', '/repo');
    const card = screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
    expect(card.getAttribute('aria-describedby')?.split(' ').map(id => document.getElementById(id)?.textContent))
      .toContain('orca.teamView.favorites.fix.project');
    expect((screen.getByRole('button', { name: 'orca.teamView.start 2' }) as HTMLButtonElement).disabled).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(['same favorite', 'switch through a template'])(
    'keeps the remaining member bound to its saved project after removal and reapplying the %s', async (route) => {
      setUpFavoriteStorage();
      const model = { agent: 'codex', model: 'saved-model', providerId: 'saved-provider' } as const;
      expect((await saveOrcaTeamFavorite(ownerId, { name: 'Two projects', members: [
        { ...model, role: 'developer', workingDir: '/repo' },
        { ...model, role: 'reviewer', workingDir: '/repo/service', projectPath: '/expected-repo' },
      ] })).ok).toBe(true);
      const { submit } = openFavorites();
      const nav = within(screen.getByRole('navigation'));
      const favorite = nav.getByRole('button', { name: 'Two projects' });
      const reviewer = () => screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
      const expectProjectIssue = () => {
        expect(document.getElementById(reviewer().getAttribute('aria-describedby')!)?.textContent)
          .toBe('orca.teamView.favorites.fix.project');
      };
      await act(async () => fireEvent.click(favorite));
      expectProjectIssue();
      const developer = screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
      fireEvent.click(developer);
      fireEvent.click(within(developer.parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
      if (route === 'switch through a template') {
        fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentTest' }));
      }
      await act(async () => fireEvent.click(favorite));
      expectProjectIssue();
      const start = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start 1' });
      expect(start.disabled).toBe(true);
      fireEvent.click(start);
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it.each([
    { field: 'project', settings: { projectPath: '/expected-repo' } },
    { field: 'worktree', settings: { worktree: { sourceBranch: 'missing-branch' } } },
  ])('keeps an invalid local $field blocked through capability loss and reopening the same draft', async ({ field, settings }) => {
    const projectContext = setUpFavoriteStorage();
    await makeFavorite('Local setup', '/repo/service', settings);
    const { result, submit } = openFavorites();
    const start = () => screen.getByRole('button', { name: 'orca.teamView.start 1' }) as HTMLButtonElement;
    const updateContext = (favoritesContext: WorkerTeamFavoritesContext) => result.rerender(
      <Planner onSubmit={submit} limits={limitsWithRoom} favoritesContext={favoritesContext} />,
    );
    await act(async () => fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Local setup' })));
    expect(start().disabled).toBe(true);
    const checksAfterApply = projectContext.mock.calls.length;

    updateContext({ ...localFavoriteContext, capabilities: null });
    expect(start().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
    updateContext(localFavoriteContext);
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));

    const card = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    expect(document.getElementById(card.getAttribute('aria-describedby')!)?.textContent)
      .toBe('orca.teamView.favorites.fix.' + field);
    expect(start().disabled).toBe(true);
    fireEvent.click(start());
    expect(projectContext).toHaveBeenCalledTimes(checksAfterApply);
    expect(submit).not.toHaveBeenCalled();
  });

  it('distinguishes a missing companion during refresh from a confirmed mismatch or a replaced draft', () => {
    setUpFavoriteStorage();
    const device = { deviceId: 'remote', name: 'Mini', platform: null, supported: true, online: true, supportsCompanionWorker: true };
    const bot = {
      deviceId: device.deviceId, deviceName: device.name, id: 'reviewer', name: 'Tutor', online: true,
      avatar: '', avatarColor: '', description: '', preview: '', activityAt: 1, sessionId: null,
    };
    const companion = { ...bot, bot, key: 'remote:reviewer', kind: 'remote' as const, supported: true };
    const values = {
      ...createWorkerDraft(false), executionDeviceId: device.deviceId, selectedBotKey: companion.key,
      remoteDirMode: 'path' as const, remoteDir: '/repo',
    };
    const draft = (field: 'directoryUnchecked' | 'project'): WorkerMemberDraft => ({
      id: 'tutor', values, favoriteProjectIssues: [{ field, value: favoriteFieldValue(values, field) }],
    });
    const member = draft('directoryUnchecked');
    const submit = vi.fn();
    const planner = (ready: boolean, companions: (typeof companion)[], current = member, lead = 'Lead') => (
      <Tooltip.Provider>
        <WorkerTeamView open onClose={vi.fn()} lead={{ name: lead }} favoritesContext={localFavoriteContext}
          draft={{ members: [current], pinnedDevices: [], customRoles: [] }} onDraftChange={vi.fn()}
          devicesReady={ready} devices={ready ? [device] : []} roles={[]} companions={companions}
          limits={limitsWithRoom} Editor={Editor} restoreMember={() => createWorkerDraft(false)} changeRole={(v) => v}
          validateMember={() => true} modelLabel={() => 'Model'} onSubmit={submit} />
      </Tooltip.Provider>
    );
    const warning = () => document.getElementById('tutor-error')?.textContent;
    const directory = 'orca.teamView.favorites.fix.directoryUnchecked';
    const view = render(planner(false, []));
    expect(document.getElementById('tutor-error')).toBeNull();
    view.rerender(planner(true, [companion]));
    expect(warning()).toBe(directory);
    view.rerender(planner(false, []));
    expect(screen.getByRole('button', { name: 'Tutor' }).getAttribute('aria-describedby')).toBe('tutor-error');
    expect(warning()).toBe(directory);
    view.rerender(planner(false, [{ ...companion, supported: false }]));
    expect(warning()).toBe(`${directory} orca.teamView.favorites.fix.companion`);
    view.rerender(planner(false, [], draft('project')));
    expect(warning()).toBe('orca.teamView.favorites.fix.project orca.teamView.favorites.fix.executionDevice orca.teamView.favorites.fix.companion');
    view.rerender(planner(false, [], member, 'Other Lead'));
    expect(document.getElementById('tutor-error')).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps the restored remote directory blocked after reconnecting until it is checked successfully', async () => {
    setUpFavoriteStorage();
    const statPath = vi.fn().mockResolvedValueOnce({ kind: 'missing' }).mockResolvedValueOnce({ kind: 'dir' });
    Object.assign(window.electronAPI, { deviceLink: { invoke: statPathOnly(statPath) } });
    const directory = '/remote/project';
    const device = { deviceId: 'remote', name: 'Remote', platform: null, supported: true, online: false };
    await makeFavorite('Remote setup', directory, { executionDeviceId: device.deviceId });
    const { result, submit } = openFavorites(localFavoriteContext, { devices: [device] });
    const apply = () => fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Remote setup' }));
    const start = () => screen.getByRole('button', { name: 'orca.teamView.start 1' }) as HTMLButtonElement;
    const error = () => {
      const card = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
      return document.getElementById(card.getAttribute('aria-describedby')!)?.textContent;
    };
    await act(async () => apply());
    expect(error()).toContain('orca.teamView.favorites.fix.directoryUnchecked');
    expect(statPath).not.toHaveBeenCalled();

    const online = { ...device, online: true };
    const show = (current: WorkerTeamDevice | null, warning: string) => {
      result.rerender(<Planner onSubmit={submit} limits={limitsWithRoom} favoritesContext={localFavoriteContext}
        devicesReady={current !== null} devices={current ? [current] : []} />);
      expect(error()).toBe(warning);
      expect(start().disabled).toBe(true);
      fireEvent.click(start());
      expect(submit).not.toHaveBeenCalled();
    };
    const unchecked = 'orca.teamView.favorites.fix.directoryUnchecked';
    const unavailable = `${unchecked} orca.teamView.favorites.fix.executionDevice`;
    show(online, unchecked);
    show(null, unchecked);
    show(device, unavailable);
    show(null, unavailable);
    show({ ...online, supported: false }, unavailable);
    show(online, unchecked);
    expect(statPath).not.toHaveBeenCalled();

    await act(async () => apply());
    expect(start().disabled).toBe(true);
    expect(error()).toBe('orca.teamView.favorites.fix.project');
    await act(async () => apply());
    expect(statPath).toHaveBeenCalledTimes(2);
    expect(statPath).toHaveBeenLastCalledWith(device.deviceId, 'fs:stat-path', [{ path: directory, canonicalDirectory: true }]);
    expect(start().disabled).toBe(false);
    fireEvent.click(start());
    expect(submit.mock.calls[0][0][0].values).toMatchObject({ executionDeviceId: 'remote', remoteDir: directory });
  });

  it.each(['capabilities', 'closed panel'])('keeps an unchecked remote directory on the same draft after resetting %s', async (reset) => {
    setUpFavoriteStorage();
    const statPath = vi.fn().mockResolvedValue({ kind: 'missing' });
    Object.assign(window.electronAPI, { deviceLink: { invoke: statPathOnly(statPath) } });
    const device = { deviceId: 'remote', name: 'Remote', platform: null, supported: true, online: false };
    await makeFavorite('Remote setup', '/missing', { executionDeviceId: device.deviceId });
    const { result, submit } = openFavorites(localFavoriteContext, { devices: [device] });
    const start = () => screen.getByRole('button', { name: 'orca.teamView.start 1' }) as HTMLButtonElement;
    const showOnlineDevice = (favoritesContext: WorkerTeamFavoritesContext) => result.rerender(
      <Planner onSubmit={submit} limits={limitsWithRoom} favoritesContext={favoritesContext} devices={[{ ...device, online: true }]} />,
    );
    await act(async () => fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Remote setup' })));
    expect(start().disabled).toBe(true);

    if (reset === 'closed panel') {
      fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
      showOnlineDevice(localFavoriteContext);
      fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    } else {
      showOnlineDevice({ ...localFavoriteContext, capabilities: null });
      expect(start().disabled).toBe(true);
      showOnlineDevice(localFavoriteContext);
    }

    const card = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
    expect(document.getElementById(card.getAttribute('aria-describedby')!)?.textContent)
      .toBe('orca.teamView.favorites.fix.directoryUnchecked');
    expect(start().disabled).toBe(true);
    fireEvent.click(start());
    expect(statPath).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(['same panel', 'reopened panel', 'restored capabilities'])('restores the parked setup and its task text in the %s', async (resume) => {
    setUpFavoriteStorage();
    await makeFavorite('Release review');
    const { result, submit } = openFavorites();
    const nav = () => within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const changeContext = (favoritesContext: WorkerTeamFavoritesContext) => result.rerender(
      <Planner onSubmit={submit} limits={limitsWithRoom} favoritesContext={favoritesContext} />,
    );
    removeDeveloper();
    await act(async () => fireEvent.click(nav().getByRole('button', { name: 'Release review' })));
    expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }).title).toBe('');

    if (resume === 'reopened panel') {
      fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    } else if (resume === 'restored capabilities') {
      changeContext({ ...localFavoriteContext, capabilities: null });
      expect(nav().queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
      changeContext(localFavoriteContext);
    }

    fireEvent.click(nav().getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    expect(nav().queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(tasksSubmitted(submit)).toEqual([['second', 'Check the patch.']]);
  });

  it.each(['account', 'Lead'])('discards the parked setup when the %s changes', async (scope) => {
    setUpFavoriteStorage();
    await makeFavorite('Release review');
    const { result, submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const changeLead = (leadSessionId: string) => result.rerender(
      <Planner onSubmit={submit} limits={limitsWithRoom} favoritesContext={{ ...localFavoriteContext, leadSessionId }} />,
    );
    removeDeveloper();
    await act(async () => fireEvent.click(nav.getByRole('button', { name: 'Release review' })));
    expect(screen.queryByText('orca.teamView.modifiedTemplate')).toBeNull();

    if (scope === 'account') {
      await act(async () => setDataOwnerGeneration('other-owner'));
      expect(nav.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
      await act(async () => setDataOwnerGeneration(ownerId));
    } else {
      changeLead('other-lead');
      expect(nav.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
      changeLead(localFavoriteContext.leadSessionId);
    }

    expect(nav.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
  });

  it('keeps the final voice task in the unsaved setup when reopening the planner after switching to a template', async () => {
    setUpFavoriteStorage();
    const { submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    removeDeveloper();
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.click(screen.getByTestId('collab-task-voice'));
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    await act(async () => recognition.get('second')!.resolve('Check the patch and the release notes.'));

    expect(screen.getByRole('button', { name: 'orca.teamView.start 2' })).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(tasksSubmitted(submit)).toEqual([['second', 'Check the patch and the release notes.']]);
  });

  it('keeps the parked setup and its task when saving a different template from the footer', async () => {
    setUpFavoriteStorage();
    const { submit } = openFavorites();
    const dialog = screen.getByRole('dialog');
    const nav = within(screen.getByRole('navigation'));
    removeDeveloper();
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    await act(async () => fireEvent.click(within(dialog.querySelector('footer')!).getByRole('button', {
      name: 'orca.teamView.favorites.save',
    })));

    expect(listOrcaTeamFavorites(ownerId).map(({ members }) => members.map(({ role }) => role)))
      .toEqual([['developer', 'reviewer']]);
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(tasksSubmitted(submit)).toEqual([['second', 'Check the patch.']]);
  });

  it.each(['template', 'favorite'])('restores task-only changes to an unsaved template after choosing a %s', async (next) => {
    setUpFavoriteStorage();
    await makeFavorite('Release review', undefined, { role: 'tester' });
    const { submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));

    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    expect(nav.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), {
      target: { value: 'Review the third change, too.' },
    });
    await act(async () => fireEvent.click(nav.getByRole('button', {
      name: next === 'template' ? 'orca.teamView.developmentTest' : 'Release review',
    })));
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(submit.mock.calls[0][0].map(({ values }) => [values.selectedRole, values.initialTask]))
      .toEqual([['developer', ''], ['reviewer', 'Review the third change, too.']]);
  });

  it.each(['template', 'favorite', 'save then choose a template'])('restores an unsent task from a favorite after choosing %s', async (next) => {
    setUpFavoriteStorage();
    await makeFavorite('Release review');
    await makeFavorite('Test release', undefined, { role: 'tester' });
    const { submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));

    let sourceName = 'Release review';
    if (next === 'save then choose a template') {
      fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    } else {
      await act(async () => fireEvent.click(nav.getByRole('button', { name: 'Release review' })));
    }
    expect(nav.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), {
      target: { value: 'Review the release checklist.' },
    });
    if (next === 'save then choose a template') {
      const footer = within(screen.getByRole('dialog').querySelector('footer')!);
      await act(async () => fireEvent.click(footer.getByRole('button', { name: 'orca.teamView.favorites.save' })));
      expect(footer.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' })).toBeTruthy();
      sourceName = listOrcaTeamFavorites(ownerId)[0].name;
    }
    await act(async () => fireEvent.click(nav.getByRole('button', {
      name: next === 'favorite' ? 'Test release' : 'orca.teamView.developmentTest',
    })));
    const source = nav.getByRole('button', { name: sourceName });
    expect(within(source).getByText('orca.teamView.favorites.modified')).toBeTruthy();
    await act(async () => fireEvent.click(source));

    const memberCount = next === 'save then choose a template' ? 2 : 1;
    fireEvent.click(screen.getByRole('button', { name: `orca.teamView.start ${memberCount}` }));
    expect(submit.mock.calls[0][0].find(({ values }) => values.selectedRole === 'reviewer')?.values.initialTask)
      .toBe('Review the release checklist.');
  });

  it('restores the parked setup and its task after editing the applied favorite', async () => {
    setUpFavoriteStorage();
    await makeFavorite('Release review');
    const { submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.click(within(canvas.getByRole('button', { pressed: true }).parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: 'Release review' })));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.teamView.addMember' }));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    expect(screen.getByRole('button', { name: 'orca.teamView.start 2' })).toBeTruthy();

    const parked = nav.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' });
    expect(screen.queryByText('orca.teamView.modifiedTemplate')).toBeNull();
    fireEvent.click(parked);
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(tasksSubmitted(submit)).toEqual([['second', 'Check the patch.']]);
  });

  it('keeps two modified favorites and the unsaved setup separate while switching between them', async () => {
    setUpFavoriteStorage();
    await makeFavorite('Release review');
    await makeFavorite('Test release', undefined, { role: 'tester' });
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const choose = async (name: string) => {
      await act(async () => fireEvent.click(nav.getByRole('button', { name })));
    };
    const task = (role: string) => {
      fireEvent.click(canvas.getByRole('button', { name: `orca.createWorker.templates.${role}.name` }));
      return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'orca.createWorker.initialTaskLabel' });
    };
    fireEvent.change(task('developer'), { target: { value: 'Continue the unfiled work.' } });

    await choose('Release review');
    fireEvent.change(task('reviewer'), { target: { value: 'Review the release checklist.' } });
    await choose('Test release');
    fireEvent.change(task('tester'), { target: { value: 'Run the Windows smoke test.' } });
    for (const name of ['Release review', 'Test release']) {
      expect(within(nav.getByRole('button', { name })).getByText('orca.teamView.favorites.modified')).toBeTruthy();
    }

    await choose('orca.teamView.favorites.restoreDraft');
    expect(task('developer').value).toBe('Continue the unfiled work.');
    expect(screen.queryByText('orca.teamView.modifiedTemplate')).toBeNull();
    expect(nav.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
    await choose('Release review');
    expect(task('reviewer').value).toBe('Review the release checklist.');
    await choose('Test release');
    expect(task('tester').value).toBe('Run the Windows smoke test.');
    await choose('orca.teamView.favorites.restoreDraft');
    expect(task('developer').value).toBe('Continue the unfiled work.');
  });

  it.each(['selected', 'parked'])('restores a modified %s favorite using its row menu', async (state) => {
    setUpFavoriteStorage();
    await makeFavorite('Release review');
    await makeFavorite('Test release', undefined, { role: 'tester' });
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const favorite = nav.getByRole('button', { name: 'Release review' });
    await act(async () => fireEvent.click(favorite));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Discard this task.' } });
    if (state === 'parked') {
      await act(async () => fireEvent.click(nav.getByRole('button', { name: 'Test release' })));
    }

    const row = within(favorite.parentElement!);
    expect(row.getByText('orca.teamView.favorites.modified')).toBeTruthy();
    fireEvent.click(row.getByRole('button', { name: 'orca.teamView.favorites.renameNamed' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.restore' })));
    expect(row.queryByText('orca.teamView.favorites.modified')).toBeNull();
    if (state === 'parked') {
      expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.tester.name' })).toBeTruthy();
      await act(async () => fireEvent.click(favorite));
    }
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
  });

  it.each(['main button', 'save menu'])('updates the saved favorite from the %s and clears its modified badge', async (entry) => {
    const user = userEvent.setup();
    setUpFavoriteStorage();
    const saved = await makeFavorite('Release review');
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const favorite = nav.getByRole('button', { name: 'Release review' });
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    await act(async () => fireEvent.click(favorite));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.teamView.addMember' }));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    expect(within(favorite).getByText('orca.teamView.favorites.modified')).toBeTruthy();
    if (entry === 'save menu') {
      await user.click(screen.getByRole('button', { name: 'orca.teamView.favorites.saveOptions' }));
      const item = screen.getByRole('menuitem', { name: 'orca.teamView.favorites.updateMenu' });
      expect(item.getAttribute('title')).toBe(saved.name);
      await user.click(item);
    } else {
      await user.click(screen.getByRole('button', { name: 'orca.teamView.favorites.update' }));
    }
    expect(within(favorite).queryByText('orca.teamView.favorites.modified')).toBeNull();
    expect(listOrcaTeamFavorites(ownerId)).toEqual([expect.objectContaining({
      id: saved.id, name: saved.name, members: [expect.objectContaining({ role: 'reviewer' }), expect.objectContaining({ role: 'developer' })],
    })]);
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.blank' }));
    expect(within(favorite).queryByText('orca.teamView.favorites.modified')).toBeNull();
    await act(async () => fireEvent.click(favorite));
    expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeTruthy();
  });

  it('keeps both save actions for an edited favorite that matches another favorite', async () => {
    const user = userEvent.setup();
    setUpFavoriteStorage();
    const other = await makeFavorite('Review only');
    const reviewer = other.members[0];
    const original = await saveOrcaTeamFavorite(ownerId, {
      name: 'Development and review',
      members: [{ ...reviewer, role: 'developer' }, reviewer],
    });
    if (!original.ok) throw new Error(original.reason);
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const footer = within(screen.getByRole('dialog').querySelector('footer')!);
    await user.click(nav.getByRole('button', { name: original.value.name }));
    removeDeveloper();

    expect(footer.getByRole('button', { name: 'orca.teamView.favorites.update' })).toBeTruthy();
    await user.click(footer.getByRole('button', { name: 'orca.teamView.favorites.saveOptions' }));
    const menu = within(screen.getByRole('menu'));
    expect(menu.getByRole('menuitem', { name: 'orca.teamView.favorites.saveAsNew' })).toBeTruthy();
    const update = menu.getByRole('menuitem', { name: 'orca.teamView.favorites.updateMenu' });
    expect(update.getAttribute('title')).toBe(original.value.name);
    await user.click(update);

    const favorites = listOrcaTeamFavorites(ownerId);
    expect(favorites).toHaveLength(2);
    const updated = favorites.find(({ id }) => id === original.value.id);
    expect(updated).toMatchObject({ name: original.value.name, revision: original.value.revision + 1 });
    expect(updated?.members).toEqual([{
      role: 'reviewer', agent: 'codex', model: 'saved-model', providerId: 'saved-provider', followsWorkerPermissionDefault: true,
    }]);
    expect(favorites.find(({ id }) => id === other.id)).toEqual(other);
  });

  it('offers to save a modified favorite as a new team without overwriting the original', async () => {
    const user = userEvent.setup();
    setUpFavoriteStorage();
    const original = await makeFavorite('Release review');
    openFavorites();
    const footer = within(screen.getByRole('dialog').querySelector('footer')!);
    expect(footer.getByRole('button', { name: 'orca.teamView.favorites.save' })).toBeTruthy();
    await user.click(within(screen.getByRole('navigation')).getByRole('button', { name: original.name }));
    expect(footer.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' }).textContent)
      .toBe('orca.teamView.favorites.saved');
    await user.click(within(screen.getByTestId('worker-team-canvas')).getByRole('button', { name: 'orca.teamView.addMember' }));
    await user.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    expect(footer.getByRole('button', { name: 'orca.teamView.favorites.update' }).getAttribute('title'))
      .toBe('orca.teamView.favorites.updateNamed');
    const options = footer.getByRole('button', { name: 'orca.teamView.favorites.saveOptions' });
    await user.click(options);
    const menu = within(screen.getByRole('menu'));
    expect(menu.getByRole('menuitem', { name: 'orca.teamView.favorites.updateMenu' }).getAttribute('title')).toBe(original.name);
    await user.click(menu.getByRole('menuitem', { name: 'orca.teamView.favorites.saveAsNew' }));

    const saved = listOrcaTeamFavorites(ownerId);
    expect(saved).toHaveLength(2);
    expect(saved.find(({ id }) => id === original.id)).toEqual(original);
    expect(saved.find(({ id }) => id !== original.id)?.members.map(({ role }) => role)).toEqual(['reviewer', 'developer']);
    expect(footer.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' }).textContent)
      .toBe('orca.teamView.favorites.saved');
  });

  it.each(['overwrite', 'rename'] as const)('checks the displayed setup after another window performs a %s', async (kind) => {
    setUpFavoriteStorage();
    const favorite = await makeFavorite('Release review');
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: favorite.name })));
    const footer = within(screen.getByRole('dialog').querySelector('footer')!);
    expect(footer.getByText('orca.teamView.favorites.saved')).toBeTruthy();

    const stamp = { scope: dataOwnerStorageKey(ownerId), generation: getDataOwnerGeneration().generation };
    const target = { id: favorite.id, expectedRevision: favorite.revision };
    await act(async () => {
      expect(await window.electronAPI.orcaSavedTeams.apply(stamp, kind === 'rename'
        ? { ...target, kind, name: 'Renamed' }
        : { ...target, kind, members: [{ ...favorite.members[0], role: 'tester' }] })).toMatchObject({ ok: true });
    });
    if (kind === 'rename') {
      expect(nav.getByRole('button', { name: 'Renamed' })).toBeTruthy();
      expect(footer.getByText('orca.teamView.favorites.saved')).toBeTruthy();
      return;
    }
    expect(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeTruthy();
    expect(footer.queryByText('orca.teamView.favorites.saved')).toBeNull();
    await act(async () => fireEvent.click(footer.getByRole('button', { name: 'orca.teamView.favorites.save' })));
    expect(listOrcaTeamFavorites(ownerId).map(team => team.members[0].role)).toEqual(['reviewer', 'tester']);
  });

  it.each(['active', 'parked'])('rejects a save based on a stale %s draft after the notification refresh', async (state) => {
    setUpFavoriteStorage();
    const original = await saveOrcaTeamFavorite(ownerId, {
      name: 'Release review', members: [
        { role: 'reviewer', agent: 'codex', model: 'original-model', providerId: 'saved-provider' },
        { role: 'tester', agent: 'codex', model: 'test-model', providerId: 'saved-provider' },
      ],
    });
    if (!original.ok) throw new Error(original.reason);
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const row = () => nav.getByRole('button', { name: original.value.name });
    await act(async () => fireEvent.click(row()));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    fireEvent.click(within(canvas.getByRole('button', { pressed: true }).parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
    expect(screen.getByRole('button', { name: 'orca.teamView.start 1' })).toBeTruthy();
    if (state === 'parked') fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    const ipc = window.electronAPI.orcaSavedTeams;
    const apply = vi.spyOn(ipc, 'apply');
    const stamp = { scope: dataOwnerStorageKey(ownerId), generation: getDataOwnerGeneration().generation };
    const updatedMembers = original.value.members.map((member, index) => index === 0 ? { ...member, model: 'new-model' } : member);
    await act(async () => {
      expect(await ipc.apply(stamp, { kind: 'overwrite', id: original.value.id,
        expectedRevision: original.value.revision, members: updatedMembers })).toMatchObject({ ok: true });
    });
    expect(listOrcaTeamFavorites(ownerId)[0].revision).toBe(2);
    if (state === 'parked') await act(async () => fireEvent.click(row()));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.update' })));
    expect(apply).toHaveBeenLastCalledWith(stamp, expect.objectContaining({ kind: 'overwrite', expectedRevision: 1 }));
    expect(screen.getByText('orca.teamView.favorites.conflict')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'orca.teamView.start 1' })).toBeTruthy();
    expect(listOrcaTeamFavorites(ownerId)[0]).toMatchObject({ revision: 2, members: updatedMembers });

    fireEvent.click(within(row().parentElement!).getByRole('button', { name: 'orca.teamView.favorites.renameNamed' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.restore' })));
    expect(screen.queryByText('orca.teamView.favorites.conflict')).toBeNull();
    expect(screen.getByRole('button', { name: 'orca.teamView.start 2' })).toBeTruthy();
  });

  it.each([
    { state: 'active', stale: false }, { state: 'parked', stale: false },
    { state: 'active', stale: true }, { state: 'parked', stale: true },
  ])('keeps a $state draft saveable after a local rename only if its revision matched (stale=$stale)', async ({ state, stale }) => {
    setUpFavoriteStorage();
    const favorite = await makeFavorite('Release review');
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    const choose = (name: string) => fireEvent.click(nav.getByRole('button', { name }));
    const developer = () => canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
    await act(async () => choose(favorite.name));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.teamView.addMember' }));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.click(developer());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep this unsent task.' } });
    if (state === 'parked') choose('orca.teamView.developmentReview');

    const ipc = window.electronAPI.orcaSavedTeams;
    const apply = vi.spyOn(ipc, 'apply');
    const stamp = { scope: dataOwnerStorageKey(ownerId), generation: getDataOwnerGeneration().generation };
    const remoteMembers = favorite.members.map(member => ({ ...member, model: 'model-from-the-other-window' }));
    if (stale) {
      await act(async () => {
        expect(await ipc.apply(stamp, { kind: 'overwrite', id: favorite.id,
          expectedRevision: favorite.revision, members: remoteMembers })).toMatchObject({ ok: true });
      });
    }

    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.renameNamed' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'orca.teamView.favorites.name' }), { target: { value: 'Renamed here' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.rename' })));
    const renamed = listOrcaTeamFavorites(ownerId)[0];
    expect(renamed).toMatchObject({ id: favorite.id, name: 'Renamed here', revision: stale ? 3 : 2 });
    if (state === 'parked') await act(async () => choose(renamed.name));

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.update' })));
    expect(apply).toHaveBeenLastCalledWith(stamp, expect.objectContaining({
      kind: 'overwrite', id: favorite.id, expectedRevision: stale ? favorite.revision : renamed.revision,
    }));
    if (stale) {
      expect(screen.getByText('orca.teamView.favorites.conflict')).toBeTruthy();
      expect(listOrcaTeamFavorites(ownerId)).toEqual([{ ...renamed, members: remoteMembers }]);
    } else {
      expect(screen.queryByText('orca.teamView.favorites.conflict')).toBeNull();
      expect(listOrcaTeamFavorites(ownerId)).toEqual([expect.objectContaining({
        id: favorite.id, name: 'Renamed here', revision: 3,
        members: [expect.objectContaining({ role: 'reviewer', model: 'saved-model' }), expect.objectContaining({ role: 'developer' })],
      })]);
    }
    fireEvent.click(developer());
    expect(screen.getByDisplayValue('Keep this unsent task.')).toBeTruthy();
  });

  it.each(['rename', 'delete'])('uses the revision shown when the %s prompt opened', async (action) => {
    setUpFavoriteStorage();
    const favorite = await makeFavorite('Release review');
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: favorite.name })));
    if (action === 'rename') {
      fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.renameNamed' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'orca.teamView.favorites.name' }), { target: { value: 'Local name' } });
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep this unsent task.' } });
      fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' }));
      expect(screen.getByRole('alertdialog')).toBeTruthy();
    }
    const ipc = window.electronAPI.orcaSavedTeams;
    const apply = vi.spyOn(ipc, 'apply');
    const stamp = { scope: dataOwnerStorageKey(ownerId), generation: getDataOwnerGeneration().generation };
    await act(async () => {
      expect(await ipc.apply(stamp, { kind: 'rename', id: favorite.id,
        expectedRevision: favorite.revision, name: 'Other window' })).toMatchObject({ ok: true });
    });
    expect(listOrcaTeamFavorites(ownerId)[0]).toMatchObject({ name: 'Other window', revision: 2 });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.' +
      (action === 'rename' ? 'rename' : 'removeConfirm') })));
    expect(apply).toHaveBeenLastCalledWith(stamp, expect.objectContaining({ kind: action, expectedRevision: favorite.revision }));
    expect(screen.getByText('orca.teamView.favorites.conflict')).toBeTruthy();
    expect(listOrcaTeamFavorites(ownerId)).toEqual([{ ...favorite, name: 'Other window', revision: 2 }]);
    expect(screen.getByDisplayValue(action === 'rename' ? 'Local name' : 'Keep this unsent task.')).toBeTruthy();
  });

  it.each(['Check the patch.', ''])('promotes the unsaved setup into a favorite while retaining task text (%j)', async (task) => {
    setUpFavoriteStorage();
    const { submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.click(within(canvas.getByRole('button', { pressed: true }).parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: task } });
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.save' })));
    const [favorite] = listOrcaTeamFavorites(ownerId);
    expect(favorite.members).toEqual([expect.objectContaining({ role: 'reviewer' })]);
    expect(favorite.members[0]).not.toHaveProperty('initialTask');
    expect(screen.queryByText('orca.teamView.modifiedTemplate')).toBeNull();
    expect(nav.queryByText('orca.teamView.favorites.modified')).toBeNull();
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(task);
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.blank' }));
    expect(canvas.queryByRole('button', { name: 'orca.createWorker.templates.reviewer.name' })).toBeNull();
    await act(async () => fireEvent.click(nav.getByRole('button', { name: favorite.name })));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(submit.mock.calls[0][0][0].values.initialTask).toBe('');
  });

  it.each(['navigation', 'footer'])('keeps the parked setup and its task when removing the active favorite from the %s', async (location) => {
    setUpFavoriteStorage();
    await makeFavorite('Release review', undefined, { role: 'tester' });
    const { submit } = openFavorites();
    const nav = screen.getByRole('navigation');
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.click(within(canvas.getByRole('button', { pressed: true }).parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
    await act(async () => fireEvent.click(within(nav).getByRole('button', { name: 'Release review' })));

    const container = location === 'navigation' ? nav : screen.getByRole('dialog').querySelector('footer')!;
    const remove = within(container).getByRole('button', { name: 'orca.teamView.favorites.removeNamed' });
    const apply = vi.spyOn(window.electronAPI.orcaSavedTeams, 'apply');
    fireEvent.click(remove);
    const confirmation = within(screen.getByRole('alertdialog'));
    expect(confirmation.getByRole('heading', { name: 'orca.teamView.favorites.removeConfirmTitle' })).toBeTruthy();
    expect(confirmation.getByText('orca.teamView.favorites.removeConfirmBody')).toBeTruthy();
    fireEvent.click(confirmation.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
    expect(apply).not.toHaveBeenCalled();
    expect(listOrcaTeamFavorites(ownerId)).toHaveLength(1);
    fireEvent.click(remove);
    await act(async () => fireEvent.click(within(screen.getByRole('alertdialog'))
      .getByRole('button', { name: 'orca.teamView.favorites.removeConfirm' })));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(listOrcaTeamFavorites(ownerId)).toEqual([]);
    expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.tester.name' })).not.toBeNull();
    const parked = within(nav).getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' });
    expect(screen.queryByText('orca.teamView.modifiedTemplate')).toBeNull();
    fireEvent.click(parked);
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(tasksSubmitted(submit)).toEqual([['second', 'Check the patch.']]);
  });

  it.each(['active', 'parked'])('confirms before removing an %s favorite and keeps the current setup', async (source) => {
    setUpFavoriteStorage();
    const favorite = await makeFavorite('Release review', undefined, { role: 'tester' });
    const { submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.click(within(canvas.getByRole('button', { pressed: true }).parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: favorite.name })));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Review the new test case.' } });
    if (source === 'parked') {
      fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    }

    const remove = nav.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' });
    fireEvent.click(remove);
    const warning = within(screen.getByRole('alertdialog'));
    expect(warning.getByText('orca.teamView.favorites.removeConfirmBody')).toBeTruthy();
    expect(listOrcaTeamFavorites(ownerId)).toEqual([favorite]);
    fireEvent.click(warning.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(remove));
    expect(within(nav.getByRole('button', { name: favorite.name })).getByText('orca.teamView.favorites.modified')).toBeTruthy();
    if (source === 'active') expect(screen.getByDisplayValue('Review the new test case.')).toBeTruthy();

    fireEvent.click(remove);
    await act(async () => fireEvent.click(within(screen.getByRole('alertdialog'))
      .getByRole('button', { name: 'orca.teamView.favorites.removeConfirm' })));
    expect(listOrcaTeamFavorites(ownerId)).toEqual([]);
    expect(nav.queryByRole('button', { name: favorite.name })).toBeNull();
    expect(nav.queryByText('orca.teamView.favorites.modified')).toBeNull();
    if (source === 'active') {
      expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.tester.name' })).toBeTruthy();
      expect(screen.getByDisplayValue('Review the new test case.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'orca.teamView.favorites.update' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
      expect(submit.mock.calls[0][0].map(({ values }) => [values.selectedRole, values.initialTask]))
        .toEqual([['tester', 'Review the new test case.']]);
      submit.mockClear();
    } else {
      expect(canvas.queryByRole('button', { name: 'orca.createWorker.templates.tester.name' })).toBeNull();
      expect(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' })).toBeTruthy();
    }
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(tasksSubmitted(submit)).toEqual([['second', 'Check the patch.']]);
  });

  it('warns from the footer when a just-saved favorite still has unsent tasks', async () => {
    setUpFavoriteStorage();
    openFavorites();
    const footer = within(screen.getByRole('dialog').querySelector('footer')!);
    await act(async () => fireEvent.click(footer.getByRole('button', { name: 'orca.teamView.favorites.save' })));
    const [favorite] = listOrcaTeamFavorites(ownerId);
    expect(screen.queryByText('orca.teamView.favorites.modified')).toBeNull();
    fireEvent.click(footer.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' }));
    const warning = within(screen.getByRole('alertdialog'));
    expect(warning.getByText('orca.teamView.favorites.removeConfirmBody')).toBeTruthy();
    fireEvent.click(warning.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
    expect(listOrcaTeamFavorites(ownerId)).toEqual([favorite]);
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    expect(screen.getByDisplayValue('Check the patch.')).toBeTruthy();
  });

  it('releases the removal overlay in a hidden window without an animation event', async () => {
    setUpFavoriteStorage();
    openFavorites();
    const footer = within(screen.getByRole('dialog').querySelector('footer')!);
    await act(async () => fireEvent.click(footer.getByRole('button', { name: 'orca.teamView.favorites.save' })));
    const savedFavorites = listOrcaTeamFavorites(ownerId);
    const remove = footer.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' });

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const getComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudoElement) => {
      const style = getComputedStyle(element, pseudoElement);
      if (element.matches('.modal-scrim, .modal-panel')) {
        Object.defineProperty(style, 'animationName', {
          get: () => element.getAttribute('data-state') === 'closed' ? 'modal-fade-out' : 'modal-scrim-in',
        });
      }
      return style;
    });

    fireEvent.click(remove);
    const warning = screen.getByRole('alertdialog');
    const overlay = warning.closest('.modal-scrim');
    expect(overlay).toBeTruthy();
    fireEvent.click(within(warning).getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));

    expect(overlay?.isConnected).toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(remove));
    expect(listOrcaTeamFavorites(ownerId)).toEqual(savedFavorites);
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    expect(screen.getByDisplayValue('Check the patch.')).toBeTruthy();
  });

  it('holds the removal confirmation while the Host is committing the change', async () => {
    setUpFavoriteStorage();
    await makeFavorite('Release review', undefined, { role: 'tester' });
    openFavorites();
    const nav = within(screen.getByRole('navigation'));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: 'Release review' })));
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Check the test log.' } });
    const releaseLock = Promise.withResolvers<void>();
    const apply = window.electronAPI.orcaSavedTeams.apply;
    vi.spyOn(window.electronAPI.orcaSavedTeams, 'apply').mockImplementationOnce(async (...args) => {
      await releaseLock.promise;
      return apply(...args);
    });
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' }));
    const confirm = within(screen.getByRole('alertdialog')).getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.favorites.removeConfirm' });
    try {
      fireEvent.click(confirm);
      expect(screen.getByRole('alertdialog')).toBeTruthy();
      expect(confirm.disabled).toBe(true);
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(listOrcaTeamFavorites(ownerId)).toHaveLength(1);
    } finally {
      await act(async () => releaseLock.resolve());
    }
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(listOrcaTeamFavorites(ownerId)).toHaveLength(0);
  });

  it('keeps the current team editable after removing a favorite with no parked setup', async () => {
    setUpFavoriteStorage();
    await makeFavorite('Release review', undefined, { role: 'tester' });
    const { submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: 'Release review' })));
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' }));
    await act(async () => fireEvent.click(within(screen.getByRole('alertdialog'))
      .getByRole('button', { name: 'orca.teamView.favorites.removeConfirm' })));

    expect(listOrcaTeamFavorites(ownerId)).toEqual([]);
    expect(screen.queryByText('orca.teamView.modifiedTemplate')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(submit.mock.calls[0][0].map(({ values }) => values.selectedRole)).toEqual(['tester']);
  });

  it.each(['this window', 'another window'])('retries the directory check after removing a favorite from %s', async (source) => {
    const directory = '/repo/service';
    const projectContext = setUpFavoriteStorage();
    const readProject = projectContext.getMockImplementation()!;
    let directoryAvailable = false;
    projectContext.mockImplementation(async (lead, path) => {
      if (path === directory && !directoryAvailable) throw new Error('Directory check unavailable');
      return readProject(lead, path);
    });
    const favorite = await makeFavorite('Release review', directory, { projectPath: '/repo' });
    const { submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    const start = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start 1' });
    const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.favorites.save' });

    await act(async () => fireEvent.click(nav.getByRole('button', { name: favorite.name })));
    expect(start().disabled).toBe(true);
    if (source === 'this window') {
      fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.removeNamed' }));
      await act(async () => fireEvent.click(within(screen.getByRole('alertdialog'))
        .getByRole('button', { name: 'orca.teamView.favorites.removeConfirm' })));
    } else {
      await act(async () => {
        expect((await removeOrcaTeamFavorite(ownerId, favorite.id, favorite.revision)).ok).toBe(true);
      });
    }
    expect(listOrcaTeamFavorites(ownerId)).toEqual([]);
    expect(start().disabled).toBe(true);
    expect(save().disabled).toBe(false);

    projectContext.mockClear();
    await act(async () => fireEvent.click(save()));
    expect(projectContext).toHaveBeenCalledWith('lead', directory);
    expect(listOrcaTeamFavorites(ownerId)).toEqual([]);
    expect(start().disabled).toBe(true);
    expect(save().disabled).toBe(false);

    directoryAvailable = true;
    await act(async () => fireEvent.click(save()));
    expect(listOrcaTeamFavorites(ownerId)[0]?.members[0]).toMatchObject({ workingDir: directory, projectPath: '/repo' });
    fireEvent.click(start());
    expect(submit.mock.calls[0]?.[0][0]?.values.project.target).toEqual({ directory });
  });

  it('keeps unsent tasks when the active favorite disappears from the storage subscription', async () => {
    setUpFavoriteStorage();
    const favorite = await makeFavorite('Release review', undefined, { role: 'tester' });
    await makeFavorite('Next setup', undefined, { role: 'reviewer' });
    const { submit } = openFavorites();
    const nav = within(screen.getByRole('navigation'));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: 'Release review' })));
    expect(nav.queryByRole('button', { name: 'orca.teamView.favorites.new' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.tester.name' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), {
      target: { value: 'Keep the unsent test task.' },
    });

    await act(async () => {
      expect((await removeOrcaTeamFavorite(ownerId, favorite.id, favorite.revision)).ok).toBe(true);
    });
    expect(screen.queryByText('orca.teamView.modifiedTemplate')).toBeNull();
    await act(async () => fireEvent.click(nav.getByRole('button', { name: 'Next setup' })));
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 1' }));
    expect(submit.mock.calls[0][0][0].values).toMatchObject({
      selectedRole: 'tester',
      initialTask: 'Keep the unsent test task.',
    });
  });

  it.each([false, true])('keeps edits before favorites capabilities load (member removed: %s)', async (removeMember) => {
    setUpFavoriteStorage();
    await makeFavorite('Next setup', undefined, { role: 'tester' });
    const { result, submit } = openFavorites({ ...localFavoriteContext, capabilities: null });
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'orca.createWorker.initialTaskLabel' }), {
      target: { value: 'Keep what I wrote before the computer was ready.' },
    });
    if (removeMember) {
      const developer = screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
      fireEvent.click(developer);
      fireEvent.click(within(developer.parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
    }
    result.rerender(<Planner onSubmit={submit} limits={limitsWithRoom} favoritesContext={localFavoriteContext} />);

    const nav = within(screen.getByRole('navigation'));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: 'Next setup' })));
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.favorites.restoreDraft' }));
    fireEvent.click(screen.getByRole('button', { name: `orca.teamView.start ${removeMember ? 1 : 2}` }));
    expect(submit.mock.calls[0][0].find(({ id }) => id === 'second')?.values.initialTask)
      .toBe('Keep what I wrote before the computer was ready.');
  });

  it.each([
    { branch: 'release', valid: true },
    { branch: 'gone', valid: false },
  ])('keeps the saved worktree branch $branch and only submits it when available', async ({ branch, valid }) => {
    setUpFavoriteStorage();
    await makeFavorite('Release review', '/repo', {
      worktree: { sourceBranch: branch },
      workerPermissionMode: 'bypassPermissions',
      effort: 'high',
    });
    const { submit } = openFavorites();
    await act(async () => fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Release review' })));
    const start = screen.getByRole('button', { name: 'orca.teamView.start 1' }) as HTMLButtonElement;
    expect(start.disabled).toBe(!valid);
    if (valid) {
      fireEvent.click(start);
      expect(submit.mock.calls[0][0][0].values).toMatchObject({
        initialTask: '',
        model: 'saved-model',
        providerSource: 'saved-provider',
        selectedWorkerPermissionMode: 'bypassPermissions',
        permissionChosen: true,
        effort: 'high',
        project: { target: { directory: '/repo' }, worktreeChecked: true, sourceBranch: branch },
      });
    } else {
      const card = screen.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' });
      expect(document.getElementById(card.getAttribute('aria-describedby')!)?.textContent)
        .toBe('orca.teamView.favorites.fix.worktree');
      expect(submit).not.toHaveBeenCalled();
    }
  });

  it('restores an unsent task with the worktree source resolved when saving the favorite', async () => {
    setUpFavoriteStorage();
    const { submit } = openFavorites(localFavoriteContext, { directory: '/repo', worktreeChecked: true });
    const nav = within(screen.getByRole('navigation'));
    const canvas = within(screen.getByTestId('worker-team-canvas'));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.reviewer.name' }));
    fireEvent.click(within(canvas.getByRole('button', { pressed: true }).parentElement!).getByRole('button', { name: 'orca.teamView.removeMember' }));
    fireEvent.click(canvas.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Build the release.' } });

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.save' })));
    const [favorite] = listOrcaTeamFavorites(ownerId);
    const sourceBranch = favorite.members[0].worktree?.sourceBranch;
    expect(sourceBranch).toBe('main');
    expect(nav.queryByText('orca.teamView.favorites.modified')).toBeNull();

    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    await act(async () => fireEvent.click(nav.getByRole('button', { name: favorite.name })));
    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'orca.teamView.start 1' });
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    expect(submit.mock.calls[0]?.[0][0]?.values).toMatchObject({
      initialTask: 'Build the release.',
      project: { worktreeChecked: true, sourceBranch },
    });
  });

  it('keeps the detached worktree commit until creation can reject the exact saved commit', async () => {
    setUpFavoriteStorage();
    const sourceBranch = 'a123456789'.repeat(4);
    const error = new Error(`[INVALID_PARAMS] ${ORCA_WORKER_PROJECT_REJECTION_MESSAGES.sourceBranchMissing}`);
    const enableOrca = vi.fn().mockRejectedValueOnce(error);
    Object.assign(window.electronAPI, { maker: { enableOrca } });
    await makeFavorite('Detached worktree', '/repo', { worktree: { sourceBranch } });
    const { submit } = openFavorites();
    const create = createOrcaEnableRequest();
    const report = vi.fn();
    submit.mockImplementation(async ([{ values }]) => {
      report(await create({
        leadSessionId: 'lead',
        label: 'reviewer',
        form: {
          role: 'reviewer', agent: values.agent, model: values.model, providerId: values.providerSource,
          initialTask: values.initialTask, worktree: { sourceBranch: values.project.sourceBranch },
        },
      }));
    });

    await act(async () => fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Detached worktree' })));
    expect(window.electronAPI.worktreeListBranches).not.toHaveBeenCalled();
    const start = screen.getByRole('button', { name: 'orca.teamView.start 1' }) as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    await act(async () => fireEvent.click(start));
    expect(enableOrca).toHaveBeenCalledExactlyOnceWith('lead', expect.objectContaining({ worktree: { sourceBranch } }));
    expect(report).toHaveBeenCalledExactlyOnceWith({
      status: 'not-created', leadSessionId: 'lead', error: { code: 'OTHER', ipcCode: 'INVALID_PARAMS', cause: error },
    });
    expect(submit.mock.calls[0][0][0].values.project.sourceBranch).toBe(sourceBranch);
  });

  it('prevents a late project result from applying a previous account’s favorite', async () => {
    const projectContext = setUpFavoriteStorage();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof projectContext>>>();
    projectContext.mockImplementationOnce(() => pending.promise);
    await makeFavorite('Previous account', '/old');
    const { submit } = openFavorites();
    await act(async () => fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Previous account' })));
    await act(async () => setDataOwnerGeneration('other-owner'));
    const inherited = { directory: '/lead', baseRepo: null, branch: null, exists: true };
    await act(async () => pending.resolve({ selected: inherited, inherited, dialogue: false }));

    expect(screen.queryByRole('button', { name: 'Previous account' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(submit.mock.calls[0][0].map(({ values }) => values.selectedRole)).toEqual(['developer', 'reviewer']);
  });

  it.each(['save', 'apply'])('does not %s a favorite or change the draft after the account changes during voice stop', async (action) => {
    const projectContext = setUpFavoriteStorage();
    const favorite = await makeFavorite('Previous account', '/repo');
    const storage = vi.spyOn(window.electronAPI.orcaSavedTeams, 'apply');
    const { submit } = openFavorites();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.click(screen.getByTestId('collab-task-voice'));
    fireEvent.click(screen.getByRole('button', { name: action === 'save' ? 'orca.teamView.favorites.save' : favorite.name }));
    expect((screen.getByRole('button', { name: 'orca.teamView.start 2' }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => setDataOwnerGeneration('other-owner'));
    await act(async () => recognition.get('first')!.resolve('Private task from the earlier account'));
    expect(storage).not.toHaveBeenCalled();
    expect(projectContext).not.toHaveBeenCalled();
    expect(listOrcaTeamFavorites(ownerId)).toEqual([]);
    expect(listOrcaTeamFavorites('other-owner')).toEqual([]);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Draft: ');
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(tasksSubmitted(submit)).toEqual([['first', 'Draft: '], ['second', 'Check the patch.']]);
    const snapshot = await window.electronAPI.orcaSavedTeams.get({ scope: dataOwnerStorageKey(ownerId), generation: 0 });
    expect(snapshot).toMatchObject({ ok: true, snapshot: { favorites: [favorite] } });
  });

  it.each(['save', 'apply'])('preserves voice text without trying to %s a favorite when capabilities are unavailable', async (action) => {
    const projectContext = setUpFavoriteStorage();
    const favorite = await makeFavorite('Release review', '/repo');
    const { result, submit } = openFavorites();
    const changeContext = (favoritesContext: WorkerTeamFavoritesContext) => result.rerender(
      <Planner favoritesContext={favoritesContext} limits={limitsWithRoom} onSubmit={submit} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    fireEvent.click(screen.getByTestId('collab-task-voice'));
    fireEvent.click(screen.getByRole('button', { name: action === 'save' ? 'orca.teamView.favorites.save' : favorite.name }));

    changeContext({ ...localFavoriteContext, capabilities: null });
    await act(async () => recognition.get('first')!.resolve('Keep the dictated task on this Lead.'));
    changeContext(localFavoriteContext);

    expect(projectContext).not.toHaveBeenCalled();
    expect(listOrcaTeamFavorites(ownerId)).toEqual([favorite]);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Keep the dictated task on this Lead.');
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(tasksSubmitted(submit)).toEqual([['first', 'Keep the dictated task on this Lead.'], ['second', 'Check the patch.']]);
  });

  it('keeps a recording started during a favorite project check', async () => {
    const projectContext = setUpFavoriteStorage();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof projectContext>>>();
    projectContext.mockImplementationOnce(() => pending.promise);
    await makeFavorite('Release review', '/repo');
    const { submit } = openFavorites();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    await act(async () => fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Release review' })));
    fireEvent.click(screen.getByTestId('collab-task-voice'));
    const inherited = { directory: '/lead', baseRepo: null, branch: null, exists: true };
    await act(async () => pending.resolve({ selected: inherited, inherited, dialogue: false }));

    expect(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(submit).not.toHaveBeenCalled();
    await act(async () => recognition.get('first')!.resolve('Task recorded during the project check.'));
    expect(tasksSubmitted(submit)).toEqual([['first', 'Task recorded during the project check.'], ['second', 'Check the patch.']]);
  });

  it('keeps a task edited while a favorite project is being checked', async () => {
    const projectContext = setUpFavoriteStorage();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof projectContext>>>();
    projectContext.mockImplementationOnce(() => pending.promise);
    await makeFavorite('Release review', '/repo');
    const { submit } = openFavorites();
    fireEvent.click(screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' }));
    await act(async () => fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Release review' })));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep this new task.' } });
    const inherited = { directory: '/lead', baseRepo: null, branch: null, exists: true };
    await act(async () => pending.resolve({ selected: inherited, inherited, dialogue: false }));

    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(tasksSubmitted(submit)).toEqual([['first', 'Keep this new task.'], ['second', 'Check the patch.']]);
  });

  it('saves the fiftieth favorite once and reports the limit for the next setup', async () => {
    setUpFavoriteStorage();
    for (let i = 0; i < 49; i++) await makeFavorite(`Saved setup ${i}`, undefined, { role: 'tester' });
    openFavorites();

    const save = screen.getByRole('button', { name: 'orca.teamView.favorites.save' });
    await act(async () => {
      fireEvent.click(save);
      fireEvent.click(save);
    });
    expect(listOrcaTeamFavorites(ownerId)).toHaveLength(50);

    const nav = within(screen.getByRole('navigation'));
    fireEvent.click(nav.getByRole('button', { name: 'orca.teamView.developmentReview' }));
    expect(within(screen.getByRole('dialog').querySelector('footer')!)
      .getByRole('button', { name: 'orca.teamView.favorites.removeNamed' }).textContent).toBe('orca.teamView.favorites.saved');
    fireEvent.click(within(screen.getByTestId('worker-team-canvas')).getByRole('button', { name: 'orca.teamView.addMember' }));
    fireEvent.click(screen.getByRole('radio', { name: 'orca.createWorker.templates.developer.name' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.save' })));
    expect(screen.queryByText('orca.teamView.favorites.limit')).not.toBeNull();
    expect(listOrcaTeamFavorites(ownerId)).toHaveLength(50);
  });

  it('keeps the setup editable when favorite storage fails', async () => {
    setUpFavoriteStorage();
    const { submit } = openFavorites();
    const store = vi.spyOn(window.electronAPI.orcaSavedTeams, 'apply').mockRejectedValue(new Error('disk full'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.favorites.save' })));
    expect(listOrcaTeamFavorites(ownerId)).toEqual([]);
    expect(screen.queryByText('orca.teamView.favorites.saved')).toBeNull();
    expect(screen.getByText('orca.teamView.favorites.writeFailed')).not.toBeNull();
    expect(store).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'orca.teamView.start 2' }));
    expect(submit).toHaveBeenCalledTimes(1);
  });
});

it.each([
  { source: 'the merged source route the Lead follows', lead: { modelGroup: 'src:merged-anthropic' },
    member: { modelGroup: 'src:merged-anthropic', modelGroupOrigin: 'lead' as const }, routed: true },
  { source: 'a single source outside every merged route', lead: {}, member: {}, routed: false },
])('badges the new-task Lead and a new member by $source', ({ lead, member, routed }) => {
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom}
    leadSource={{ agent: 'claude-code', providerId: 'anthropic', modelId: 'claude-opus-5-5', ...lead }}
    firstMemberValues={{ agent: 'claude-code', providerSource: 'anthropic', model: 'claude-opus-5-5', ...member }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const leadMark = within(document.querySelector<HTMLElement>('.worker-team-lead')!).getByRole('img', { name: 'Claude Code' });
  const memberCard = document.querySelector<HTMLElement>('[data-team-member-id]')!;
  const memberMark = memberCard.querySelector<HTMLElement>('[data-worker-model-source-mark]')!;
  for (const mark of [leadMark, memberMark]) {
    expect(mark.querySelector('[data-model-icon="anthropic"]')).toBeTruthy();
    expect(!!mark.querySelector('[data-route-source-mark]')).toBe(routed);
  }
});

it('keeps a member that follows its companion model free of any source badge', () => {
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom}
    leadSource={{ agent: 'claude-code', providerId: 'anthropic', modelId: 'claude-opus-5-5', modelGroup: 'src:merged-anthropic' }}
    firstMemberValues={{ selectedBotKey: 'local:bot', modelSelectionChosen: false, modelGroup: null }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const memberCard = document.querySelector<HTMLElement>('[data-team-member-id]')!;
  expect(memberCard.querySelector('[data-worker-model-source-mark]')).toBeNull();
  expect(memberCard.textContent).toContain('orca.teamView.companionModel');
});
it('shows the provider of the lead, an existing member and a new member with their remote and route badges', () => {
  const existing: WorkerTeamExistingMember = {
    id: 'routed', name: 'Routed reviewer', executionDeviceId: null, agent: 'claude-code',
    providerId: 'anthropic', modelId: 'claude-sonnet-4-6', modelGroupRouteName: 'Fast route',
  };
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[existing]}
    devices={[{ deviceId: 'office', name: 'Office', platform: null, supported: true, online: false }]}
    leadSource={{ agent: 'codex', providerId: 'openai', modelId: 'gpt-5.5', agentDeviceId: 'share:studio' }}
    firstMemberValues={{ agent: 'claude-code', providerSource: 'anthropic', model: 'claude-sonnet-4-6', executionDeviceId: 'office' }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const leadMark = within(document.querySelector<HTMLElement>('.worker-team-lead')!).getByRole('img', { name: 'Codex' });
  expect(leadMark.querySelector('[data-remote-source-mark] [data-model-icon="openai"]')).toBeTruthy();
  const existingMark = within(screen.getByRole('group', { name: 'Routed reviewer' })).getByRole('img', { name: 'Claude Code' });
  expect(existingMark.querySelector('[data-route-source-mark] [data-model-icon="anthropic"]')).toBeTruthy();
  expect(existingMark.querySelector('[data-remote-source-mark]')).toBeNull();
  const member = screen.getByRole('button', { name: 'orca.createWorker.templates.developer.name' });
  const memberMark = within(member).getByRole('img', { name: 'Claude Code' });
  expect(memberMark.querySelector('[data-remote-source-mark] [data-model-icon="anthropic"]')).toBeTruthy();
});

describe('existing member live status and session jump', () => {
  const projectMember: WorkerTeamExistingMember = {
    ...editingMember, id: 'project', name: 'Project developer', identity: { workerId: 'project', role: 'developer', label: null, bot: { name: 'Project developer' } },
    agent: 'codex', providerId: 'openai', modelId: 'nova-pro', projectLabel: 'atlas', projectPath: '/demo/atlas',
  };
  const chatMember: WorkerTeamExistingMember = {
    id: 'chat', name: 'Researcher', executionDeviceId: null, agent: 'codex', providerId: 'openai', modelId: 'nova-pro', status: 'idle',
  };
  const setLive = (workerId: string, live: { status: 'idle' | 'running' | 'done' | 'error'; running: boolean; kind: string | null } | null) => act(() => {
    if (live) liveMembers.statuses.set(workerId, live);
    else liveMembers.statuses.delete(workerId);
    for (const listener of liveMembers.listeners) listener();
  });
  const card = (name: string) => screen.getByRole('group', { name });
  const slot = (name: string) => card(name).querySelector<HTMLElement>('[data-team-member-status-slot]');
  const mark = (name: string) => card(name).querySelector<HTMLElement>('[data-worker-model-source-mark]')!;
  const openMember = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    await user.click(within(card(name)).getByRole('button', { name }));
    return within(screen.getByRole('complementary', { name: 'orca.teamView.memberSettings' }));
  };

  beforeEach(() => liveMembers.statuses.clear());

  it('puts the live slot on the model row of project cards and beside the team badge on two-row cards', async () => {
    const user = userEvent.setup();
    render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[projectMember, chatMember]} existingLeadSessionId="lead" />);
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    expect(slot('Project developer')).toBeNull();
    expect(slot('Researcher')).toBeNull();
    for (const kind of ['running', 'awaiting', 'queued', 'auto-continue', 'error', 'done']) {
      setLive('project', { status: 'idle', running: false, kind });
      setLive('chat', { status: 'idle', running: false, kind });
      expect(slot('Project developer')!.querySelector('[data-sidebar-right-status]')!.getAttribute('data-sidebar-right-status')).toBe(kind);
      expect(slot('Researcher')!.querySelector('[data-sidebar-right-status]')!.getAttribute('data-sidebar-right-status')).toBe(kind);
    }
    const projectSlot = slot('Project developer')!;
    expect(projectSlot.parentElement!.contains(mark('Project developer'))).toBe(true);
    expect(projectSlot.className).toContain('-me-1.5 ms-auto grid w-6');
    const badge = within(card('Researcher')).getByRole('img', { name: 'orca.teamView.alreadyOnTeam' });
    expect(slot('Researcher')!.nextElementSibling).toBe(badge);
    expect(badge.className).not.toContain('ms-auto');
    expect(within(card('Project developer')).getByRole('img', { name: 'orca.teamView.alreadyOnTeam' }).className).toContain('ms-auto');
    setLive('chat', null);
    expect(slot('Researcher')).toBeNull();
    expect(within(card('Researcher')).getByRole('img', { name: 'orca.teamView.alreadyOnTeam' }).className).toContain('ms-auto');
  });

  it('breathes the model icon only while the member is running, including with a pending confirmation', async () => {
    const user = userEvent.setup();
    render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[projectMember]} existingLeadSessionId="lead" />);
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    const breathing = () => mark('Project developer').classList.contains('session-status-breathing');
    expect(breathing()).toBe(false);
    setLive('project', { status: 'running', running: true, kind: 'running' });
    expect(breathing()).toBe(true);
    expect(mark('Project developer').className).toContain('text-[var(--warning-accent)]');
    setLive('project', { status: 'running', running: true, kind: 'awaiting' });
    expect(breathing()).toBe(true);
    expect(slot('Project developer')!.querySelector('[data-sidebar-right-status="awaiting"]')).not.toBeNull();
    setLive('project', { status: 'idle', running: false, kind: 'awaiting' });
    expect(breathing()).toBe(false);
    expect(mark('Project developer').className).not.toContain('warning-accent');
  });

  it('breathes the companion avatar when the member follows the companion default model', async () => {
    const user = userEvent.setup();
    const companion: WorkerTeamExistingMember = { id: 'companion', name: 'Companion', executionDeviceId: null,
      avatar: { name: 'Companion', avatar: 'cat', avatarColor: 'blue' } };
    render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[companion]} existingLeadSessionId="lead" />);
    await user.click(screen.getByRole('button', { name: 'Open planner' }));
    const avatar = () => card('Companion').querySelector('[data-team-member-avatar-breathing]');
    expect(avatar()).toBeNull();
    setLive('companion', { status: 'running', running: true, kind: 'running' });
    expect(avatar()?.classList.contains('session-status-breathing')).toBe(true);
    expect(slot('Companion')!.querySelector('[data-sidebar-right-status="running"]')).not.toBeNull();
    setLive('companion', { status: 'error', running: false, kind: 'error' });
    expect(avatar()).toBeNull();
  });

  it('keeps an unsaved edit while the member status changes live', async () => {
    const user = userEvent.setup();
    render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[projectMember]}
      existingLeadSessionId="lead" onSaveExistingMember={vi.fn().mockResolvedValue(true)} />);
    const editor = await openMember(user, 'Project developer');
    expandExistingIdentity();
    fireEvent.change(editor.getByRole('textbox', { name: 'orca.editWorker.labelLabel' }), { target: { value: 'atlas-next' } });
    setLive('project', { status: 'running', running: true, kind: 'running' });
    setLive('project', { status: 'done', running: false, kind: 'done' });
    expect(editor.getByRole<HTMLInputElement>('textbox', { name: 'orca.editWorker.labelLabel' }).value).toBe('atlas-next');
    expect(editor.getByRole('button', { name: 'orca.teamView.existingEdit.discard' })).toBeTruthy();
    expect(editor.getByText('orca.teamView.alreadyOnTeam · orca.rolePill.status.done')).toBeTruthy();
  });

  it('goes straight to a clean member session and hides the entry when the host cannot jump', async () => {
    const user = userEvent.setup();
    const go = vi.fn();
    const { unmount } = render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[projectMember]}
      onOpenExistingMemberSession={go} />);
    const editor = await openMember(user, 'Project developer');
    const button = editor.getByRole('button', { name: 'orca.teamView.existingEdit.openSessionAria' });
    expect(button.textContent).toBe('orca.teamView.existingEdit.openSession');
    const subtitle = editor.getByText('orca.teamView.alreadyOnTeam · orca.rolePill.status.running').parentElement!;
    expect(within(subtitle).getByText('orca.teamView.existingEdit.readOnly')).toBeTruthy();
    expect(button.parentElement!.contains(subtitle)).toBe(false);
    await user.click(button);
    expect(go).toHaveBeenCalledExactlyOnceWith('project');
    unmount();
    render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[projectMember]} />);
    const hidden = await openMember(user, 'Project developer');
    expect(hidden.queryByRole('button', { name: 'orca.teamView.existingEdit.openSessionAria' })).toBeNull();
  });

  it('asks before leaving unsaved edits and only jumps after discarding or a successful save', async () => {
    const user = userEvent.setup();
    const go = vi.fn();
    const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    render(<Planner initiallyEmpty onSubmit={vi.fn()} limits={limitsWithRoom} existingMembers={[projectMember]}
      onSaveExistingMember={save} onOpenExistingMemberSession={go} />);
    const editor = await openMember(user, 'Project developer');
    const label = () => editor.getByRole<HTMLInputElement>('textbox', { name: 'orca.editWorker.labelLabel' });
    const jump = () => user.click(editor.getByRole('button', { name: 'orca.teamView.existingEdit.openSessionAria' }));
    const confirm = () => within(screen.getByRole('alertdialog', { name: 'orca.teamView.existingEdit.unsaved' }));
    expandExistingIdentity();
    fireEvent.change(label(), { target: { value: 'atlas-next' } });

    await jump();
    expect(confirm().getAllByRole('button')).toHaveLength(3);
    await user.click(confirm().getByRole('button', { name: 'orca.teamView.existingEdit.continue' }));
    expect(go).not.toHaveBeenCalled();
    expect(label().value).toBe('atlas-next');

    await jump();
    await user.click(confirm().getByRole('button', { name: 'orca.teamView.existingEdit.saveAndContinue' }));
    expect(save).toHaveBeenCalledOnce();
    expect(go).not.toHaveBeenCalled();
    expect(label().value).toBe('atlas-next');

    await jump();
    await user.click(confirm().getByRole('button', { name: 'orca.teamView.existingEdit.saveAndContinue' }));
    await waitFor(() => expect(go).toHaveBeenCalledExactlyOnceWith('project'));
    expect(save).toHaveBeenCalledTimes(2);
    expect(editor.getByText('orca.teamView.existingEdit.saved').parentElement!.textContent)
      .toContain('orca.teamView.alreadyOnTeam · orca.rolePill.status.running');

    fireEvent.change(label(), { target: { value: 'atlas-third' } });
    await jump();
    await user.click(confirm().getByRole('button', { name: 'orca.teamView.existingEdit.discard' }));
    expect(go).toHaveBeenCalledTimes(2);
  });
});

it('keeps the saved Lead provider and route badges after a new-task team draft is restored', () => {
  const saved = {
    version: 1,
    draft: { members: [{ id: 'developer', values: createWorkerDraft(false) }], pinnedDevices: [], customRoles: [] },
    members: [{ id: 'developer', form: {
      role: 'developer', agent: 'claude-code', model: 'claude-sonnet-4-6', providerId: 'anthropic', initialTask: '',
    } }],
    canvas: {
      lead: {
        name: 'Lead', agent: 'claude-code', providerId: 'anthropic', modelId: 'claude-sonnet-4-6',
        agentDeviceId: 'share:studio', modelGroup: 'src:merged-anthropic', modelLabel: 'Merged',
        computer: { name: 'This Mac', platform: 'darwin', isCurrent: true },
      },
      devices: [],
      members: { developer: { name: 'Developer', followsCompanionModel: false } },
    },
  };
  const restored = readNewTaskTeamDraft(saved);
  expect(restored?.canvas?.lead).toMatchObject({
    providerId: 'anthropic', modelId: 'claude-sonnet-4-6',
    agentDeviceId: 'share:studio', modelGroup: 'src:merged-anthropic',
  });
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} leadSource={restored!.canvas!.lead} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const leadMark = within(document.querySelector<HTMLElement>('.worker-team-lead')!).getByRole('img', { name: 'Claude Code' });
  expect(leadMark.querySelector('[data-route-source-mark] [data-model-icon="anthropic"]')).toBeTruthy();
});

it('keeps the saved Lead remote badge after a new-task team draft is restored', () => {
  const saved = {
    version: 1,
    draft: { members: [{ id: 'developer', values: createWorkerDraft(false) }], pinnedDevices: [], customRoles: [] },
    members: [{ id: 'developer', form: {
      role: 'developer', agent: 'codex', model: 'gpt-5.5', providerId: 'openai', initialTask: '',
    } }],
    canvas: {
      lead: {
        name: 'Lead', agent: 'codex', providerId: 'openai', modelId: 'gpt-5.5',
        agentDeviceId: 'share:studio', modelLabel: 'GPT-5.5',
        computer: { name: 'This Mac', platform: 'darwin', isCurrent: true },
      },
      devices: [],
      members: { developer: { name: 'Developer', followsCompanionModel: false } },
    },
  };
  const restored = readNewTaskTeamDraft(saved);
  expect(restored?.canvas?.lead).toMatchObject({
    providerId: 'openai', modelId: 'gpt-5.5', agentDeviceId: 'share:studio',
  });
  render(<Planner onSubmit={vi.fn()} limits={limitsWithRoom} leadSource={restored!.canvas!.lead} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open planner' }));
  const leadMark = within(document.querySelector<HTMLElement>('.worker-team-lead')!).getByRole('img', { name: 'Codex' });
  expect(leadMark.querySelector('[data-remote-source-mark] [data-model-icon="openai"]')).toBeTruthy();
  expect(leadMark.querySelector('[data-route-source-mark]')).toBeNull();
});
