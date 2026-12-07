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

// A subscription, an organization connection of the same brand, and an unrelated gateway.
const local = [
  provider('xd', 'Cindy AI', ['gpt-5.5'], { logoKind: 'xd' }),
  provider('openai', 'OpenAI', ['gpt-6-luna', 'gpt-5.5']),
  provider('byok-1', 'OpenAI-Codex', ['byok-codex/gpt-6-luna'], { source: 'organization', logoKind: 'openai-spectrum' }),
];
// What the main process hands to pickers: the provider route and the route it expands into per model.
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

// Two people share a provider of one brand: every member of the merged entry lives somewhere else.
const SHARES = ['share:11111111-1111-4111-8111-111111111111', 'share:22222222-2222-4222-8222-222222222222'];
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

// Merged plugin engine route (Antigravity across local + remote computer), matching the running-task Smart Routing flow.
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
Object.assign(window, { sourceRoutesFixture: {
  calls,
  remote: Object.fromEntries(SHARES.map((id) => [id, catalog([shared()])])),
  local: { providers: local, providerOrder: local.map(item => item.id), loading: false, error: null, unsupported: false,
    refetch: async () => {}, ownerGeneration: 1 },
  empty: { providers: [], providerOrder: [], loading: false, error: null, unsupported: false, refetch: async () => {}, ownerGeneration: 1 },
} });

// Stands in for the new-task draft: it keeps the chosen model, effort and Fast, and separately which route decides the member.
function Draft({ hidden, sharedMembers, running, pluginRoute, customRoute }: {
  hidden: boolean; sharedMembers: boolean; running: boolean; pluginRoute: boolean; customRoute?: ModelGroupRoute;
}) {
  // `pinned`：在某个供应商自己那一格里选的(「只用这一家」)，与真实草稿的 sourcePinned 同一件事。
  const [draft, setDraft] = useState({ providerId: 'xd', modelId: 'gpt-5.5', effort: 'medium', route: null as ModelGroupSelection | null,
    deferredEffort: undefined as string | undefined, agentDeviceId: null as string | null, pinned: false });
  const runningTask = running || pluginRoute;
  const [taskEffort, setTaskEffort] = useState<string | null>(null);
  return (
    <div data-source-routes-trigger>
      <ModelSelector purpose="chat" modelId={draft.modelId} currentProviderId={draft.providerId} agentKind={draft.agentDeviceId ? 'claude-code' : 'codex'}
        {...(runningTask ? { actualRoute: true, currentSelection: { agentKind: 'codex' as const, model: draft.modelId,
          providerId: draft.providerId, effort: 'medium' as const, fastMode: false } } : {})}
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
        // As the composer does: the engines registered where the draft's Agent runs. A share only offers Claude Code.
        {...(draft.agentDeviceId ? { unifiedAgents: ['claude-code' as const] } : {})}
        remoteAgent={sharedMembers ? { devices: SHARES.map((deviceId, index) => ({ deviceId, name: `Anthropic · ${index + 1}` })),
          selectedDeviceId: draft.agentDeviceId } : undefined}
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
          // The draft drops a route whenever an ordinary model is chosen, as the real draft does.
          calls.cleared += draft.route ? 1 : 0;
          choosing = true;
          queueMicrotask(() => { choosing = false; });
          setDraft({ providerId: selection.providerId ?? '', modelId: selection.modelId, effort: selection.effort ?? draft.effort, route: null,
            deferredEffort: undefined, agentDeviceId: selection.agentDevice?.deviceId ?? null, pinned: true });
        }}
        modelGroups={{
          config: customRoute ? { routes: [customRoute] } : pluginRoute ? pluginRouteConfig : sharedMembers ? sharedConfig : config(hidden),
          active: draft.route, memberPinned: draft.pinned,
          ...(customRoute ? { taskEffort: { value: taskEffort, onChange: setTaskEffort } } : {}),
          onSelect: (route) => {
            setTaskEffort(null);
            setDraft((current) => ({ ...current, route, pinned: false }));
          },
          // A running task: the route picks the member where the task runs; the picker does not switch to a member first.
          ...(runningTask ? {
            managedMeta: draft.route ? { selection: draft.route, routeName: pluginRoute ? 'Antigravity' : 'OpenAI', isSourceRoute: true,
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
  render: ctx => <main className="flex h-screen items-end justify-end p-6">
    <Draft hidden={ctx.data.hidden === true} sharedMembers={ctx.data.shared === true} running={ctx.data.running === true}
      pluginRoute={ctx.data.pluginRoute === true} customRoute={ctx.data.customRoute as ModelGroupRoute | undefined} />
  </main>,
});
