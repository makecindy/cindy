import { useState } from 'react';
import type { Schedule } from '@cindy/maker-scheduler';
import { BuddyModelPanel } from '../../../src/renderer/components/settings/BuddyModelPanel';
import { ScheduleFormDialog } from '../../../src/renderer/features/scheduler/components/ScheduleFormDialog';
import { updateScheduleOnDevice } from '../../../src/renderer/features/scheduler/lib/schedulerTransport';
import { mountPage, subscription, forbid } from '../../ui-page/harness';
import { ModelSelectorContent } from '../../../src/renderer/components/new-chat/ModelSelector';
import { useControlledModelLocations } from '../../../src/renderer/hooks/useControlledModelLocations';
import { usePickerPluginEngines } from '../../../src/renderer/hooks/usePickerPluginEngines';
import { CreateWorkerPopover } from '../../../src/renderer/features/cc-agent/CreateWorkerPopover';
import { useOrcaWorkerSelection } from '../../../src/renderer/features/cc-agent/hooks/useOrcaWorkerSelection';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import type { BotModelRoute } from '../../../src/shared/botModelChain';
import { modelCatalogKey } from '../../../src/shared/controlledModelCatalog';
import { beginProvidersRefresh, commitProvidersSnapshot } from '../../../src/renderer/lib/providersSnapshotStore';
import { getDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import type { ProviderView } from '@cindy/model-providers';
import { MODEL_FAVORITES_GET, MODEL_FAVORITES_APPLY, type RemoteModelFavorite, type ModelFavoriteMutation } from '@cindy/device-link';

const provider = (id: string, name: string, enabled = true): ProviderView => ({
  id, name, source: 'user', connected: true, remoteInvocationEnabled: enabled,
  agents: ['codex'], auth: { method: 'none' }, routing: { codex: {} },
  models: { codex: [{ id: `${id}-model`, name: `${name} Model`, contextWindow: 200000,
    efforts: ['low', 'high'], defaultEffort: 'high' }] },
} as ProviderView);
const catalogs: Record<string, ProviderView[]> = {
  'device-a': [provider('a-open', 'A Open'), provider('a-private', 'A Private', false)],
  'device-b': [provider('b-main', 'B Main'), provider('b-private', 'B Private', false)],
  'share:b-only': [provider('shared', 'Shared')],
};
const favoriteSource = { shareId: 'b-only', memberId: 'b-member', providerId: 'shared', owner: { region: 'global' as const } };
const pluginShareFavoriteSource = {
  shareId: 'b-plugin', memberId: 'lizi-member', providerId: 'acp-plugin:agy:engine', owner: { region: 'global' as const },
};
const hostPluginEngine = {
  key: 'host:engine', providerId: 'acp-plugin:host:engine', ghostId: 'host', harnessId: 'engine', name: 'Host Engine',
  availability: { state: 'available' as const }, models: [{ id: 'host-model', displayName: 'Host Model' }],
  permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
  remoteUse: { supported: true, enabled: true }, defaultModelAllowed: false,
};
const sharedPluginEngine = {
  key: 'agy:engine', providerId: 'acp-plugin:agy:engine', ghostId: 'agy', harnessId: 'engine', name: 'AGY',
  availability: { state: 'available' as const }, models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
  permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
  remoteUse: { supported: true, enabled: true }, defaultModelAllowed: false,
};
const locations = [{ agentDeviceId: 'device-a', name: 'Computer A' },
  { agentDeviceId: 'share:b-only', name: 'B-only share', favoriteSource }];
const pluginShareLocations = [
  ...locations,
  { agentDeviceId: 'share:b-plugin', name: 'Lizi AGY', favoriteSource: pluginShareFavoriteSource },
];
let favorites: RemoteModelFavorite[] = [];
const capabilities = (source: string) => ({ availableModels: (catalogs[source] ?? [])
  .flatMap(p => (p.models.codex ?? []).map(m => ({ ...m, displayName: m.name }))),
  effortLevels: [], hasFastMode: false, supportsOrcaWorkerPermissionMode: true,
  supportsOrcaWorkerAgentDevice: true, permissionModes: [{ id: 'auto', displayName: 'Auto' }] });
const calls: unknown[] = [];
let lastSelection: unknown = null;
let pluginSharePaused = false;
Object.assign(window, { catalogAcceptance: {
  calls, selected: () => lastSelection, favorites: () => favorites,
  pausePluginShare: () => { pluginSharePaused = true; },
} });

function RevokedWorker() {
  const { handleCreateWorker } = useOrcaWorkerSelection({ leadSessionId: 'lead-b', deviceId: 'device-b', viewVisible: true });
  return <><CreateWorkerPopover open deviceId="device-b" catalogHostDeviceId="device-b" leadAgentDeviceId="device-a"
    remoteAgentDevices={[{ deviceId: 'device-a', name: 'Computer A' }]} onCreate={handleCreateWorker}
    onClose={() => {}} /><ToastContainer /></>;
}

function RemoteSessionPluginShare() {
  const sources = useControlledModelLocations('device-b');
  const devices = sources?.map(({ agentDeviceId, name, favoriteSource }) => ({ deviceId: agentDeviceId, name, favoriteSource })) ?? [];
  const pickerPlugins = usePickerPluginEngines({
    enabled: true,
    hostDeviceId: 'device-b',
    rememberedDeviceIds: ['share:b-plugin'],
  });
  const [activePlugin, setActivePlugin] = useState<{ providerId: string; deviceId?: string; modelId: string } | null>({
    providerId: sharedPluginEngine.providerId,
    deviceId: 'share:b-plugin',
    modelId: 'gemini-4-neon',
  });
  return (
    <main className="mx-auto w-full max-w-[720px] p-4" data-testid="remote-session-plugin-share">
      <ModelSelectorContent
        purpose="chat"
        actualRoute
        modelId="gemini-4-neon"
        currentProviderId={sharedPluginEngine.providerId}
        effort="high"
        onModelChange={() => {}}
        onEffortChange={() => {}}
        deviceId="device-b"
        remoteAgent={{
          devices,
          selectedDeviceId: 'share:b-plugin',
          homeDeviceId: 'device-b',
          catalogHostDeviceId: 'device-b',
          homeDeviceName: 'Computer B',
          onRelocate: async (selection) => {
            lastSelection = selection;
            setActivePlugin(null);
            return true;
          },
        }}
        pluginEngines={{
          engines: pickerPlugins.engines,
          active: activePlugin,
          readCatalogue: pickerPlugins.readCatalogue,
          onSelect: (selection) => {
            lastSelection = selection;
            setActivePlugin({
              providerId: selection.providerId,
              ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
              modelId: selection.modelId,
            });
          },
        }}
      />
    </main>
  );
}

function RemoteBuddyPluginShare() {
  const defaultChain: BotModelRoute[] = [{
    harness: 'codex',
    model: 'shared-model',
    providerId: 'shared',
    effort: 'high',
    fastMode: false,
    agentDeviceId: 'share:b-only',
  }];
  const [buddyChain, setBuddyChain] = useState<BotModelRoute[]>([{
    harness: 'codex',
    model: 'b-main-model',
    providerId: 'b-main',
    effort: 'high',
    fastMode: false,
  }]);
  return (
    <main className="min-h-screen bg-[var(--surface)] p-8 text-[var(--text-primary)]">
      <div className="mx-auto max-w-[740px]" data-testid="remote-buddy-plugin-share">
        <BuddyModelPanel
          deviceId="device-b"
          defaultChain={defaultChain}
          onDefaultChange={() => {}}
          buddies={[{
            id: 'cindy-dev',
            name: 'Cindy-Dev',
            avatar: { id: 'cindy-dev', name: 'Cindy-Dev', avatar: '🤖', avatarColor: 'violet' },
            capabilities: { modelChain: buddyChain, modelChainOverride: buddyChain },
          }]}
          onSetBuddy={(_id, chain) => {
            if (!chain) return;
            lastSelection = chain;
            setBuddyChain(chain);
          }}
        />
      </div>
    </main>
  );
}

function RemoteAutomation() {
  const [open, setOpen] = useState(true);
  const [saved, setSaved] = useState<Schedule>({
    id: 'remote', name: '项目日报', prompt: '汇总项目进展', agentKind: 'codex', modelAgentKind: 'codex',
    model: 'b-main-model', providerId: 'b-main', effort: 'high', manual: true, recurring: true,
    cronExpr: '0 9 * * *', timezone: 'Asia/Shanghai', workspaceKind: 'dialogue', useWorktree: false,
    notify: { desktop: false, feishu: false }, status: 'paused', kind: 'cron', source: 'user',
    jobType: 'prompt', createdAt: 1, updatedAt: 1,
  });
  return open ? <><ToastContainer /><ScheduleFormDialog open initial={saved} targetDeviceId="device-b" targetDeviceName="Computer B"
    onOpenChange={setOpen} onSubmit={async (input, _, host) => {
      const patch = await updateScheduleOnDevice(host, saved.id, input);
      setSaved({ ...saved, ...patch, agentDeviceId: patch.agentDeviceId ?? undefined });
    }} /></> : <button data-testid="reopen" onClick={() => setOpen(true)}>重新编辑</button>;
}

function Fixture({ scenario }: { scenario: string }) {
  const local = scenario === 'local';
  const sources = useControlledModelLocations(local ? undefined : 'device-b');
  const devices = sources?.map(({ agentDeviceId, name, favoriteSource }) => ({ deviceId: agentDeviceId, name, favoriteSource })) ?? [];
  const [source, setSource] = useState<string | null>(null);
  const [model, setModel] = useState(local ? 'a-open-model' : 'b-main-model');
  const [providerId, setProviderId] = useState(local ? 'a-open' : 'b-main');
  const [open, setOpen] = useState(true);
  if (scenario === 'worker-revoked') return <RevokedWorker />;
  if (scenario === 'worker') return <CreateWorkerPopover open={open} deviceId="device-b"
    catalogHostDeviceId="device-b" leadAgentDeviceId="share:b-only" remoteAgentDevices={devices}
    onClose={() => setOpen(false)} onCreate={form => { lastSelection = form; setOpen(false); }} />;
  return <main className="mx-auto w-full max-w-[720px] p-4">
    <ModelSelectorContent purpose="chat" modelId={model} currentProviderId={providerId} effort="high"
      onModelChange={setModel} onEffortChange={() => {}} reselectEmitsChange
      deviceId={local ? undefined : modelCatalogKey(source ?? 'device-b', 'device-b')}
      remoteAgent={local ? undefined : { devices, selectedDeviceId: source, homeDeviceId: 'device-b',
        catalogHostDeviceId: 'device-b', homeDeviceName: 'Computer B' }}
      onUnifiedSelect={selection => {
        lastSelection = selection;
        setSource(selection.agentDevice?.deviceId ?? null);
        setModel(selection.modelId); setProviderId(selection.providerId);
      }} />
  </main>;
}

void mountPage({ route: '/', host: ctx => {
  let waitingForAuthorization = ctx.case === 'shared-catalog-recovery';
  if (waitingForAuthorization) {
    window.addEventListener('fixture:authorized', () => { waitingForAuthorization = false; }, { once: true });
  }
  const owner = getDataOwnerGeneration();
  commitProvidersSnapshot(beginProvidersRefresh(), { dataOwnerId: owner.dataOwnerId,
    ownerGeneration: owner.generation, providers: catalogs['device-a'], providerOrder: [] });
  return {
    feishuBot: { getState: async () => ({ status: 'disconnected' }), onStatusChange: subscription('feishu'),
      onRegistrationStatus: subscription('registration') },
    wecomGroupNotification: { getState: async () => ({ enabled: false }) },
    localDb: { projectAliases: { list: async () => [], onChanged: subscription('aliases') },
      orcaWorkflows: { listWorkersByLead: async () => [], onOrcaWorkerChanged: subscription('workers') } },
    ghosts: { listControlPointCandidates: async () => [], onChanged: subscription('plugins') },
    modelGroups: { get: async () => ({ routes: [] }) },
    maker: { getCapabilities: async () => capabilities('device-a'), listAvailableAgents: async () => ['codex'],
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      onProvidersChanged: subscription('providers'), send: forbid('maker.send') },
    deviceLink: { onControlTargetChanged: subscription('controlTarget'),
      onRemotePush: subscription('remotePush'), onPeerLinkReset: subscription('peerReset'),
      onStatusChanged: subscription('status'), onPresenceChanged: subscription('presence'),
      invoke: async (host: string, channel: string, args: unknown[] = []) => {
        calls.push({ host, channel, args });
        if (host !== 'device-b') throw new Error('Catalog must be read through B');
        if (ctx.case === 'automation' || ctx.case === 'automation-plugin-share') {
          if (channel === 'maker:schedule:update') {
            lastSelection = JSON.parse(JSON.stringify(args[1]));
            return lastSelection;
          }
          if (channel === 'maker:list-plugin-engines') {
            return ctx.case === 'automation-plugin-share' ? [hostPluginEngine] : [];
          }
          if (channel === 'maker:schedule:webhook-receiver') return 'cloud';
        }
        if (ctx.case === 'worker-revoked' && channel === 'maker:worker:create') {
          throw new Error('[DEVICE_LINK_ACCESS_REVOKED] The model computer has revoked access from the task computer.');
        }
        let source = host;
        let includeSharedGroupStatus = false;
        if (channel === 'maker:model-catalog:read') {
          const request = args[0] as { op: string; agentDeviceId: string; channel: string; args?: Array<{ includeSharedGroupStatus?: boolean }> };
          if (request.op === 'locations') {
            if (ctx.case === 'automation-plugin-share' || ctx.case === 'buddy-plugin-share' || ctx.case === 'session-plugin-share') {
              return { locations: pluginSharePaused ? locations : pluginShareLocations };
            }
            return { locations: ctx.case === 'revoked'
              ? locations.filter(source => source.agentDeviceId !== 'device-a') : locations };
          }
          source = request.agentDeviceId; channel = request.channel;
          includeSharedGroupStatus = request.args?.[0]?.includeSharedGroupStatus === true;
        }
        if (channel === 'maker:list-plugin-engines') {
          if (source === 'share:b-plugin' && pluginSharePaused) throw new Error('[REMOTE_AGENT_SHARE_PAUSED] paused');
          if (source === 'share:b-plugin' && (ctx.case === 'automation-plugin-share' || ctx.case === 'buddy-plugin-share' || ctx.case === 'session-plugin-share')) {
            return [sharedPluginEngine];
          }
          return [];
        }
        if (channel === 'maker:provider:list' && source === 'share:b-only' && ctx.case === 'shared-group-status') {
          return { providers: catalogs[source].map(p => ({ ...p, groupSize: 2,
            ...(includeSharedGroupStatus ? { groupStatus: ['available', 'cooling'] } : {}),
          })) };
        }
        if (channel === 'maker:provider:list') return { providers: catalogs[source] ?? [] };
        if (channel === 'maker:get-capabilities' && source === 'share:b-only' && waitingForAuthorization) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_authorization] [SHARED_TASK_STAGE_owner] Shared task recovery failed');
        }
        if (channel === 'maker:get-capabilities') return capabilities(source);
        if (channel === MODEL_FAVORITES_GET) return favorites;
        if (channel === MODEL_FAVORITES_APPLY) {
          const mutation = args[0] as ModelFavoriteMutation;
          if (mutation.kind === 'add') favorites = [...favorites, { ...mutation.item, uid: 'b-favorite' }];
          else if (mutation.kind === 'remove') favorites = favorites.filter(item => item.uid !== mutation.expected.uid);
          else throw new Error('Unexpected favorite mutation');
          return favorites;
        }
        if (channel === 'maker:list-available-agents') return ['codex'];
        if (channel === 'maker:orca:execution-devices') return { devices: [] };
        throw new Error(`Unexpected mock read: ${channel}`);
      } },
  };
}, render: ctx => (ctx.case === 'automation' || ctx.case === 'automation-plugin-share')
  ? <RemoteAutomation />
  : ctx.case === 'buddy-plugin-share'
    ? <RemoteBuddyPluginShare />
    : ctx.case === 'session-plugin-share'
      ? <RemoteSessionPluginShare />
      : <Fixture scenario={ctx.case} /> });
