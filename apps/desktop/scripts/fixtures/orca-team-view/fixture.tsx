import { useCallback, useRef, useState, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { OrcaSavedTeam, OrcaSavedTeamsMutation } from '@cindy/maker-shared/orca-saved-teams';
import type { ProviderView } from '@cindy/model-providers';
import { ctx, mountPage, forbid, subscription, type UiPageContext } from '../../ui-page/harness';
import { Button } from '../../../src/renderer/components/ui/button';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { beginProvidersRefresh, commitProvidersSnapshot } from '../../../src/renderer/lib/providersSnapshotStore';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  workerModelSelectionScope,
  type WorkerRolePrefs,
} from '../../../src/renderer/state/workerCreationPrefs';
import { WorkerTeamView } from '../../../src/renderer/features/cc-agent/WorkerTeamView';
import { WorkerTeamMemberFields, type WorkerTeamEditorProps } from '../../../src/renderer/features/cc-agent/WorkerTeamMemberFields';
import type { SelectableCompanion } from '../../../src/renderer/features/cc-agent/WorkerFormFields';
import { useWorkerProjectSelection } from '../../../src/renderer/features/cc-agent/WorkerProjectField';
import {
  buildWorkerRequest,
  canCreateWorker,
  createWorkerDraft,
  EMPTY_WORKER_PROJECT_DRAFT,
  restoreWorkerDraft,
  workerUsesCompanionDefaults,
  type CreateWorkerForm,
  type WorkerDraftValues,
  type WorkerMemberDraft,
  type WorkerProjectDraft,
} from '../../../src/renderer/features/cc-agent/workerFormDraft';
import {
  workerTeamMemberDraft,
  type WorkerTeamDevice,
  type WorkerTeamDraft,
  type WorkerTeamMemberSeed,
} from '../../../src/renderer/features/cc-agent/workerTeamDraft';
import { taskAfterTemplateChange } from '../../../src/renderer/features/cc-agent/workerTemplates';
import type { WorkerProjectContext, WorkerProjectInfo } from '../../../src/shared/orca-worker-project';

const providerId = 'fixture-codex';
const favoriteDirectory = '/projects/design-system/packages/ui';
let favoriteRepository = '/projects/design-system';
const models = [
  { id: 'fixture-model', name: 'Fixture Model', contextWindow: 200000, efforts: ['low', 'high'], defaultEffort: 'high' },
  { id: 'fixture-fast', name: 'Fixture Fast', contextWindow: 120000, efforts: ['low', 'high'], defaultEffort: 'low' },
  { id: 'fixture-buddy', name: 'Fixture Buddy', contextWindow: 120000, efforts: ['low', 'high'], defaultEffort: 'low' },
  { id: 'fixture-long', name: 'Fixture Model With An Unusually Long Name For A Narrow Settings Panel', contextWindow: 200000, efforts: ['low', 'high'], defaultEffort: 'high' },
];
const modelById = new Map(models.map((model) => [model.id, model]));
const provider = {
  id: providerId,
  name: 'Fixture',
  source: 'user',
  connected: true,
  remoteInvocationEnabled: true,
  agents: ['codex'],
  auth: { method: 'none' },
  routing: { codex: {} },
  models: { codex: models },
} as ProviderView;
const leadProject: WorkerProjectInfo = {
  directory: '/projects/cindy',
  baseRepo: '/projects/cindy',
  branch: 'main',
  headState: 'branch',
  exists: true,
  dirty: false,
  isWorktree: false,
};
const leadDialogue: WorkerProjectInfo = {
  ...leadProject,
  directory: '/dialogues/631c3bed-a97a-4cdf-81bd-a519e06a1cda',
  baseRepo: null,
  branch: null,
  headState: undefined,
};
const projects = ['cindy', 'design-system'].map((name) => ({
  path: `/projects/${name}`, name, description: `/projects/${name}`, missing: false,
}));
const remoteDevices: readonly WorkerTeamDevice[] = [
  { deviceId: 'mini', name: 'Mac mini', platform: 'darwin', online: true, supported: true, protocol: 'agent-net', supportsCompanionWorker: true },
  { deviceId: 'studio', name: 'Mac Studio', platform: 'darwin', online: true, supported: true, protocol: 'device-link' },
  { deviceId: 'laptop', name: 'MacBook Air', platform: 'darwin', online: true, supported: true },
  { deviceId: 'office', name: '办公室主机', platform: 'win32', online: true, supported: false },
  { deviceId: 'spare', name: '备用电脑', platform: 'darwin', online: false, supported: true },
];
const moreDevices: readonly WorkerTeamDevice[] = ['Linux 服务器', '公司 iMac', 'Windows 测试机', '构建服务器'].map((name, index) => ({
  deviceId: `extra-${index}`, name, platform: null, online: true, supported: true,
}));
const localBuddy: Extract<SelectableCompanion, { kind: 'local' }> = {
  key: 'local:planner', kind: 'local', id: 'planner', name: '日程助手', description: '整理日程和会议安排。',
  deviceId: null, deviceName: null, supported: true,
  bot: {
    id: 'planner', name: '日程助手', description: '整理日程和会议安排。', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet',
    status: 'active', capabilities: { harness: 'codex', model: 'fixture-buddy', providerId, effort: 'low' },
  } as Extract<SelectableCompanion, { kind: 'local' }>['bot'],
};
const extraCompanions = Array.from({ length: 14 }, (_, index) => {
  const id = `department-${index + 1}`;
  const name = `Abteilungsübergreifende Planungsassistenz ${index + 1}`;
  return { ...localBuddy, key: `local:${id}`, id, name, bot: { ...localBuddy.bot, id, name } };
});
const roleChoices = ['developer', 'reviewer', 'tester', 'researcher'];

function fixtureDevices(scenario: string): readonly WorkerTeamDevice[] {
  if (scenario === 'route-effort' || scenario === 'lead-dialogue-local' || scenario === 'local-only' || scenario === 'many-companions' || scenario === 'favorites-local' || scenario === 'favorites-actions') return [];
  return scenario === 'many' || scenario === 'limit' || scenario === 'tall-canvas' ? [...remoteDevices, ...moreDevices] : remoteDevices;
}

function restoreMember(seed: WorkerTeamMemberSeed): WorkerDraftValues {
  const owner = getDataOwnerGeneration();
  const scope = workerModelSelectionScope(owner.dataOwnerId, 'local');
  const roles: WorkerRolePrefs = {
    recentRoles: roleChoices,
    removedBuiltinRoles: [],
    memory: {
      reviewer: {
        modelSelectionByHost: { [scope]: {
          agent: 'codex', agentDeviceId: null, model: 'fixture-fast', providerId, effort: 'low', fast: false,
        } },
      },
    },
  };
  const values = restoreWorkerDraft({
    stored: DEFAULT_WORKER_CREATION_PREFS,
    roles,
    prefsFromHost: true,
    role: seed.kind === 'worker' ? seed.role : undefined,
  }, {
    leadLocation: null,
    leadModel: { agent: 'codex', model: 'fixture-model', providerId, effort: 'high' },
    canUseLeadModelGroup: false,
    pluginEnginesAllowed: false,
    modelSelectionScope: scope,
    dataOwnerId: owner.dataOwnerId,
    leadDefaultsFullAccess: false,
    companionLaunchContext: null,
    defaultTaskFor: (role) => role === 'tester' ? '检查本轮改动并汇报结果。' : '',
  });
  return { ...createWorkerDraft(false), ...values.values };
}

let submitted: readonly WorkerMemberDraft[] | null = null;
let requests: readonly CreateWorkerForm[] | null = null;
let setFixtureRemoteAvailable: ((available: boolean) => void) | undefined;
Object.assign(window, { orcaTeamView: {
  submitted: () => submitted,
  requests: () => requests,
  moveFavoriteProject: () => { favoriteRepository = favoriteDirectory; },
  setRemoteAvailable: (value: boolean) => setFixtureRemoteAvailable?.(value),
} });

const existingLocalMembers = [
  { id: 'current-review', name: '审查', executionDeviceId: null, agent: 'codex' as const, modelId: 'Fixture Fast' },
  { id: 'current-test', name: '测试', executionDeviceId: null, agent: 'codex' as const, modelId: 'Fixture Model' },
];

function Fixture({ scenario }: { scenario: string }) {
  const { t } = useTranslation();
  const single = scenario.startsWith('single-');
  const [remoteAvailable, setRemoteAvailable] = useState(false);
  setFixtureRemoteAvailable = setRemoteAvailable;
  const devices = single ? remoteAvailable ? remoteDevices.slice(0, 1) : [] : fixtureDevices(scenario);
  const companions = scenario === 'many-companions' ? extraCompanions : [localBuddy];
  const getCompanion = (values: WorkerDraftValues) => companions.find(({ key }) => key === values.selectedBotKey) ?? null;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<WorkerTeamDraft>(() => {
    const base = [{ role: 'reviewer', executionDeviceId: null }];
    const multi = [
      { role: 'developer', executionDeviceId: null },
      { role: 'tester', executionDeviceId: 'mini' },
      { role: 'reviewer', executionDeviceId: 'studio' },
    ];
    const large = [...multi, ...moreDevices.map(({ deviceId }, index) => ({ role: roleChoices[index], executionDeviceId: deviceId }))];
    const tall = [
      ...multi.slice(0, 2),
      { role: 'reviewer', executionDeviceId: null },
      { role: 'tester', executionDeviceId: null },
      { role: 'developer', executionDeviceId: 'laptop' },
    ];
    const local = multi.map((seed) => ({ ...seed, executionDeviceId: null }));
    const seeds = single ? (scenario === 'single-empty' || scenario === 'single-details') ? [] : scenario === 'single-seven'
      ? [...local, ...local, local[0]] : scenario === 'single-append' ? local.slice(0, 2).map((seed, index) => ({ ...seed, role: index === 0 ? 'developer' : 'researcher' })) : local
      : scenario === 'member-permissions' ? multi : scenario === 'tall-canvas' ? tall : scenario === 'many' ? large
      : scenario === 'limit' ? [...large, { role: 'tester', executionDeviceId: null }]
        : scenario === 'multiple-computers' || scenario === 'selected' || scenario === 'narrow' || scenario === 'v5-canvas' ? multi
          : scenario === 'local-only' ? multi.map((seed) => ({ ...seed, executionDeviceId: null }))
            : scenario === 'invalid' ? [...base, { role: 'developer', executionDeviceId: 'mini' }]
              : scenario === 'v5-add' ? [] : base;
    return {
      members: seeds.map((seed, index) => ({
        id: `fixture-${index}`,
        values: {
          ...workerTeamMemberDraft({ kind: 'worker', ...seed }, restoreMember),
          ...(scenario === 'route-effort' ? { modelGroup: 'src:fixture-route', routeTaskEffort: 'low' } : {}),
          ...(scenario === 'invalid' && index === 1 ? { model: 'missing-model' } : {}),
          ...(scenario === 'selected' && index === 0 ? { model: 'fixture-long' } : {}),
          ...(scenario === 'member-permissions' ? {
            permissionChosen: index < 2,
            selectedWorkerPermissionMode: index === 1 ? 'auto' as const : 'bypassPermissions' as const,
            ...(index === 2 ? { selectedRole: '审查与发布验收协作专员' } : {}),
          } : {}),
        },
      })),
      pinnedDevices: scenario === 'tall-canvas' ? ['studio'] : [],
      customRoles: [],
    };
  });

  function applyRole(previous: WorkerDraftValues, role: string): WorkerDraftValues {
    const executionDeviceId = previous.executionDeviceId;
    const next = workerTeamMemberDraft({ kind: 'worker', role, executionDeviceId }, restoreMember);
    const previousRole = previous.selectedRole ?? previous.customRole;
    const previousTask = restoreMember({ kind: 'worker', role: previousRole, executionDeviceId }).initialTask;
    return {
      ...previous,
      ...next,
      initialTask: taskAfterTemplateChange(previous.initialTask, previousTask, next.initialTask),
      project: previous.project,
      remoteDirMode: previous.remoteDirMode,
      remoteDir: previous.remoteDir,
    };
  }

  return (
    <>
      <div className="flex h-screen items-center justify-center bg-[var(--surface)]">
        <Button data-ui-page-control data-testid="open-team-planner" onClick={() => setOpen(true)}>{t('orca.createWorker.enableCollabTitle')}</Button>
      </div>
      <WorkerTeamView
        onOpenLimitSettings={() => {}}
        open={open}
        onClose={() => setOpen(false)}
        lead={{
          name: 'Cindy 桌面客户端',
          agent: 'codex',
          modelLabel: 'Fixture Model',
          computer: scenario.startsWith('v5-')
            ? { name: 'MacBook Pro', platform: 'darwin', isCurrent: true }
            : undefined,
        }}
        autoOpenAddMember={scenario === 'v5-add' || scenario === 'single-empty'}
        existingMembers={scenario === 'single-append' ? existingLocalMembers.map((member) => ({
          ...member,
          projectLabel: t('orca.teamView.followLeadProject'),
        })) : scenario === 'route-effort' ? [{
          ...existingLocalMembers[0], modelGroupRouteName: 'Fixture Route', effort: 'high',
        }] : undefined}
        title={scenario === 'single-append' ? t('orca.teamView.appendTitle') : undefined}
        draft={draft}
        onDraftChange={setDraft}
        devices={devices}
        roles={roleChoices}
        companions={companions}
        limits={{ activeCount: scenario === 'invalid' ? 6 : 0, softLimit: scenario === 'single-details' ? 2 : 5, hardLimit: 8 }}
        favoritesContext={single || scenario === 'v5-add' || scenario.startsWith('favorites-')
          ? { leadSessionId: 'fixture-lead', leadIsOnCurrentComputer: true, capabilities }
          : undefined}
        submitLabel={scenario === 'single-append' ? t('orca.teamView.appendMembers', { count: draft.members.length }) : undefined}
        submitHint={scenario === 'single-details' ? t('orca.newTaskTeam.createTogether') : undefined}
        restoreMember={restoreMember}
        changeRole={applyRole}
        validateMember={(values) => {
          const companion = getCompanion(values);
          return canCreateWorker(values, {
            role: companion?.name.slice(0, 32) ?? values.selectedRole ?? values.customRole,
            companion,
            companionLaunch: false,
            companionHasContext: false,
            projectReady: true,
            executionDevice: devices.find(({ deviceId }) => deviceId === values.executionDeviceId) ?? null,
            executionDeviceUnavailable: false,
            remoteDirMode: values.remoteDirMode,
            permissionSupported: true,
            pluginEngineAvailable: false,
            agentLocationUnsendable: false,
            customModelGroup: false,
            customModelGroupAvailable: false,
            modelAvailable: modelById.has(values.model),
          });
        }}
        modelLabel={(values) => modelById.get(values.model)?.name}
        memberPermission={single || scenario === 'member-permissions' ? (id) => {
          const values = draft.members.find((member) => member.id === id)?.values;
          return values && {
            mode: values.permissionChosen ? values.selectedWorkerPermissionMode : 'bypassPermissions',
            followingDefault: !values.permissionChosen,
          };
        } : undefined}
        memberStatus={scenario === 'member-permissions' ? new Map([['fixture-2', t('orca.teamProgress.status.created')]]) : undefined}
        Editor={FixtureEditor}
        onSubmit={(members) => {
          submitted = members;
          requests = members.map(({ values }) => {
            const companion = getCompanion(values);
            return buildWorkerRequest(values, {
              role: companion?.name.slice(0, 32) ?? values.selectedRole ?? values.customRole,
              botId: companion?.id,
              submittedTask: values.initialTask,
              followingPermission: !values.permissionChosen,
              executionDevice: devices.find(({ deviceId }) => deviceId === values.executionDeviceId) ?? null,
              remoteDirMode: values.remoteDirMode,
              agentLocationSelectable: false,
              activePluginEngine: null,
              attachedSourceRoute: null,
              usingCompanionDefaults: workerUsesCompanionDefaults(values, companion),
              submitProviderId: values.providerSource,
              submitEffort: values.effort,
              currentModelSupportsFast: false,
            });
          });
        }}
      />
    </>
  );
}

function FixtureEditor({ member, onChange, voiceRef, settlingVoice, singleDevice, companionChoices }: WorkerTeamEditorProps) {
  const { t } = useTranslation();
  const values = member.values;
  const local = values.executionDeviceId === null;
  const devices = ctx.case.startsWith('single-') ? singleDevice ? [] : remoteDevices.slice(0, 1) : fixtureDevices(ctx.case);
  const currentOnChange = useRef(onChange);
  currentOnChange.current = onChange;
  const setProject = useCallback((next: SetStateAction<WorkerProjectDraft>) => {
    currentOnChange.current((current) => ({
      ...current, project: typeof next === 'function' ? next(current.project) : next,
    }));
  }, []);
  const project = useWorkerProjectSelection(true, 'fixture-lead', local, {
    active: local,
    draft: { value: values.project, onChange: setProject },
  });
  const patch = (next: Partial<WorkerDraftValues>) => onChange((current) => ({ ...current, ...next }));
  const chooseDirectory = async () => {
    const result = await window.electronAPI.showOpenDirectoryDialog();
    if (!result.canceled && result.path) patch({ remoteDir: result.path, remoteDirMode: 'path' });
  };
  return <WorkerTeamMemberFields
    member={member}
    onChange={onChange}
    voiceRef={voiceRef}
    settlingVoice={settlingVoice}
    identity={{
      eligibleCompanions: companionChoices ?? [],
      selectedCompanionKey: values.selectedBotKey,
      selectCompanion: (companion) => patch({ selectedBotKey: companion?.key ?? null }),
    }}
    permission={{
      effectivePermission: values.selectedWorkerPermissionMode,
      resettingPermission: false,
      permissionState: null,
      followingPermission: !values.permissionChosen,
      restoreDefaultPermission: async () => {},
      updateWorkerPermissionMode: (mode) => patch({ selectedWorkerPermissionMode: mode, permissionChosen: true }),
      vendorKey: 'codex',
      supportsWorkerPermissionModeSelection: true,
      pluginEngineModes: undefined,
    }}
    model={{
      savedModelUnavailable: !modelById.has(values.model),
      selector: {
        id: 'team-member-model',
        remoteAgent: undefined,
        modelId: values.model,
        effort: values.effort,
        onModelChange: (model) => patch({ model }),
        onEffortChange: (effort) => patch({ effort }),
        vendorKey: 'codex',
        currentProviderId: values.providerSource,
        onProviderChange: (providerSource, model) => patch({ providerSource, model: model ?? values.model }),
        unifiedAgents: ['codex'],
        onUnifiedSelect: (selection) => patch({
          agent: selection.engine === 'cc' ? 'claude-code' : selection.engine,
          model: selection.modelId,
          providerSource: selection.providerId,
          effort: selection.effort ?? '',
          fast: selection.fast,
          modelSelectionChosen: true,
          restoredModelSelection: false,
        }),
        popoverSide: 'bottom',
      },
    }}
    moreSettings={{
      project: local ? { selection: project, disabled: false, dialogueAllowed: true } : null,
      execution: devices.some(device => device.online && device.supported) && !values.selectedBotKey ? {
        devices: devices.filter((device) => device.online),
        leadComputerLabel: t('orca.createWorker.thisComputer'),
        deviceLabel: (item) => item.name,
        canReadDevice: (id) => devices.some(({ deviceId, online }) => deviceId === id && online),
        selectedId: values.executionDeviceId,
        onSelect: (executionDeviceId) => patch({
          executionDeviceId,
          agentDeviceId: null,
          remoteDirMode: 'dialogue',
          remoteDir: '',
          project: EMPTY_WORKER_PROJECT_DRAFT,
        }),
        dirMode: values.remoteDirMode,
        executionRunsHere: false,
        allowDirectoryPath: true,
        onDirModeChange: (remoteDirMode) => patch({ remoteDirMode }),
        dir: values.remoteDir,
        onPickDirectory: () => void chooseDirectory(),
        onSelectProject: (remoteDir) => patch({ remoteDir, remoteDirMode: remoteDir ? 'path' : 'dialogue' }),
        projects: { projects: [], status: 'idle', loading: false },
        dirInvalid: values.remoteDirMode === 'path' && !values.remoteDir,
      } : null,
    }}
  />;
}

const capabilities = {
  availableModels: models.map((model) => ({ ...model, displayName: model.name })),
  effortLevels: ['low', 'high'],
  hasFastMode: false,
  supportsOrcaWorkerPermissionMode: true,
  supportsOrcaWorkerProject: true,
  supportsOrcaWorkerDialogue: true,
  permissionModes: [
    { id: 'auto', displayName: 'Auto' },
    { id: 'bypassPermissions', displayName: 'Full access' },
  ],
};

function fixtureFavorites(scenario: string) {
  if (scenario !== 'v5-add' && !scenario.startsWith('favorites-') && !scenario.startsWith('single-')) return {};
  let favorites: OrcaSavedTeam[] = [];
  let revision = 0;
  const snapshot = () => ({ revision, favorites, legacyImport: { importedCount: 0 } });
  return { orcaSavedTeams: {
    get: async () => scenario === 'favorites-storage-unavailable'
      ? { ok: false, reason: 'storage-unavailable' } : { ok: true, snapshot: snapshot(), canImport: false },
    apply: async (_owner: unknown, operation: OrcaSavedTeamsMutation) => {
      if (operation.kind === 'add') {
        const id = 'fixture-release-review-' + ++revision;
        favorites = [{ id, createdAt: 100, name: operation.name, members: operation.members, revision }, ...favorites];
        return { ok: true, snapshot: snapshot(), valueId: id };
      }
      if (operation.kind === 'rename') {
        revision++;
        favorites = favorites.map(team => team.id === operation.id ? { ...team, revision, name: operation.name } : team);
        return { ok: true, snapshot: snapshot(), valueId: operation.id };
      }
      if (operation.kind === 'delete') {
        const team = favorites.find(({ id }) => id === operation.id);
        if (!team) return { ok: false, reason: 'not-found' };
        if (team.revision !== operation.expectedRevision) return { ok: false, reason: 'conflict' };
        revision++;
        favorites = favorites.filter(({ id }) => id !== operation.id);
        return { ok: true, snapshot: snapshot() };
      }
      return { ok: false, reason: 'invalid-input' };
    },
    onChanged: () => () => {},
  } };
}

void mountPage({
  route: '/',
  host: (_ctx: UiPageContext) => ({
    ...fixtureFavorites(_ctx.case),
    workerPrefsOwnerScopeKey: () => '0123456789abcdef0123',
    maker: {
      getCapabilities: async () => capabilities,
      listAvailableAgents: async () => ['codex'],
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      onProvidersChanged: subscription('providers'),
      send: forbid('maker.send'),
      enableOrca: forbid('maker.enableOrca'),
    },
    localDb: {
      orcaWorkflows: {
        projectContext: async (_id: string, directory?: string): Promise<WorkerProjectContext | WorkerProjectInfo> =>
          directory ? { ...leadProject, directory, baseRepo: directory === favoriteDirectory ? favoriteRepository : directory }
            : _ctx.case.startsWith('lead-dialogue') ? {
              recordedDirectory: leadDialogue.directory, inherited: leadDialogue, selected: leadDialogue, dialogue: true,
              projects: [{ path: leadDialogue.directory, name: '631c3bed-a97a-4cdf-81bd-a519e06a1cda', description: leadDialogue.directory, missing: false }, ...projects],
            } : { recordedDirectory: leadProject.directory, inherited: leadProject, selected: leadProject, dialogue: false, projects },
      },
    },
    getNewMakerWorktreeBranchPreference: async () => null,
    worktreeListBranches: async () => ({ branches: [
      'main',
      _ctx.case === 'selected' ? 'feature/team-settings-with-a-long-worktree-source-and-no-word-breaks' : 'feature/team',
    ] }),
    showOpenDirectoryDialog: async () => ({ canceled: false, path: _ctx.case === 'favorites-local' ? favoriteDirectory : '/projects/design-system' }),
  }),
  render: (ctx) => {
    if (ctx.case.startsWith('favorites-') || ctx.case.startsWith('single-')) setDataOwnerGeneration('fixture-favorites');
    const owner = getDataOwnerGeneration();
    commitProvidersSnapshot(beginProvidersRefresh(), {
      dataOwnerId: owner.dataOwnerId,
      ownerGeneration: owner.generation,
      providers: [provider],
      providerOrder: [],
    });
    return <Fixture scenario={ctx.case} />;
  },
});
