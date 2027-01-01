import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ctx, mountPage } from '../../ui-page/harness';
import { WorkerTeamView } from '../../../src/renderer/features/cc-agent/WorkerTeamView';
import { EditWorkerPopover } from '../../../src/renderer/features/cc-agent/EditWorkerPopover';
import { WorkerListToolbar } from '../../../src/renderer/features/cc-agent/RolePillDropdown';
import { createWorkerDraft } from '../../../src/renderer/features/cc-agent/workerFormDraft';
import type { WorkerTeamDraft, WorkerTeamExistingMember } from '../../../src/renderer/features/cc-agent/workerTeamDraft';
import type { WorkerInfo } from '../../../src/renderer/features/cc-agent/hooks/useWorkers';
import { ExistingWorkerRuntimeFields, useWorkerRuntimeFields } from '../../../src/renderer/features/cc-agent/ExistingWorkerRuntimeFields';
import { useExistingWorkerRuntime, type WorkerRuntimeAccess } from '../../../src/renderer/features/cc-agent/useExistingWorkerRuntime';
import { changeWorkerRouteTaskEffort, workerRuntimeSelection } from '../../../src/renderer/features/cc-agent/existingWorkerRuntime';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import * as sessionService from '../../../src/renderer/lib/sessionService';
import type { ModelGroupBindSessionRequest, ModelGroupsConfig } from '../../../src/shared/modelGroups';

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

const mixedRouteCase = ctx.case === 'pending-mixed-route';
const runtimeCase = mixedRouteCase || ctx.case === 'pending-model';
const runtimeAccess: WorkerRuntimeAccess = {
  key: 'fixture', observe: () => {},
  async run(_member, _active, writing, operation) {
    if (writing && !mixedRouteCase) throw new Error('Read-only fixture');
    return operation({ sessionId: 'demo-task', deviceId: null, crossDevice: false },
      { id: 'fixture', leadSessionId: 'lead', leadDeviceId: null, localDeviceId: 'here' },
      () => {}, () => sessionService.get('demo-task'));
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

function PendingRoute({ effort, toggleSource }: { effort?: string | null; toggleSource?: boolean }) {
  const [enabled, setEnabled] = useState(true);
  const selection = { type: 'route' as const, id: 'writing' };
  const session = { id: worker.sessionId, agentKind: 'codex', model: 'gpt-4o', effort: 'high', permissionMode: 'auto' } as Session;
  const effective = workerRuntimeSelection(session);
  const binding = { selection, routeName: 'Writing', autoSwitch: true, pendingSwitch: true, isSourceRoute: true, deferredEffort: 'low' };
  const pending = { ...effective, group: selection, effort: binding.deferredEffort, routeTaskEffort: binding.deferredEffort };
  const runtime = effort === undefined ? pending : changeWorkerRouteTaskEffort(pending, effort);
  const groups: ModelGroupsConfig = { routes: [{
    id: selection.id, name: 'GPT-5.4', strategy: 'order', parent: { id: 'pool', name: 'Writing', model: 'gpt-5.4' },
    candidates: [{ agentKind: 'codex', providerId: 'demo', model: 'gpt-5.4', off: !enabled }],
  }] };
  const editor = {
    ...useExistingWorkerRuntime(undefined, member.id), runtime, permission: session.permissionMode,
    loaded: {
      target: { sessionId: session.id, deviceId: null, crossDevice: false },
      read: { session, effective, pending, binding, groupSupport: 'available' as const, intentKnown: true, intentFailed: false },
    },
  };
  const controls = useWorkerRuntimeFields(member, editor);
  return <main className="min-h-screen bg-content-area p-6 text-foreground">
    {toggleSource && <label className="mb-3 flex items-center gap-2 text-13">
      <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />
      Writing · Demo
    </label>}
    <ExistingWorkerRuntimeFields member={member} editor={editor} blocked={false}
      controls={{ ...controls, groups, modelLoading: false, modelEditable: true, permissionEditable: true }} />
  </main>;
}

function PendingCustomRoute() {
  const selection = { type: 'route' as const, id: 'custom-luna' };
  const session = { id: worker.sessionId, agentKind: 'codex', model: 'gpt-4o', effort: 'high', permissionMode: 'auto' } as Session;
  const effective = workerRuntimeSelection(session);
  const binding = { selection, routeName: 'QA Luna 低档路由', autoSwitch: true, pendingSwitch: true, deferredEffort: 'low' };
  const pending = { ...effective, group: selection, effort: binding.deferredEffort, routeTaskEffort: binding.deferredEffort };
  const groups: ModelGroupsConfig = { routes: [{
    id: selection.id, name: 'QA Luna 低档路由', strategy: 'order',
    candidates: [{ agentKind: 'codex', providerId: 'demo', model: 'gpt-5.4' }],
  }] };
  const editor = {
    ...useExistingWorkerRuntime(undefined, member.id), runtime: pending, permission: session.permissionMode,
    loaded: {
      target: { sessionId: session.id, deviceId: null, crossDevice: false },
      read: { session, effective, pending, binding, groupSupport: 'available' as const, intentKnown: true, intentFailed: false },
    },
  };
  const controls = useWorkerRuntimeFields(member, editor);
  return <main className="min-h-screen bg-content-area p-6 text-foreground">
    <ExistingWorkerRuntimeFields member={member} editor={editor} blocked={false}
      controls={{ ...controls, groups, modelLoading: false, modelEditable: true, permissionEditable: true }} />
  </main>;
}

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
const mixedRoute = {
  id: 'mixed', name: 'Writing', strategy: 'order',
  candidates: [
    { agentKind: 'acp', providerId: 'acp-plugin:demo:acp', model: 'plugin-model' },
    { agentKind: 'pi', providerId: 'demo', model: 'gpt-5.4' },
  ],
} satisfies ModelGroupsConfig['routes'][number];
let pendingSelection: ModelGroupBindSessionRequest['selection'] | null = null;

void mountPage({
  host: !runtimeCase ? { localDb: { orcaWorkflows } } : {
    localDb: {
      orcaWorkflows,
      sessions: { get: async () => ({
        id: 'demo-task', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead', workingDir: member.projectPath,
        agentKind: 'codex', model: member.modelId, effort: 'high', permissionMode: 'auto',
        runtimePending: mixedRouteCase ? undefined : { generation: 2, source: 'agent', profile: {
          agentKind: 'codex', model: 'nova-3-mini', providerId: null, effort: 'low', fastMode: false,
        } },
      }) },
    },
    modelGroups: mixedRouteCase ? {
      get: async () => ({ routes: [mixedRoute] }),
      resolve: async () => ({ outcome: 'routed', route: mixedRoute.candidates[0], supportsDeferredSessionSelection: true }),
      bindSession: async ({ selection, deferSelection }: ModelGroupBindSessionRequest) => {
        if (!deferSelection || selection.id !== mixedRoute.id) throw new Error('Expected a deferred mixed route');
        pendingSelection = selection;
        return { deferred: true };
      },
      getSessionBinding: async () => pendingSelection ? {
        selection: pendingSelection, routeName: mixedRoute.name, autoSwitch: true, pendingSwitch: true,
      } : null,
    } : { getSessionBinding: async () => null },
    maker: {
      getSessionAgentSwitchIntent: async () => mixedRouteCase ? null
        : { targetAgentKind: 'codex', model: 'nova-4', providerId: null, effort: 'high' },
      getCapabilities: async () => ({
        availableModels: [{ id: 'nova-4', displayName: 'Nova 4', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' }],
        effortLevels: [{ id: 'high', displayName: 'High' }], hasFastMode: false, permissionModes: [{ id: 'auto', displayName: 'Auto' }],
      }),
    },
  },
  render: ({ case: scene }) => scene === 'pending-route' ? <PendingRoute />
    : scene === 'pending-custom-route' ? <PendingCustomRoute />
    : scene === 'pending-source-toggle' ? <PendingRoute toggleSource />
    : scene === 'pending-effort' ? <PendingRoute effort="high" />
    : scene === 'pending-reset' ? <PendingRoute effort={null} />
    : scene === 'pencil' ? <Toolbar /> : <Canvas readOnly={scene === 'read-only'} pending={runtimeCase} />,
});
