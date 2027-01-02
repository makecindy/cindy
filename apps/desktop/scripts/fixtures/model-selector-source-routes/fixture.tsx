import { useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import type { ProviderView } from '@cindy/model-providers';
import type { PluginEngineChoice } from '../../../src/renderer/lib/pluginEngineSelection';
import type { ModelGroupRoute, ModelGroupsConfig, ModelGroupSelection } from '../../../src/shared/modelGroups';

const EFFORTS = ['low', 'medium', 'high'];
const provider = (id: string, name: string, modelIds: string[], extra: Record<string, unknown> = {}) => ({
  id, name, source: 'builtin', agents: ['codex'], auth: { method: 'api-key' }, connected: true, routing: { codex: {} },
  models: { codex: modelIds.map((modelId, sortOrder) => ({
    id: modelId, name: modelId.split('/').pop()!.toUpperCase(), group: 'gpt', sortOrder, contextWindow: 400000,
    efforts: EFFORTS, defaultEffort: 'medium', supportsFastMode: true,
  })) },
  ...extra,
}) as unknown as ProviderView;

const local = [
  provider('xd', 'Cindy AI', ['gpt-5.5'], { logoKind: 'xd' }),
  provider('openai', 'OpenAI', ['gpt-6-luna', 'gpt-5.5']),
  provider('byok-1', 'OpenAI-Codex', ['byok-codex/gpt-6-luna'], { source: 'organization', logoKind: 'openai-spectrum' }),
];
const config = (hidden: boolean): ModelGroupsConfig => ({
  sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, ...(hidden ? { hidden: true as const } : {}),
    sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }] }],
  routes: hidden ? [] : [
    { id: 'src:luna', name: 'GPT-6-LUNA', strategy: 'expiring', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
      { agentKind: 'codex', providerId: 'byok-1', model: 'byok-codex/gpt-6-luna' },
    ] },
    { id: 'src:55', name: 'GPT-5.5', strategy: 'expiring', parent: { id: 'auto:openai', name: 'OpenAI' }, candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5' },
    ] },
  ],
});

const SHARES = ['share:11111111-1111-4111-8111-111111111111', 'share:22222222-2222-4222-8222-222222222222'];
const SUPPLIER_DEVICE = 'supplier-mac';
const VERSION_DEVICES = [
  { deviceId: 'host-mac', name: 'Workstation', platform: 'darwin', online: true, remoteControlEnabled: true, controlEnabled: true, isSelf: true, appVersion: '0.1.212' },
  { deviceId: SUPPLIER_DEVICE, name: 'Studio Mac', platform: 'darwin', online: true, remoteControlEnabled: true, controlEnabled: true, isSelf: false, appVersion: '0.1.216' },
];
const claudeProvider = (remoteInvocationEnabled: boolean) => ({
  id: remoteInvocationEnabled ? 'anthropic' : 'byok-anthropic',
  name: remoteInvocationEnabled ? 'Anthropic' : 'Anthropic Org',
  source: remoteInvocationEnabled ? 'builtin' : 'organization',
  agents: ['claude-code'], auth: { method: 'api-key' }, connected: true,
  routing: { 'claude-code': {} },
  ...(remoteInvocationEnabled ? { remoteInvocationEnabled: true } : {}),
  models: {
    'claude-code': [
      { id: 'claude-opus-5-6', name: 'Opus 5.6', group: 'claude', sortOrder: 0, contextWindow: 1000000, contextWindowVerified: true, efforts: EFFORTS, defaultEffort: 'high', supportsFastMode: false },
      { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6', group: 'claude', sortOrder: 1, contextWindow: 200000, contextWindowVerified: true, efforts: EFFORTS, defaultEffort: 'medium', supportsFastMode: false },
      { id: 'claude-preview-x', name: 'Preview X', group: 'claude', sortOrder: 2, contextWindow: 200000, contextWindowVerified: false, efforts: EFFORTS, defaultEffort: 'medium', supportsFastMode: false },
    ],
  },
}) as unknown as ProviderView;
const versionRouteConfig: ModelGroupsConfig = {
  sourceRoutes: [{
    id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true,
    sources: [{ providerId: 'anthropic', agentDeviceId: SUPPLIER_DEVICE }, { providerId: 'byok-anthropic' }],
  }],
  routes: [
    ['src:opus-5-6', 'claude-opus-5-6', 'Opus 5.6'],
    ['src:sonnet-5-6', 'claude-sonnet-5-6', 'Sonnet 5.6'],
    ['src:preview-x', 'claude-preview-x', 'Preview X'],
  ].map(([id, model, name]) => ({
    id, name, strategy: 'expiring' as const, parent: { id: 'auto:anthropic', name: 'Anthropic' },
    candidates: [
      { agentKind: 'cc' as const, providerId: 'anthropic', model, agentDeviceId: SUPPLIER_DEVICE },
      { agentKind: 'cc' as const, providerId: 'byok-anthropic', model },
    ],
  })),
};
const shared = () => ({ ...provider('anthropic', 'Anthropic', ['claude-opus', 'claude-sonnet']), agents: ['claude-code'],
  routing: { 'claude-code': {} }, models: { 'claude-code': provider('anthropic', 'Anthropic', ['claude-opus', 'claude-sonnet']).models!.codex },
  remoteInvocationEnabled: true }) as unknown as ProviderView;
const sharedConfig: ModelGroupsConfig = {
  sourceRoutes: [{ id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true,
    sources: SHARES.map((agentDeviceId) => ({ providerId: 'anthropic', agentDeviceId })) }],
  routes: [['src:opus', 'claude-opus'], ['src:sonnet', 'claude-sonnet']].map(([id, model]) => ({
    id, name: model.toUpperCase(), strategy: 'expiring' as const, parent: { id: 'auto:anthropic', name: 'Anthropic' },
    candidates: SHARES.map((agentDeviceId) => ({ agentKind: 'cc' as const, providerId: 'anthropic', model, agentDeviceId })),
  })),
};

const AGY_PROVIDER = 'acp-plugin:agy:agy';
const AGY_MODELS = [
  { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low' as const, 'medium' as const, 'high' as const, 'xhigh' as const], defaultEffort: 'high' as const },
  { id: 'claude-opus-5.5', displayName: 'Claude Opus 5.5', efforts: ['low' as const, 'medium' as const, 'high' as const], defaultEffort: 'high' as const },
];
const pluginEngines: PluginEngineChoice[] = [
  {
    key: 'agy:agy', providerId: AGY_PROVIDER, ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    availability: { state: 'available' }, models: AGY_MODELS, permissionModes: [], defaultPermissionMode: 'default', defaultModelAllowed: false,
  },
  {
    key: 'agy:agy', providerId: AGY_PROVIDER, ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
    deviceId: 'mac-studio', deviceName: 'Mac Studio',
    availability: { state: 'available' }, models: AGY_MODELS, permissionModes: [], defaultPermissionMode: 'default', defaultModelAllowed: false,
  },
];
const pluginRouteConfig: ModelGroupsConfig = {
  sourceRoutes: [{
    id: 'auto:antigravity', name: 'Antigravity', strategy: 'expiring', auto: true,
    sources: [{ providerId: AGY_PROVIDER }, { providerId: AGY_PROVIDER, agentDeviceId: 'mac-studio' }],
  }],
  routes: AGY_MODELS.map((model) => ({
    id: `src:agy:${model.id}`,
    name: model.displayName,
    strategy: 'expiring' as const,
    parent: { id: 'auto:antigravity', name: 'Antigravity' },
    candidates: [
      { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: model.id },
      { agentKind: 'acp' as const, providerId: AGY_PROVIDER, model: model.id, agentDeviceId: 'mac-studio' },
    ],
  })),
};

const calls: { unified: unknown[]; attached: ModelGroupSelection[]; cleared: number; attachedInSameClick: boolean[]; picked: unknown[] } =
  { unified: [], attached: [], cleared: 0, attachedInSameClick: [], picked: [] };
let choosing = false;
const catalog = (providers: ProviderView[]) => ({ providers, providerOrder: providers.map(item => item.id), loading: false, error: null,
  unsupported: false, refetch: async () => {}, ownerGeneration: 1 });
const defaultLocal = catalog(local);
const versionLocal = catalog([claudeProvider(false)]);
const sourceRoutesFixture = {
  calls,
  devices: null as typeof VERSION_DEVICES | null,
  remote: {
    ...Object.fromEntries(SHARES.map((id) => [id, catalog([shared()])])),
    [SUPPLIER_DEVICE]: catalog([claudeProvider(true)]),
  },
  local: defaultLocal,
  empty: { providers: [], providerOrder: [], loading: false, error: null, unsupported: false, refetch: async () => {}, ownerGeneration: 1 },
};
Object.assign(window, { sourceRoutesFixture });

function Draft({ hidden, sharedMembers, running, pluginRoute, remoteVersionNotice, customRoute }: {
  hidden: boolean; sharedMembers: boolean; running: boolean; pluginRoute: boolean; remoteVersionNotice: boolean; customRoute?: ModelGroupRoute;
}) {
  const [draft, setDraft] = useState({
    providerId: remoteVersionNotice ? 'byok-anthropic' : 'xd',
    modelId: remoteVersionNotice ? 'claude-opus-5-6' : 'gpt-5.5',
    effort: remoteVersionNotice ? 'high' : 'medium',
    route: null as ModelGroupSelection | null,
    deferredEffort: undefined as string | undefined,
    agentDeviceId: null as string | null,
    pinned: false,
  });
  const runningTask = running || pluginRoute || remoteVersionNotice;
  const [taskEffort, setTaskEffort] = useState<string | null>(null);
  return (
    <div data-source-routes-trigger>
      <ModelSelector purpose="chat" modelId={draft.modelId} currentProviderId={draft.providerId} agentKind={remoteVersionNotice || draft.agentDeviceId ? 'claude-code' : 'codex'}
        {...(remoteVersionNotice ? { vendorKey: 'cc' as const } : {})}
        {...(runningTask ? { actualRoute: true, currentSelection: { agentKind: remoteVersionNotice ? 'claude-code' as const : 'codex' as const, model: draft.modelId,
          providerId: draft.providerId, effort: (remoteVersionNotice ? 'high' : 'medium') as 'high' | 'medium', fastMode: false } } : {})}
        effort={draft.effort as never} onModelChange={() => {}}
        onEffortChange={(next) => {
          if (runningTask && draft.route) {
            setDraft((current) => ({ ...current, deferredEffort: next }));
            return true;
          }
          setDraft((current) => ({ ...current, effort: next }));
          return true;
        }}
        useMorphPopover
        showEffortShortcut={!!customRoute}
        {...(remoteVersionNotice || draft.agentDeviceId ? { unifiedAgents: ['claude-code' as const] } : {})}
        remoteAgent={remoteVersionNotice
          ? { devices: [{ deviceId: SUPPLIER_DEVICE, name: 'Studio Mac' }], selectedDeviceId: draft.agentDeviceId }
          : sharedMembers
            ? { devices: SHARES.map((deviceId, index) => ({ deviceId, name: `Anthropic · ${index + 1}` })), selectedDeviceId: draft.agentDeviceId }
            : undefined}
        {...(pluginRoute ? {
          pluginEngines: {
            engines: pluginEngines,
            active: null,
            running: null,
            onSelect: () => true,
          },
        } : {})}
        onUnifiedSelect={(selection) => {
          calls.unified.push({ providerId: selection.providerId, modelId: selection.modelId, effort: selection.effort ?? null,
            ...(selection.agentDevice ? { agentDeviceId: selection.agentDevice.deviceId } : {}) });
          calls.cleared += draft.route ? 1 : 0;
          choosing = true;
          queueMicrotask(() => { choosing = false; });
          setDraft({ providerId: selection.providerId ?? '', modelId: selection.modelId, effort: selection.effort ?? draft.effort, route: null,
            deferredEffort: undefined, agentDeviceId: selection.agentDevice?.deviceId ?? null, pinned: true });
        }}
        modelGroups={{
          config: customRoute ? { routes: [customRoute] } : remoteVersionNotice ? versionRouteConfig : pluginRoute ? pluginRouteConfig : sharedMembers ? sharedConfig : config(hidden),
          active: draft.route, memberPinned: draft.pinned,
          ...(customRoute ? { taskEffort: { value: taskEffort, onChange: setTaskEffort } } : {}),
          onSelect: (route) => {
            setTaskEffort(null);
            setDraft((current) => ({ ...current, route, pinned: false }));
          },
          ...(runningTask ? {
            managedMeta: draft.route ? { selection: draft.route, routeName: remoteVersionNotice ? 'Anthropic' : pluginRoute ? 'Antigravity' : 'OpenAI', isSourceRoute: true,
              autoSwitch: true, pendingSwitch: true, ...(draft.deferredEffort ? { deferredEffort: draft.deferredEffort } : {}) } : null,
            onPickMerged: (route: ModelGroupSelection, context: { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' }) => {
              calls.picked.push({ route, context });
              setDraft((current) => ({ ...current, route, deferredEffort: context.effort }));
              return true;
            },
          } : {
            onAttach: (route: ModelGroupSelection) => {
              calls.attached.push(route);
              calls.attachedInSameClick.push(choosing);
              setDraft((current) => ({ ...current, route, pinned: false }));
            },
          }),
        }} />
    </div>
  );
}

void mountPage({
  host: { maker: {
    getModelContextLimit: async () => ({ limit: 400000, isCustomized: false }),
    onProvidersChanged: subscription('providersChanged'),
    getCapabilities: async () => ({ hasFastMode: true, availableModels: [],
      effortLevels: EFFORTS.map(id => ({ id, displayName: id })), permissionModes: [{ id: 'default', displayName: 'Default' }] }),
  } },
  render: ctx => {
    const remoteVersionNotice = ctx.data.remoteVersionNotice === true;
    sourceRoutesFixture.devices = remoteVersionNotice ? VERSION_DEVICES : null;
    sourceRoutesFixture.local = remoteVersionNotice ? versionLocal : defaultLocal;
    return <main className="flex h-screen items-end justify-end p-6">
      <Draft hidden={ctx.data.hidden === true} sharedMembers={ctx.data.shared === true} running={ctx.data.running === true}
        pluginRoute={ctx.data.pluginRoute === true} remoteVersionNotice={remoteVersionNotice}
        customRoute={ctx.data.customRoute as ModelGroupRoute | undefined} />
    </main>;
  },
});
