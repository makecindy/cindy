import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';
import { forbid, mountPage, subscription } from '../../ui-page/harness';
import {
  CreateWorkerPopover,
  type CreateWorkerForm,
  type CreateWorkerPopoverProps,
} from '../../../src/renderer/features/cc-agent/CreateWorkerPopover';
import { OrcaTeamEnableDialog, useOrcaTeamEnableRun } from '../../../src/renderer/features/cc-agent/OrcaTeamEnableDialog';
import { OrcaTeamProgressViewContext } from '../../../src/renderer/features/cc-agent/OrcaTeamEnableChatCard';
import { SystemCard } from '../../../src/renderer/components/chat/SystemCard';
import { makerChatStore } from '../../../src/renderer/lib/makerChatStore';
import { createOrcaEnableRequest } from '../../../src/renderer/features/cc-agent/orcaMemberCreation';
import { orcaTeamEnableRuns } from '../../../src/renderer/features/cc-agent/orcaTeamEnableRun';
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
const teamWorkers: Array<{ id: string; sessionId: string; teamId: string; leadSessionId: string; label: string; status: 'idle' }> = [];
const firstReceipt = Promise.withResolvers<void>();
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
  return <OrcaTeamProgressViewContext.Provider value={viewId}>
    <div className="mx-auto w-full max-w-[760px] px-5 pt-8">
      {snapshot.messages.map(row => row.systemCardType && (
        <SystemCard key={row.clientId} cardType={row.systemCardType} data={row.systemCardData} sessionId="fixture-lead" />
      ))}
    </div>
  </OrcaTeamProgressViewContext.Provider>;
}

function Fixture({ scenario }: { scenario: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(scenario !== 'team-enable');
  const [enableFirst] = useState(createOrcaEnableRequest);
  const viewId = 'fixture-lead-view';
  const { run } = useOrcaTeamEnableRun('fixture-lead', viewId);
  const addWorker = scenario === 'add-worker';
  const remote = scenario === 'remote' || scenario === 'permission-remote-window-unavailable';
  const props: CreateWorkerPopoverProps = {
    leadSessionId: scenario === 'draft' ? undefined : 'fixture-lead',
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
    executionDevicesEnabled: !remote,
  };
  return (
    <>
    <button type="button" data-ui-page-control onClick={() => run ? orcaTeamEnableRuns.view(run, viewId) : setOpen(true)}>
      Reopen
    </button>
    {scenario === 'team-enable' && <TeamChat viewId={viewId} />}
    {addWorker || scenario === 'draft'
      ? <CreateWorkerPopover {...props} />
      : <OrcaTeamEnableDialog {...props} viewId={viewId} eligible={!remote} leadName="Cindy" enableFirst={enableFirst} onFirstCreated={() => {}} />}
    </>
  );
}

const capabilities = {
  availableModels: (provider.models.codex ?? []).map((model) => ({
    ...model,
    displayName: model.name,
  })),
  effortLevels: [],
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
    const teamEntry = ctx.page === 'orca-team-enable';
    if (teamEntry && !crypto.randomUUID) {
      Object.defineProperty(crypto, 'randomUUID', { value: () => {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      } });
    }
    let rejectReviewer = teamEntry && ctx.case === 'partial';
    const permissionDefault = ctx.case === 'permission-default' || ctx.case === 'permission-default-unavailable';
    const remoteWindowUnavailable = ctx.case === 'permission-remote-window-unavailable';
    if (permissionDefault || remoteWindowUnavailable) setDataOwnerGeneration('fixture-owner');
    const owner = getDataOwnerGeneration();
    if (permissionDefault) localStorage.setItem('workerCreationPrefs', JSON.stringify({ workerPermissionMode: 'auto' }));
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
      workerPrefsOwnerScopeKey: () => '0123456789abcdef0123',
      workerPermissionPreference: async (request?: { kind: 'reset'; confirmedFullAccess: boolean }) => {
        if (request?.kind === 'reset') {
          if (ctx.case === 'permission-default-unavailable') throw new Error('[PRECONDITION_FAILED] Worker preferences window is not ready');
          if (!request.confirmedFullAccess) throw new Error('Full access confirmation required');
          setWorkerPermissionModePreference(null, owner.dataOwnerId);
        }
        return { defaultMode: 'bypassPermissions', override: workerPermissionOverride(readWorkerCreationPrefs(), owner.dataOwnerId) };
      },
      maker: {
        getCapabilities: async () => capabilities,
        listAvailableAgents: async () => ['codex'],
        getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
        onProvidersChanged: subscription('providers'),
        send: forbid('maker.send'),
        enableOrca: teamEntry
          ? async (_lead: string, options: { label: string }) => {
              await firstReceipt.promise;
              return addTeamWorker(options.label);
            }
          : forbid('maker.enableOrca'),
      },
      deviceLink: {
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
        ...(teamEntry ? { sessions: { list: async () => [] } } : {}),
        ...(ctx.case === 'buddies' ? { bots: { list: async () => buddies } } : {}),
        orcaWorkflows: {
          ...(teamEntry ? {
            listWorkersByLeads: async () => ({ 'fixture-lead': teamWorkers }),
            getCollaborationSettings: async () => ({ workerHardLimit: 5, workerSoftLimit: 3 }),
            getByLeadSession: async () => null,
            createWorker: async ({ label }: { label: string }) => {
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
      worktreeListBranches: async () => ({ branches: ['main'] }),
    };
  },
  render: (ctx) => {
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
    return <Fixture scenario={ctx.page === 'orca-team-enable' ? 'team-enable' : ctx.case} />;
  },
});
