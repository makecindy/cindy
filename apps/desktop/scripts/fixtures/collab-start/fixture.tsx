import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { OrcaSavedTeam } from '@cindy/maker-shared/orca-saved-teams';
import type { ProviderView } from '@cindy/model-providers';
import type { DeviceLinkDeviceView } from '../../../src/shared/deviceLinkIpc';
import { forbid, mountPage, subscription } from '../../ui-page/harness';
import { AppearanceMotionContext } from '../../../src/renderer/appearance/AppearanceMotionContext';
import {
  CreateWorkerPopover,
  type CreateWorkerForm,
  type CreateWorkerPopoverProps,
} from '../../../src/renderer/features/cc-agent/CreateWorkerPopover';
import { OrcaTeamEnableDialog, useOrcaTeamEnableRun } from '../../../src/renderer/features/cc-agent/OrcaTeamEnableDialog';
import { OrcaTeamCardActionsContext } from '../../../src/renderer/features/cc-agent/OrcaTeamEnableChatCard';
import { SystemCard } from '../../../src/renderer/components/chat/SystemCard';
import { ChatInput } from '../../../src/renderer/components/new-chat/ChatInput';
import { useAttachments } from '../../../src/renderer/hooks/useAttachments';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import { makerChatStore } from '../../../src/renderer/lib/makerChatStore';
import { createOrcaEnableRequest } from '../../../src/renderer/features/cc-agent/orcaMemberCreation';
import { orcaTeamEnableRuns, type TeamEnableMember } from '../../../src/renderer/features/cc-agent/orcaTeamEnableRun';
import { createWorkerDraft } from '../../../src/renderer/features/cc-agent/workerFormDraft';
import type { OrcaActiveTeamCreationState, OrcaMemberCreationQueueSnapshot } from '../../../src/renderer/features/cc-agent/orcaMemberCreationQueue';
import { OrcaLeadComposerTeam } from '../../../src/renderer/features/cc-agent/OrcaLeadComposerTeam';
import { useWorkerProjection, useWorkerProjectionOwner } from '../../../src/renderer/features/cc-agent/hooks/workerProjectionStore';
import { OrcaWorkerPanel } from '../../../src/renderer/features/cc-agent/OrcaWorkerPanel';
import { isOrcaTeamModeEnabled } from '../../../src/renderer/features/cc-agent/orcaTeamMode';
import type { WorkerTeamCanvas, WorkerTeamDraft } from '../../../src/renderer/features/cc-agent/workerTeamDraft';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES } from '../../../src/shared/orca-worker-project';
import { startNewTaskTeam } from '../../../src/renderer/features/cc-agent/startNewTaskTeam';
import { type NewTaskTeamDraft, readNewTaskTeamDraft } from '../../../src/renderer/features/cc-agent/newTaskTeamDraft';
import {
  beginProvidersRefresh,
  commitProvidersSnapshot,
} from '../../../src/renderer/lib/providersSnapshotStore';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  setWorkerPermissionModePreference,
  readWorkerCreationPrefs,
  workerModelSelectionScope,
  workerPermissionOverride,
  writeWorkerCreationPrefs,
} from '../../../src/renderer/state/workerCreationPrefs';
import type {
  WorkerProjectContext,
  WorkerProjectInfo,
} from '../../../src/shared/orca-worker-project';

const provider: ProviderView = {
  id: 'fixture-codex',
  name: 'Fixture',
  source: 'user',
  connected: true,
  remoteInvocationEnabled: true,
  agents: ['codex'],
  auth: { method: 'none' },
  routing: { codex: {} },
  models: {
    codex: [
      {
        id: 'fixture-model',
        name: 'Fixture Model',
        contextWindow: 200000,
        efforts: ['low', 'high'],
        defaultEffort: 'high',
      },
    ],
  },
} as ProviderView;

const lead: WorkerProjectInfo = {
  directory: '/projects/cindy',
  baseRepo: '/projects/cindy',
  branch: 'main',
  headState: 'branch',
  exists: true,
  dirty: false,
  isWorktree: false,
};
const projects = ['cindy', 'design-system'].map((name) => ({
  path: `/projects/${name}`,
  name,
  description: `/projects/${name}`,
  missing: false,
}));

const buddies = [
  { id: 'buddy-planner', name: '日程助手', description: '', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet', status: 'active' },
  { id: 'buddy-writer', name: '写作伙伴', description: '', avatar: 'cindy://avatar/preset/dash', avatarColor: 'teal', status: 'active' },
];

let submitted: CreateWorkerForm | null = null;
let submittedTeam: readonly { form: CreateWorkerForm }[] = [];
const appendWrites: Array<{ label: string; workerPermissionMode?: string; initialTask?: string }> = [];
const teamWorkers: Array<{ id: string; sessionId: string; teamId: string; leadSessionId: string; label: string; status: 'idle' }> = [];
const firstReceipt = Promise.withResolvers<void>();
const newTaskDeviceDirectory = Promise.withResolvers<{ devices: DeviceLinkDeviceView[] }>();
const addTeamWorker = (label: string) => {
  const workerId = `worker-${label}`;
  const workerSessionId = `session-${label}`;
  teamWorkers.push({ id: workerId, sessionId: workerSessionId, teamId: 'fixture-team', leadSessionId: 'fixture-lead', label, status: 'idle' });
  return { workerId, workerSessionId, dispatched: false };
};
const remoteRoleCalls: Array<{ channel: string; args: unknown[] }> = [];
const remoteRoles = {
  roles: [
    { role: 'researcher', task: 'Read the changelog', permission: 'auto' },
    { role: 'reviewer' },
    { role: 'developer' },
  ],
};
Object.assign(window, {
  collabStart: {
    submitted: () => submitted,
    submittedTeam: () => submittedTeam,
    appendWrites: () => [...appendWrites],
    remoteRoleCalls: () => remoteRoleCalls,
    releaseTeamFirst: () => firstReceipt.resolve(),
    teamMembers: () => teamWorkers.map(({ label }) => label),
  },
});

function TeamChat({ viewId }: { viewId: string }) {
  const snapshot = useSyncExternalStore(
    listener => makerChatStore.subscribe('fixture-lead', listener),
    () => makerChatStore.getSnapshot('fixture-lead'),
  );
  return <OrcaTeamCardActionsContext.Provider value={{ viewId }}>
    <div className="mx-auto w-full max-w-[760px] px-5 pt-8">
      {snapshot.messages.map(row => row.systemCardType && (
        <SystemCard key={row.clientId} cardType={row.systemCardType} data={row.systemCardData} sessionId="fixture-lead" />
      ))}
    </div>
  </OrcaTeamCardActionsContext.Provider>;
}

function makeV5ComparisonRun(scenario: string, viewId: string, translate: (key: string) => string) {
  const leadSessionId = 'fixture-lead';
  const singleDevice = scenario === 'single-progress';
  const longTitle = scenario === 'v5-new-progress-long-title';
  const newTask = scenario === 'v5-new-progress' || longTitle;
  const summary = scenario === 'v5-summary';
  const motion = scenario === 'progress-motion' || scenario === 'progress-motion-reduced';
  const title = longTitle
    ? '临时测试：先梳理团队收藏的使用流程，再列出交付前要核对的事项，以及每个成员应该等待的分派和各自负责的后续工作。'
    : newTask || summary ? '梳理团队收藏流程' : '发布前检查';
  const samples = [
    { id: 'dev', name: '开发', role: 'developer', model: 'GPT-6.2-Sol', agent: 'codex', deviceId: null, deviceName: 'MacBook Pro', effort: 'high' },
    { id: 'review', name: '审查', role: 'reviewer', model: 'Sonnet 4.6', agent: 'claude-code', deviceId: null, deviceName: 'MacBook Pro', effort: 'medium' },
    { id: 'win', name: '开发 2', role: 'developer', model: 'GPT-6.2-Sol', agent: 'codex', deviceId: 'win', deviceName: 'Windows 工作站', effort: 'high' },
    { id: 'writer', name: '写作伙伴', role: 'writer', model: '', agent: 'codex', deviceId: 'linux', deviceName: 'Linux 构建机', effort: '' },
  ] as const;
  const lineup = singleDevice
    ? [samples[0], { ...samples[0], id: 'test', name: '测试', role: 'tester' } as const, samples[1]]
    : motion
    ? samples.map(sample => sample.id === 'writer'
      ? { ...sample, deviceId: 'win', deviceName: 'Windows 工作站' } as const
      : sample)
    : samples;
  const draft: WorkerTeamDraft = {
    customRoles: [], pinnedDevices: [],
    members: lineup.map(({ id, role, model, agent, deviceId, effort }) => ({
      id,
      values: {
        ...createWorkerDraft(false), agent, model, effort, selectedRole: role, executionDeviceId: deviceId,
        selectedBotKey: id === 'writer' ? `${deviceId}:buddy-writer` : null,
        ...(id === 'dev' ? { project: { worktreeChecked: true, sourceBranch: 'feat/orca-team-favorites' } } : {}),
        ...(id === 'win' ? { remoteDirMode: 'path', remoteDir: 'C:/projects/cindy-desktop' } : {}),
      },
    })),
  };
  const members: TeamEnableMember[] = lineup.map(({ id, name, role, model, agent, deviceId, deviceName }) => ({
    id, displayName: name, modelLabel: model,
    form: {
      role, agent, providerId: null, model, initialTask: '', executionDeviceName: deviceName,
      ...(id === 'win' && summary ? { worktree: { sourceBranch: 'feat/orca-team-favorites' } }
        : deviceId ? { executionDeviceId: deviceId } : {}),
      ...(id === 'writer' ? { botId: 'buddy-writer' } : {}),
    },
  }));
  const canvas: WorkerTeamCanvas = {
    lead: { name: title, agent: 'codex', modelLabel: 'GPT-6.2-Sol', computer: { name: 'MacBook Pro', platform: 'darwin', isCurrent: true } },
    devices: singleDevice ? [] : [
      { deviceId: 'win', name: 'Windows 工作站', platform: 'win32', protocol: 'agent-net', online: true, supported: true },
      ...(!motion ? [{ deviceId: 'linux', name: 'Linux 构建机', platform: 'linux', protocol: 'device-link', online: true, supported: true } as const] : []),
    ],
    members: Object.fromEntries(lineup.map(({ id, name, model }) => [id, {
      name, model, followsCompanionModel: id === 'writer',
      ...(id === 'writer' ? { avatar: { name, avatarColor: 'teal' } } : {}),
    }])),
  };
  if (motion) {
    const workers: OrcaActiveTeamCreationState['workers'][number][] = [];
    const showCreation = async ({ form, label }: { form: CreateWorkerForm; label: string }) => {
      const index = members.findIndex(member => member.form.role === form.role
        && member.form.executionDeviceId === form.executionDeviceId);
      const duration = [1250, 1250, 2500, 3750][index];
      await new Promise(resolve => setTimeout(resolve, duration));
      const workerId = `worker-${members[index].id}`;
      const workerSessionId = `task-${members[index].id}`;
      workers.push({ workerId, sessionId: workerSessionId, label, status: 'idle' });
      return { status: 'created', leadSessionId, label, workerId, workerSessionId, dispatched: false } as const;
    };
    const run = orcaTeamEnableRuns.start({
      translate,
      leadSessionId, members,
      readActiveTeamState: async () => ({ teamId: workers.length ? 'motion-team' : null, workers, hardLimit: 8 }),
      enableFirst: showCreation, append: showCreation,
    }, draft, () => {}, { canvas, leadTitle: title, viewId });
    if (!run) throw new Error('Could not open the motion comparison run');
    return title;
  }
  const pausedFixture = Promise.withResolvers<null>();
  const run = orcaTeamEnableRuns.start({
    translate,
    leadSessionId, members, readActiveTeamState: () => pausedFixture.promise,
    enableFirst: forbid('v5 fixture enable'), append: forbid('v5 fixture append'),
  }, draft, () => {}, { canvas, leadTitle: title, viewId: newTask ? undefined : viewId });
  if (!run) throw new Error('Could not open the v5 comparison run');
  const states = singleDevice ? ['created', 'creating', 'pending'] as const
    : summary ? ['created', 'created', 'not-created', 'created'] as const
    : newTask ? ['created', 'creating', 'creating', 'pending'] as const
    : ['created', 'pending', 'creating', 'created'] as const;
  const snapshot: OrcaMemberCreationQueueSnapshot = {
    status: summary ? 'finished' : 'running', leadSessionId, reconciliation: null,
    members: members.map(({ id, form }, index) => {
      const status = states[index];
      const label = form.role;
      if (status === 'created') return {
        id, label, progress: { status, leadSessionId, label, workerId: `worker-${id}`, workerSessionId: `task-${id}`, dispatched: false },
      };
      if (status === 'not-created') return {
        id, label, progress: { status, leadSessionId, error: {
          code: 'OTHER', cause: new Error(`[INVALID_PARAMS] ${ORCA_WORKER_PROJECT_REJECTION_MESSAGES.sourceBranchMissing}`),
        } },
      };
      return { id, label, progress: { status } };
    }),
  };
  Object.assign(run.queue, { getSnapshot: () => snapshot, canRetry: (id: string) => summary && id === 'win' });
  if (newTask) {
    orcaTeamEnableRuns.presentNewTaskRun(leadSessionId, viewId);
    orcaTeamEnableRuns.captureLeadInputAcceptance(leadSessionId)?.();
  }
  if (summary) orcaTeamEnableRuns.background(viewId);
  return title;
}

function V5ComparisonFixture({ scenario }: { scenario: string }) {
  const { t } = useTranslation();
  const viewId = 'v5-comparison';
  const motion = scenario === 'progress-motion' || scenario === 'progress-motion-reduced';
  const [title, setTitle] = useState(() => motion ? '' : makeV5ComparisonRun(scenario, viewId, t));
  const [enableFirst] = useState(createOrcaEnableRequest);
  const isSummary = scenario === 'v5-summary';
  return <div className="min-h-screen">
    {motion && !title ? (
      <div className="grid min-h-screen place-items-center">
        <button type="button" data-ui-page-control className="rounded-lg border border-[var(--border-default)] px-4 py-2"
          onClick={() => setTitle(makeV5ComparisonRun(scenario, viewId, t))}>开始创建团队</button>
      </div>
    ) : <span data-ui-page-control className="absolute size-px" />}
    {isSummary && <div className="mx-auto grid w-full max-w-[880px] gap-3 px-5 pt-16">
      <h1 className="text-16 font-semibold">{title}</h1>
      <p className="ml-auto max-w-[85%] rounded-xl bg-[var(--surface-chip)] px-4 py-2 text-14">先梳理团队收藏的使用流程，再列出最容易出错的三个场景，分给开发和审查去做。</p>
      <TeamChat viewId={viewId} />
      <p className="px-5 text-14">好的，我先看收藏的数据结构和入口，再把三个场景分给开发和审查。</p>
    </div>}
    <OrcaTeamEnableDialog viewId={viewId} leadSessionId="fixture-lead" leadName={title} taskTitle={title}
      eligible={false} open={false} onClose={() => {}} onCreate={forbid('v5 fixture single Worker')}
      title={t('orca.createWorker.enableCollabTitle')}
      enableFirst={enableFirst} onFirstCreated={() => {}} />
  </div>;
}

function NewTaskTeamFixture() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [team, setTeam] = useState<NewTaskTeamDraft>();
  const [sent, setSent] = useState(false);
  const [enableFirst] = useState(createOrcaEnableRequest);
  const draftKey = 'fixture-new-task';
  const attachments = useAttachments(draftKey);
  const viewId = 'fixture-new-task-view';
  const leadSessionId = 'fixture-lead';
  const leadModel = { agent: 'codex' as const, model: 'fixture-model' };
  const title = t('orca.createWorker.enableCollabTitle');

  return <>
    <main className="mx-auto flex h-screen max-w-[900px] flex-col justify-center gap-4 p-8">
      {sent ? <TeamChat viewId={viewId} /> : <>
        <button type="button" data-ui-page-control onClick={() => setOpen(true)}>{title}</button>
        <ChatInput
          attachmentState={attachments}
          initialWorkingDir={lead.directory}
          runtimeAgentKind="codex"
          vendorKey="codex"
          initialModel={leadModel.model}
          initialProviderId={provider.id}
          initialPermissionMode="bypassPermissions"
          showFolderPicker={false}
          disableAutofocus
          draftTeam={team && {
            label: t('orca.newTaskTeam.teamCount', { count: team.members.length }),
            membersLabel: t('orca.newTaskTeam.members', {
              names: Object.values(team.canvas?.members ?? {}).map(member => member.name).join('、'),
            }),
            sendLabel: t('orca.newTaskTeam.sendAndEnable'),
            onEdit: () => setOpen(true),
          }}
          onSend={async (message) => {
            if (!team) return false;
            const first = startNewTaskTeam(leadSessionId, team, message);
            orcaTeamEnableRuns.presentNewTaskRun(leadSessionId, viewId);
            newTaskDeviceDirectory.resolve({ devices: [{
              deviceId: 'fixture-self', name: 'MacBook Pro', isSelf: true, platform: 'darwin',
              online: true, busy: false, remoteControlEnabled: true, controlEnabled: true,
              appVersion: null, lastSeenAt: null,
            }] });
            setSent(true);
            const created = await first;
            if (created) orcaTeamEnableRuns.captureLeadInputAcceptance(leadSessionId)?.();
            return !!created;
          }}
        />
      </>}
    </main>
    <CreateWorkerPopover
      open={open}
      onClose={() => setOpen(false)}
      onCreate={forbid('create one Worker')}
      title={title}
      leadModel={leadModel}
      teamEnable={{
        leadName: t('ccAgent.common.newSession'),
        newTask: { draftKey, onCancel: () => setTeam(undefined) },
        editDraft: team?.draft,
        onSubmit: (members, draft, canvas) => {
          const next = readNewTaskTeamDraft({ version: 1, members, draft, canvas });
          if (!next) return false;
          setTeam(next);
          setOpen(false);
          return true;
        },
      }}
    />
    <OrcaTeamEnableDialog viewId={viewId} leadSessionId={leadSessionId} leadName={t('ccAgent.common.newSession')}
      eligible={false} open={false} onClose={() => {}} onCreate={forbid('create one Worker')}
      title={title} leadModel={leadModel} enableFirst={enableFirst} onFirstCreated={() => {}} />
  </>;
}

const appendExistingWorkers = ['developer', 'researcher'].map((role, index) => ({
  id: `existing-${role}`, sessionId: `task-existing-${role}`, teamId: 'fixture-current-team', leadSessionId: 'fixture-lead',
  role: index === 0 ? role : '调研', label: role, status: 'idle' as const, focused: index === 0,
  session: { agentKind: 'codex', model: 'fixture-model', providerId: 'fixture-codex' },
  ...(index === 1 ? { executionDevice: {
    deviceId: 'studio', remoteSessionId: 'studio-researcher', deviceName: 'Mac Studio',
    reachable: true, workingDir: '/projects/design-system',
  } } : {}),
}));
const appendFavorite: OrcaSavedTeam = {
  id: 'fixture-release-team',
  name: '交付前检查',
  createdAt: 100,
  revision: 1,
  members: ['developer', 'tester'].map(role => ({
    role, agent: 'codex' as const, model: 'fixture-model', effort: 'high',
    providerId: 'fixture-codex', followsWorkerPermissionDefault: true as const,
  })),
};

function LeadComposerTeamFixture({ sidebarOpen }: { sidebarOpen: boolean }) {
  const leadSessionId = 'fixture-lead';
  useWorkerProjectionOwner(leadSessionId);
  const roster = useWorkerProjection(leadSessionId);
  const attachments = useAttachments(leadSessionId);
  return (
    <main data-testid="fixture-lead-composer" className="flex h-screen flex-row bg-content-area">
      <section className="flex min-w-0 flex-1 flex-col justify-between">
        <h1 className="px-6 pt-5 text-base font-medium">发布前检查</h1>
        <div className="mx-auto w-full max-w-[900px] px-6 pb-6">
          <ChatInput
            attachmentState={attachments}
            initialWorkingDir={lead.directory}
            runtimeAgentKind="codex"
            vendorKey="codex"
            initialModel="fixture-model"
            initialProviderId={provider.id}
            showFolderPicker={false}
            disableAutofocus
            onSend={forbid('send from Lead composer')}
            leadTeamEntry={<OrcaLeadComposerTeam
              leadSessionId={leadSessionId}
              leadTitle="发布前检查"
              deviceId={null}
              roster={roster}
              leadModel={{ agent: 'codex', model: 'fixture-model', providerId: provider.id }}
              leadPermissionMode="auto"
            />}
          />
        </div>
      </section>
      {sidebarOpen && <aside data-testid="fixture-collaboration-sidebar" className="w-[360px] border-l border-border">
        <AppendTeamFixture control={false} />
      </aside>}
    </main>
  );
}

function AppendTeamFixture({ control = true }: { control?: boolean }) {
  return <div data-ui-page-control={control || undefined}>
    <OrcaWorkerPanel leadSessionId="fixture-lead" leadTaskTitle="发布前检查"
      deviceId={null} agentDeviceId={null} viewVisible
      leadModel={{ agent: 'codex', model: 'fixture-model', providerId: 'fixture-codex' }}
      leadPermissionMode="auto" />
  </div>;
}

function Fixture({ scenario }: { scenario: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(scenario !== 'team-enable');
  const [enableFirst] = useState(createOrcaEnableRequest);
  const viewId = 'fixture-lead-view';
  const { blockingRun } = useOrcaTeamEnableRun('fixture-lead', viewId);
  const addWorker = scenario === 'add-worker';
  const newTaskTeam = scenario === 'new-task-worker-project';
  const remote = scenario === 'remote' || scenario === 'permission-remote-window-unavailable';
  const props: CreateWorkerPopoverProps = {
    leadSessionId: scenario === 'draft' || newTaskTeam ? undefined : 'fixture-lead',
    ...(remote ? { deviceId: 'studio' } : {}),
    open,
    onClose: () => setOpen(false),
    onCreate: form => {
      submitted = form;
      setOpen(false);
    },
    ...(addWorker ? {} : {
      title: t('orca.createWorker.enableCollabTitle'),
      description: t('orca.createWorker.enableCollabDescription'),
      submitLabel: t('orca.createWorker.enableCollabSubmit'),
      requireWorkerPermissionModeSupport: true,
    }),
    sshRemote: scenario === 'ssh-favorite',
    executionDevicesEnabled: !remote && scenario !== 'ssh-favorite',
    teamEnable: newTaskTeam ? {
      leadName: 'Cindy',
      newTask: {
        leadProject: { workingDir: lead.directory, worktreePath: '/projects/cindy/.cindy-worktrees/lead', projects },
      },
      onSubmit: (members) => {
        submittedTeam = members;
        setOpen(false);
        return true;
      },
    } : undefined,
  };
  return (
    <>
    <button type="button" data-ui-page-control onClick={() => blockingRun ? orcaTeamEnableRuns.view(blockingRun, viewId) : setOpen(true)}>
      Reopen
    </button>
    {scenario === 'team-enable' && <TeamChat viewId={viewId} />}
    {addWorker || scenario === 'draft' || newTaskTeam
      ? <CreateWorkerPopover {...props} />
      : <OrcaTeamEnableDialog {...props} viewId={viewId}
          favoritesContext={scenario === 'ssh-favorite'
            ? { leadSessionId: 'fixture-lead', leadIsOnCurrentComputer: true, sshRemote: true }
            : undefined}
          eligible={!remote} leadName="Cindy" enableFirst={enableFirst} onFirstCreated={() => {}} />}
    </>
  );
}

const capabilities = {
  availableModels: (provider.models.codex ?? []).map((model) => ({
    ...model,
    displayName: model.name,
  })),
  effortLevels: [{ id: 'low', displayName: 'Low' }, { id: 'high', displayName: 'High' }],
  hasFastMode: false,
  supportsOrcaWorkerPermissionMode: true,
  permissionModes: [
    { id: 'auto', displayName: 'Auto' },
    { id: 'bypassPermissions', displayName: 'Full access' },
  ],
};

void mountPage({
  route: '/',
  host: (ctx) => {
    const workerNames = ctx.case === 'worker-role-names';
    const teamEntry = ctx.page === 'orca-team-enable' || workerNames;
    const draftProjects = ctx.page === 'orca-new-task-worker-project';
    const newTask = ctx.case === 'new-task' || ctx.case === 'new-task-cancel';
    const appendEntry = workerNames || (teamEntry && ctx.case.startsWith('append-'));
    if (appendEntry && (!ctx.case.startsWith('append-composer') || ctx.case === 'append-composer-open')) {
      const url = new URL(window.location.href);
      url.searchParams.set('sidebarWindow', '1');
      window.history.replaceState(null, '', url);
    }
    if ((teamEntry || draftProjects) && !crypto.randomUUID) {
      Object.defineProperty(crypto, 'randomUUID', { value: () => {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      } });
    }
    const appendWorkers = workerNames ? [{
      ...appendExistingWorkers[0],
      label: 'developer-2',
      executionDevice: {
        deviceId: 'studio', remoteSessionId: 'studio-developer', deviceName: 'Mac Studio',
        reachable: false, workingDir: '/projects/cindy',
      },
    }, appendExistingWorkers[1]] : appendExistingWorkers.map(member =>
      ctx.case === 'append-composer-archive' && member.executionDevice
        ? { ...member, worktreeBranch: 'cindy/fixture-researcher' }
        : member);
    const pausedAppend = Promise.withResolvers<void>();
    let rollbackAt: string | undefined;
    let rejectReviewer = teamEntry && (ctx.case === 'partial' || ctx.case.startsWith('append-partial'));
    let rejectDeveloper = ctx.case === 'append-permission-retry';
    const permissionDefault = ctx.case === 'permission-default' || ctx.case === 'permission-default-unavailable';
    const remoteWindowUnavailable = ctx.case === 'permission-remote-window-unavailable';
    if (permissionDefault || remoteWindowUnavailable || ctx.case === 'reopen-draft' || newTask || appendEntry || ctx.case === 'ssh-favorite') {
      setDataOwnerGeneration('fixture-owner');
    }
    const owner = getDataOwnerGeneration();
    if (permissionDefault) localStorage.setItem('workerCreationPrefs', JSON.stringify({ workerPermissionMode: 'auto' }));
    const favorite = ctx.case === 'ssh-favorite' ? {
      ...appendFavorite,
      members: appendFavorite.members.map(member => member.role === 'developer'
        ? { ...member, agentDeviceId: 'share:studio' } : member),
    } : appendFavorite;
    const savedUnavailable = ctx.case === 'saved-unavailable';
    commitProvidersSnapshot(beginProvidersRefresh(), {
      dataOwnerId: owner.dataOwnerId,
      ownerGeneration: owner.generation,
      providers: savedUnavailable
        ? [{ ...provider, id: 'fixture-saved', name: 'Saved source', connected: false }, provider]
        : [provider],
      providerOrder: [],
    });
    const selected: WorkerProjectInfo =
      ctx.case === 'missing-project'
        ? { ...lead, directory: '/projects/gone', baseRepo: null, branch: null, exists: false }
        : lead;
    return {
      ...(appendEntry || ctx.case === 'ssh-favorite' ? { orcaSavedTeams: {
        get: async () => ({ ok: true, snapshot: { revision: 1, favorites: [favorite], legacyImport: null }, canImport: false }),
        apply: forbid('save an append plan'),
        onChanged: subscription('savedTeams'),
      } } : {}),
      workerPrefsOwnerScopeKey: () => '0123456789abcdef0123',
      workerPermissionPreference: async (request?: { kind: 'reset'; confirmedFullAccess: boolean }) => {
        if (request?.kind === 'reset') {
          if (appendEntry) throw new Error('Append must not reset Worker permission preferences');
          if (ctx.case === 'permission-default-unavailable') throw new Error('[PRECONDITION_FAILED] Worker preferences window is not ready');
          if (!request.confirmedFullAccess) throw new Error('Full access confirmation required');
          setWorkerPermissionModePreference(null, owner.dataOwnerId);
        }
        return { defaultMode: appendEntry ? 'auto' : 'bypassPermissions', override: workerPermissionOverride(readWorkerCreationPrefs(), owner.dataOwnerId) };
      },
      ...(draftProjects ? {
        fsBrowse: { statPath: async (directory: string) => ({ kind: 'dir' as const, resolvedPath: directory }) },
        worktreeDetectCwd: async ({ cwd }: { cwd: string }) => ({
          isGitRepo: true, isInsideWorktree: cwd.includes('.cindy-worktrees'),
          repoRoot: cwd, currentBranch: cwd.includes('.cindy-worktrees') ? 'lead-preview' : 'main',
        }),
      } : {}),
      maker: {
        ...(draftProjects ? { plugins: { getState: async () => ({ effectiveEnabled: true }) } } : {}),
        getCapabilities: async () => newTask || appendEntry
          ? { ...capabilities, supportsOrcaWorkerProject: true, supportsOrcaWorkerDialogue: true }
          : capabilities,
        listAvailableAgents: async () => ['codex'],
        getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
        onProvidersChanged: subscription('providers'),
        onDesktopCommandTriggered: subscription('command'),
        onSessionCredentialSwitchApplied: subscription('credentialApplied'),
        onSessionCredentialSwitchFailed: subscription('credentialFailed'),
        onPiPackagesChanged: subscription('packages'),
        listAgentSkills: async () => ({ success: true, skills: [] }),
        getSessionAgentSwitchIntent: async () => null,
        getPluginWriteAccessRecovery: async () => ({ available: false }),
        send: forbid('maker.send'),
        enableOrca: teamEntry
          ? async (_lead: string, options: { label: string }) => {
              if (ctx.case === 'first-rollback') throw new Error('[ORCA_ENABLE_ROLLED_BACK] First Worker rolled back');
              await firstReceipt.promise;
              if (ctx.case === 'local-rollback' && !rollbackAt) {
                rollbackAt = new Date().toISOString();
                throw new Error('[INTERNAL] Failed to create first member');
              }
              return addTeamWorker(options.label);
            }
          : forbid('maker.enableOrca'),
      },
      ...(workerNames || newTask || ctx.case.startsWith('append-composer') ? { voiceInput: {
        getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('darwin'), playInteractionSound: false } }),
        onDataChanged: subscription('voice'),
        onEvent: subscription('voiceSession'),
        getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
        onGlobalShortcutTrigger: subscription('shortcut'),
      } } : {}),
      ghosts: { listSync: () => ({ ghosts: [] }), onChanged: subscription('ghosts') },
      deviceLink: {
        ...(newTask ? {
          getState: async () => ({ linkStatus: 'online' }),
          listDevices: () => newTaskDeviceDirectory.promise,
        } : {}),
        ...(draftProjects ? {
          listDevices: async () => ({ devices: [{
            deviceId: 'studio', name: 'Mac Studio', platform: 'darwin', online: true, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
          }] }),
        } : {}),
        onControlTargetChanged: subscription('controlTarget'),
        onRemotePush: subscription('remotePush'),
        onPeerLinkReset: subscription('peerReset'),
        onStatusChanged: subscription('status'),
        onPresenceChanged: subscription('presence'),
        invoke: async (_device: string, channel: string, args: unknown[] = []) => {
          if (remoteWindowUnavailable && channel === 'maker:worker-permission-preference') {
            if (args.length) throw new Error('[PRECONDITION_FAILED] worker-prefs-window-unavailable');
            return { defaultMode: 'auto', override: 'bypassPermissions' };
          }
          if (draftProjects && channel === 'local-db:recent-workdirs:list') {
            return [{ path: '/srv/projects/graphics', exists: true, lastUsedAt: '2026-07-01T00:00:00Z' }];
          }
          if (draftProjects && channel === 'fs:list-dir') {
            return { resolvedPath: '/srv/projects', parent: '/srv', entries: [{ name: 'graphics', path: '/srv/projects/graphics', kind: 'dir' }] };
          }
          if (draftProjects && channel === 'fs:stat-path') {
            return { kind: 'dir', resolvedPath: (args[0] as { path: string }).path };
          }
          if (channel === 'maker:worker-roles:get') return remoteRoles;
          if (channel === 'maker:worker-roles:apply') {
            remoteRoleCalls.push({ channel, args });
            return { ok: true };
          }
          if (channel === 'maker:provider:list') return { providers: [provider] };
          if (channel === 'maker:get-capabilities') return capabilities;
          if (channel === 'maker:list-available-agents') return ['codex'];
          if (channel === 'maker:model-catalog:read') return { locations: [] };
          throw new Error(`Unexpected remote read: ${channel}`);
        },
      },
      localDb: {
        ...(teamEntry ? { sessions: {
          list: async () => [],
          ...(ctx.case === 'local-rollback' ? {
            get: async () => ({ id: 'fixture-lead', status: 'active', orcaRole: null }),
          } : {}),
        } } : {}),
        ...(ctx.case === 'buddies' ? {
          bots: { list: async () => buddies },
        } : {}),
        orcaWorkflows: {
          ...(teamEntry || draftProjects ? {
            listWorkersByLeads: async () => ({ 'fixture-lead': appendEntry ? appendWorkers : teamWorkers }),
            getCollaborationSettings: async () => appendEntry ? { workerHardLimit: ['append-composer-limit', 'append-composer-archive'].includes(ctx.case) ? 2 : ctx.case === 'append-hard-limit' ? 3 : 6, workerSoftLimit: 4 } : { workerHardLimit: 5, workerSoftLimit: 3 },
            getByLeadSession: async () => rollbackAt ? {
              id: 'rolled-back', leadSessionId: 'fixture-lead', status: 'failed', createdAt: rollbackAt, completedAt: rollbackAt,
              localWorkerCleanupConfirmed: true,
            } : null,
            archiveWorker: async (_leadSessionId: string, workerId: string) => {
              const index = appendWorkers.findIndex(member => member.id === workerId);
              if (index === -1) throw new Error('Fixture worker not found');
              appendWorkers.splice(index, 1);
            },
            createWorker: async ({ label, role, workerPermissionMode, initialTask }: { label: string; role: string; workerPermissionMode?: string; initialTask?: string }) => {
              if (appendEntry) {
                appendWrites.push({ label, workerPermissionMode, initialTask });
                if (ctx.case === 'append-creating') await pausedAppend.promise;
                if (role === 'developer' && rejectDeveloper) {
                  rejectDeveloper = false;
                  throw new Error(`[INVALID_PARAMS] ${ORCA_WORKER_PROJECT_REJECTION_MESSAGES.sourceBranchMissing}`);
                }
                if (label === 'reviewer' && rejectReviewer) {
                  rejectReviewer = false;
                  throw new Error(`[INVALID_PARAMS] ${ORCA_WORKER_PROJECT_REJECTION_MESSAGES.sourceBranchMissing}`);
                }
                const workerId = `worker-${label}`;
                const workerSessionId = `session-${label}`;
                appendWorkers.push({
                  id: workerId, sessionId: workerSessionId, teamId: 'fixture-current-team', leadSessionId: 'fixture-lead',
                  role, label, status: 'idle', focused: false,
                  session: { agentKind: 'codex', model: 'fixture-model', providerId: 'fixture-codex' },
                });
                return { workerId, workerSessionId, dispatched: false };
              }
              if (label === 'reviewer' && rejectReviewer) {
                rejectReviewer = false;
                throw new Error('[NO_PROVIDER_FOR_AGENT] Missing model source');
              }
              return addTeamWorker(label);
            },
          } : {}),
          listExecutionDevices: async () => ({
            devices:
              ctx.case === 'draft'
                ? []
                : [{ deviceId: 'studio', name: 'Mac Studio', platform: 'darwin', supported: true }],
          }),
          projectContext: async (
            _id: string,
            directory?: string,
          ): Promise<WorkerProjectContext | WorkerProjectInfo> =>
            directory
              ? { ...lead, directory, baseRepo: directory }
              : {
                  recordedDirectory: lead.directory,
                  inherited: selected,
                  selected,
                  dialogue: false,
                  projects,
                },
        },
      },
      getNewMakerWorktreeBranchPreference: async () => null,
      worktreeListBranches: async () => ({ branches: draftProjects ? ['main', 'feature-worker'] : ['main'] }),
    };
  },
  render: (ctx) => {
    if (ctx.case === 'worker-role-names') {
      return <div data-fixture-team-mode={String(isOrcaTeamModeEnabled())}>
        <LeadComposerTeamFixture sidebarOpen />
      </div>;
    }
    if (ctx.page === 'orca-team-enable' && ctx.case.startsWith('append-composer')) {
      return <LeadComposerTeamFixture sidebarOpen={ctx.case === 'append-composer-open'} />;
    }
    if (ctx.page === 'orca-team-enable' && ctx.case.startsWith('append-')) return <AppendTeamFixture />;
    if (ctx.page === 'orca-team-enable' && ['progress-motion', 'progress-motion-reduced', 'single-progress', 'v5-progress', 'v5-new-progress', 'v5-new-progress-long-title', 'v5-summary'].includes(ctx.case)) {
      return (
        <AppearanceMotionContext.Provider value={ctx.case === 'progress-motion-reduced'}>
          <V5ComparisonFixture scenario={ctx.case} />
        </AppearanceMotionContext.Provider>
      );
    }
    if (ctx.case === 'saved-unavailable') {
      const scope = workerModelSelectionScope(getDataOwnerGeneration().dataOwnerId, 'local');
      writeWorkerCreationPrefs({
        ...DEFAULT_WORKER_CREATION_PREFS,
        modelSelectionByHost: {
          [scope]: {
            agent: 'codex', agentDeviceId: null, model: 'fixture-model',
            providerId: 'fixture-saved', effort: 'high', fast: false,
          },
        },
      });
    }
    const draftScenario = ctx.page === 'orca-new-task-worker-project' ? 'new-task-worker-project' : ctx.case;
    return ctx.page === 'orca-team-enable' && (ctx.case === 'new-task' || ctx.case === 'new-task-cancel')
      ? <NewTaskTeamFixture />
      : <Fixture scenario={ctx.page === 'orca-team-enable' && ctx.case !== 'ssh-favorite' ? 'team-enable' : draftScenario} />;
  },
});
