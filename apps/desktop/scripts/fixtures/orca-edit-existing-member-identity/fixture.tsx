import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { mountPage } from '../../ui-page/harness';
import { WorkerTeamView } from '../../../src/renderer/features/cc-agent/WorkerTeamView';
import { EditWorkerPopover } from '../../../src/renderer/features/cc-agent/EditWorkerPopover';
import { WorkerListToolbar } from '../../../src/renderer/features/cc-agent/RolePillDropdown';
import { createWorkerDraft } from '../../../src/renderer/features/cc-agent/workerFormDraft';
import type { WorkerTeamDraft, WorkerTeamExistingMember } from '../../../src/renderer/features/cc-agent/workerTeamDraft';
import type { WorkerInfo } from '../../../src/renderer/features/cc-agent/hooks/useWorkers';
import type { WorkerRuntimeAccess } from '../../../src/renderer/features/cc-agent/useExistingWorkerRuntime';

const member: WorkerTeamExistingMember = {
  id: 'demo-dev', name: '开发 5', identity: { workerId: 'demo-dev', role: 'developer', label: 'developer-5' },
  executionDeviceId: null, status: 'running', agent: 'codex', modelId: 'nova-3-pro',
  effort: 'high', permissionMode: 'auto', projectLabel: '界面示例', projectPath: '/demo/layout',
  worktreeBranch: 'layout-demo',
};
const remote: WorkerTeamExistingMember = {
  ...member, id: 'demo-review', name: '审查', identity: { workerId: 'demo-review', role: 'reviewer', label: 'reviewer' },
  executionDeviceId: 'demo-remote', status: 'idle', worktreeBranch: 'layout-review',
};

const runtimeAccess: WorkerRuntimeAccess = {
  key: 'fixture', observe: () => {},
  async run(_member, _active, writing, operation) {
    if (writing) throw new Error('Read-only fixture');
    return operation({ sessionId: 'demo-task', deviceId: null, crossDevice: false },
      { id: 'fixture', leadSessionId: 'lead', leadDeviceId: null, localDeviceId: 'here' },
      () => {}, async () => { throw new Error('Unexpected write'); });
  },
};

function Canvas({ readOnly, pending }: { readOnly: boolean; pending: boolean }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<WorkerTeamDraft>({
    members: readOnly ? [] : [{ id: 'pending', values: { ...createWorkerDraft(false), selectedRole: 'tester', initialTask: '核对新版首页' } }],
    pinnedDevices: [], customRoles: [],
  });
  return <WorkerTeamView
    open title={t('orca.teamView.appendTitle')} onClose={() => {}} existingTeamId="fixture"
    lead={{ name: '新版官网改版', computer: { name: '我的 MacBook Pro', isCurrent: true } }}
    draft={draft} onDraftChange={setDraft} existingMembers={readOnly ? [remote] : [member, remote]}
    existingMemberRuntime={pending ? runtimeAccess : undefined}
    onArchiveExistingMember={() => {}} onSaveExistingMember={readOnly ? undefined : async () => true}
    devices={[{ deviceId: 'demo-remote', name: '旧版演示电脑', online: true, supported: false, platform: 'linux' }]}
    roles={['developer', 'reviewer', 'tester']} companions={[]} limits={{ activeCount: readOnly ? 1 : 2, softLimit: 6, hardLimit: 8 }}
    restoreMember={() => createWorkerDraft(false)} changeRole={values => values}
    validateMember={() => true} modelLabel={() => 'Nova 3 Pro'} Editor={({ member: draftMember }) =>
      <textarea aria-label="初始任务" value={draftMember.values.initialTask} readOnly />}
    onSubmit={() => {}} />;
}

const worker: WorkerInfo = {
  workerId: 'demo-dev', sessionId: 'demo-task', role: 'developer', label: 'developer-5', status: 'running',
  agent: 'codex', model: 'nova-3-pro', effort: 'high', focused: false, idleSince: null,
};

function Toolbar() {
  const [restoreFocus, setRestoreFocus] = useState<(() => void) | undefined>();
  return <main className="min-h-screen bg-content-area p-6 text-foreground">
    <div className="flex w-full max-w-[480px] items-center rounded-lg border border-[var(--border-default)] p-2">
      <WorkerListToolbar worker={worker} workers={[worker]} selectedWorkerId={worker.workerId} activeWorkerCount={1}
        softLimit={6} hardLimit={8} onOpenCreate={() => {}} onSwitchFocus={() => {}} onArchiveWorker={() => {}}
        onEditWorker={(_, restore) => setRestoreFocus(() => restore)} />
    </div>
    <EditWorkerPopover open={!!restoreFocus} worker={worker} restoreFocus={restoreFocus}
      onClose={() => setRestoreFocus(undefined)} onSave={async () => true} />
  </main>;
}

const orcaWorkflows = { projectLabel: async () => ({ name: '界面示例', path: '/demo/layout' }) };

void mountPage({
  host: ({ case: scene }) => scene !== 'pending-model' ? { localDb: { orcaWorkflows } } : {
    localDb: {
      orcaWorkflows,
      sessions: { get: async () => ({
        id: 'demo-task', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead', workingDir: member.projectPath,
        agentKind: 'codex', model: member.modelId, effort: 'high', permissionMode: 'auto',
        runtimePending: { generation: 2, source: 'agent', profile: {
          agentKind: 'codex', model: 'nova-3-mini', providerId: null, effort: 'low', fastMode: false,
        } },
      }) },
    },
    modelGroups: { getSessionBinding: async () => null },
    maker: {
      getSessionAgentSwitchIntent: async () => ({ targetAgentKind: 'codex', model: 'nova-4', providerId: null, effort: 'high' }),
      getCapabilities: async () => ({
        availableModels: [{ id: 'nova-4', displayName: 'Nova 4', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' }],
        effortLevels: [{ id: 'high', displayName: 'High' }], hasFastMode: false, permissionModes: [{ id: 'auto', displayName: 'Auto' }],
      }),
    },
  },
  render: ({ case: scene }) => scene === 'pencil' ? <Toolbar /> : <Canvas readOnly={scene === 'read-only'} pending={scene === 'pending-model'} />,
});
