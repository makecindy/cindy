import { ANTIGRAVITY_MARK_DATA_URL, GOOGLE_GEMINI_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';
import { mountPage, subscription } from '../../ui-page/harness';
import { getDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { beginProvidersRefresh, commitProvidersSnapshot } from '../../../src/renderer/lib/providersSnapshotStore';
import { ModelSelector, ModelSelectorContent } from '../../../src/renderer/components/new-chat/ModelSelector';
import { pluginEngineHostRoutedProviderId, type PluginEngineView } from '../../../src/shared/pluginEngines';
import type { PluginEngineSelection } from '../../../src/renderer/lib/pluginEngineSelection';
import { VendorIcon } from '../../../src/renderer/components/sidebar/VendorIcon';
import { PermissionSelector } from '../../../src/renderer/components/new-chat/PermissionSelector';
import { ConfirmDialogProvider } from '../../../src/renderer/components/ui/confirm-dialog-provider';

const providers = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'oauth' },
    routing: { 'claude-code': {} },
    connected: true,
    models: {
      'claude-code': [
        { id: 'claude-opus-5', name: 'Opus 5', group: 'anthropic', sortOrder: 1, contextWindow: 200000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ],
    },
  },
] as unknown as ProviderView[];

const modes: PluginEngineView['permissionModes'] = [
  { id: 'ask', displayName: 'Ask' },
  { id: 'bypassPermissions', displayName: 'Allow all' },
];

const DSH_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAE3UlEQVR4nOyaXVLbMBDHVw73qDkJ5h1megPCWwd6h8IdCtO3hBt0Bt7jnqTqPYjVXdlKFFvfVhIY5zfT4nzYsf7aXe2uXMDEKWDinASAiXMSACbOSQCYOCcBYOJ8KgGu79eLr99ECRk5gyNwfSfm8oA1F/KvKP68PrOl65yru/UPPGH+XjQcXz5CJg4mgBw0Ezd4WOGIu3dZ96eh/5eu8xljVff3Aa3g5fcvxiEDDBJpB0Qz2N4YUva+UmvHle06QoiHt+eZd0av7xuhn3PWFFlEiBLg6ruomGhuyBQhE69PhfceyO/XM/G393YNgr34XEenvX+xwvNu1XnBQRBnYCVPzjh4YkRQq9ClFqGBkWJIe//kgM0X9b43BnSqLWBo4lnAoEZxwekCZOo4AZZP2Ryto8SDS/XOIMi2blpuzoDi3/bYwcZk9o5YztbFo8unUQBygdL2+WzNzt/PoMT7xdXCHnPUd9VvWV2AzOowgyfkLK7cpixqxwWAzu/utwI3XBfaKIAl6Oyb0ikC5gq+8yEAXEGW+mujAJ1fHgMp/MaHNbqozWEcvL/kDgSQpo/JBhwTiu4GEdB3KdBxSEQwdtt/byAAzsACPgIGEaTvCkYzyCEWXPvffrJ68DP6iyP5vhstaVFELs2cZt40eGLHAo7o+3YMlkCD6QezIfg5ifdUnNsGT+wkQuj7c3DDYU8JkRMUATO5LyH5P872pWvAg0urg6H5i+Xr02wQNMj8oGkuuuqshMMKssn/9eJIJ6S20NlYQJtFbT8QwhxoOnXpn1xOOn/0Zl9+yKRZCW5RKf+vcPC2QM0hko0AWJKXekhkLGxmlSBjaobWbItavaYCJ7Ho4hDJJgjqFVILKyECEoICDgWe2BshC6JAp7JAcj2q+SESPKeGSFzlcAkJkH8mJCwldYsoBikRKGOLFqHwpsvDU9SBXiKqm0qt1SlSS2sA31KlEDWKJgPuutjGki5t5WHXwDQ3Ivor9toVDjdlWQ0aEzBT+mqBQwLbGFAML5AjMYo15X4samfVb0kp/k84LYASoxx9+BhTNv6mvxSGkMaq8ff0F8auiyEXT8XX1elB6W7dLsfuJTG0s2yiZwEGM2p7+VmIXB2qtiz35wOUIkMiuwKYTa3KtR1Fq4O/iImGj9kf2BHA1nXJWSVGLm1eIlYJI4YgOHQDMkVThyaVsZ2dLWKZsvbrDASg9jSYbg5L0g/mCtxUrcYyEKD1J/Oa6m9dh5OU6mrkiiXGPMBqBbiEhcQDcheq12k7TfYPLIyIB3XqstfHKIDLRCke0D5boCXInSUSwvb9hHhAdcYlZMKaCbpMlESg7rFtUIbVpLL1+6XYLLyEHhv1+zhTYY+J0qCsJm60IMturmxyhonAqXGT8zEZbzXoMVG5f2h0CWttbt4HDBSB+gYLaU2ZnhcKbiAG5vE1zj3vLj33fNf4pEdCa032ElKzwagOKgUzGN38HMCh3bzYRPW2Pxm+Q6Vvd8cSJQAhn7Ro9w9K2CtiKVjx0j2SU3Vvlr0vya2yMdVqtABEt4ewgj2JYNvc0H3+6E+JEfn2BBT+J0VyM0oAhfb0WAXxViHNeNZAfciBK7II0Ge7faaLwUq1QtCuE3WhjzVonb0I8Jk4PS0OE+ckAEyckwAwcU4CwMSZvAD/AQAA//953294AAAABklEQVQDACFExP9b63vuAAAAAElFTkSuQmCC';

const engines: PluginEngineView[] = [
  {
    key: 'dsh-plugin:dsh',
    providerId: 'acp-plugin:dsh-plugin:dsh',
    ghostId: 'dsh-plugin',
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    iconDataUrl: DSH_ICON,
    availability: { state: 'available', version: '0.2.2' },
    models: [],
    permissionModes: modes,
    defaultPermissionMode: 'ask',
  },
  {
    key: 'opencode-plugin:opencode',
    providerId: 'acp-plugin:opencode-plugin:opencode',
    ghostId: 'opencode-plugin',
    harnessId: 'opencode',
    name: 'OpenCode',
    availability: { state: 'unknown' },
    models: [
      { id: 'oc-large', displayName: 'OpenCode Large', description: 'Reported by the engine on its last run',
        efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
      { id: 'oc-small', displayName: 'OpenCode Small' },
    ],
    permissionModes: modes,
    defaultPermissionMode: 'ask',
  },
  {
    key: 'gemini-plugin:gemini',
    providerId: 'acp-plugin:gemini-plugin:gemini',
    ghostId: 'gemini-plugin',
    harnessId: 'gemini',
    name: 'Gemini CLI',
    availability: {
      state: 'unavailable',
      reason: 'not-installed',
      message: 'Gemini CLI is not installed. Run npm i -g @google/gemini-cli (Node 20+), then open the picker again.',
    },
    models: [],
    permissionModes: modes,
    defaultPermissionMode: 'ask',
  },
];

const DROID_FIXTURE_MARK = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="2" y="5" width="20" height="16" rx="6" fill="gray"/><path d="M12 2v3" stroke="gray" stroke-width="2"/><path d="M8 12h1m6 0h1" stroke="white" stroke-width="2" stroke-linecap="round"/></svg>',
);
const droidInstance = '_ns__acme__cindy-org-factory-droid';
const boundModel = { id: 'sonnet', name: 'Sonnet 5.5', contextWindow: 200000, efforts: [], defaultEffort: null };
const pluginOnlyModels = [
  { ...boundModel, id: 'claude-sonnet-droid', name: 'Sonnet 5.5 · Droid', icon: 'claude', sortOrder: 1, currency: 'CNY' as const, cost: { input: 1, output: 2 } },
  { ...boundModel, id: 'claude-haiku-droid', name: 'Haiku · Droid', icon: 'claude', sortOrder: 2, cost: { input: 0, output: 0 } },
];
const byokProvider: ProviderView = {
  id: 'byok-acme', name: 'Acme BYOK', source: 'organization', connected: true,
  agents: ['claude-code'],
  auth: { method: 'api-key' },
  routing: { 'claude-code': { wireProtocol: 'anthropic-messages', upstream: 'https://example.invalid', authStrategy: 'api-key-header' } },
  models: { 'claude-code': [boundModel] },
  byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'cindy-org-factory-droid', name: 'Factory Droid' },
  byokPluginModels: [{ ...boundModel, byokPluginEngine: { wireProtocol: 'anthropic-messages' } }],
  byokPluginInstallState: 'installed',
};

function BoundDroidPicker({ scenario }: { scenario: string }) {
  const hasEffort = scenario === 'byok-droid-effort';
  const ready = scenario === 'byok-droid-ready' || hasEffort;
  const locked = scenario === 'byok-droid-upstream';
  const access: Pick<CatalogModel, 'availability' | 'upstreamAccess'> = locked ? {
    availability: 'requires_payment',
    upstreamAccess: { state: 'requires_application', reason: 'revoked', applyUrl: 'https://it.example.test/factory' },
  } : {};
  const [active, setActive] = useState<PluginEngineSelection | null>(null);
  const provider = {
    ...byokProvider,
    models: { 'claude-code': [{ ...boundModel, ...access }] },
    byokPluginModels: [...pluginOnlyModels, ...byokProvider.byokPluginModels!].map(model => ({
      ...model, ...access, byokPluginOnly: model.id !== boundModel.id, byokPluginEngine: { wireProtocol: 'anthropic-messages' as const },
      ...(hasEffort && model.id === 'claude-sonnet-droid'
        ? { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] as CatalogModel['efforts'], defaultEffort: 'high' as const }
        : {}),
    })),
  };
  const view: PluginEngineView = {
    key: droidInstance + ':droid', providerId: 'acp-plugin:' + droidInstance + ':droid',
    ghostId: droidInstance, harnessId: 'droid', name: 'Factory Droid', iconDataUrl: DROID_FIXTURE_MARK,
    availability: ready ? { state: 'available' } : scenario === 'byok-droid-not-installed' ? {
      state: 'unavailable', reason: 'not-installed', message: '未找到 Droid。请先通过 Factory 官方渠道安装 Droid 1.27.0 或更高版本。',
    } : {
      state: 'unavailable', reason: 'not-signed-in', message: 'Droid 尚未登录。请在终端运行 droid 并选择 Login，然后重试。',
    },
    models: [], permissionModes: modes, defaultPermissionMode: 'ask',
    byokModelRelay: true, hostModelRouting: { protocols: ['anthropic-messages'], providers: ['byok'] },
    boundByokModels: { [provider.id]: locked ? [] : provider.byokPluginModels.map(model => model.id) },
  };
  return (
    <main className="mx-auto w-full max-w-[640px] p-3">
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-primary)] p-2">
        <ModelSelectorContent purpose="chat"
          providersOverride={[provider]}
          providersOverrideState={{ status: 'ready', refresh: () => {} }}
          modelId={boundModel.id}
          effort=""
          currentProviderId={provider.id}
          onModelChange={() => {}}
          onEffortChange={() => {}}
          onUnifiedSelect={() => {}}
          pluginEngines={{ engines: [view], active, onSelect: (selection) => {
            if (!ready) throw new Error('Unavailable Droid was selected');
            setActive(selection);
          } }}
          remoteAgent={undefined}
        />
      </div>
    </main>
  );
}

function DraftPicker({ selected }: { selected: boolean }) {
  const [active, setActive] = useState<PluginEngineSelection | null>(
    selected ? { providerId: engines[1]!.providerId, modelId: 'oc-large', effort: 'max' } : null,
  );
  return (
    <main className="mx-auto w-full max-w-[720px] p-3">
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-primary)] p-2">
        <ModelSelectorContent purpose="chat"
          providersOverride={providers}
          providersOverrideState={{ status: 'ready', refresh: () => {} }}
          modelId="claude-opus-5"
          effort="medium"
          currentProviderId="anthropic"
          onModelChange={() => {}}
          onEffortChange={() => {}}
          onUnifiedSelect={() => {}}
          pluginEngines={{ engines, active, onSelect: setActive }}
          remoteAgent={undefined}
        />
      </div>
    </main>
  );
}

function TaskTrigger({ engineGone }: { engineGone: boolean }) {
  const engine = engineGone ? null : engines[1]!;
  return (
    <main className="flex w-full justify-end p-3 pt-[360px]">
      <ModelSelector purpose="chat"
        modelId="oc-large"
        effort="medium"
        onModelChange={() => {}}
        onEffortChange={() => {}}
        actualRoute
        remoteAgent={undefined}
        {...(engineGone ? {
          providersOverride: providers,
          providersOverrideState: { status: 'ready' as const, refresh: () => {} },
          pluginEngines: { engines: [], active: null, onSelect: () => {} },
        } : {})}
        pluginEngineSession={{
          providerId: engines[1]!.providerId,
          engine,
          engineName: engine?.name ?? 'Plugin engine',
          modelId: 'oc-large',
          effort: 'max',
          onSelectModel: async () => true,
        }}
      />
    </main>
  );
}

function TaskIcons() {
  const states = [
    { label: 'Idle', props: {} },
    { label: 'Selected', props: { colorClassName: 'text-[var(--sidebar-item-active-foreground)]' }, selected: true },
    { label: 'Running', props: { running: true } },
  ] as const;
  return (
    <main className="flex w-[260px] flex-col gap-1 p-3" data-task-icons>
      {states.map((state) => (
        <div
          key={state.label}
          className={
            'flex items-center gap-2 rounded-lg px-3 py-2 text-14 '
            + ('selected' in state ? 'bg-[var(--sidebar-item-active)] text-[var(--sidebar-item-active-foreground)]' : '')
          }
        >
          <VendorIcon vendor="acp" size={14} iconDataUrl={DSH_ICON} {...state.props} />
          <VendorIcon vendor="cc" size={14} {...state.props} />
          <span>{state.label}</span>
        </div>
      ))}
    </main>
  );
}

function AgentModes() {
  const [mode, setMode] = useState<string>('plan');
  return (
    <main className="flex w-full justify-start p-3 pt-[590px]">
      <PermissionSelector
        permissionMode={mode}
        onPermissionModeChange={setMode}
        useMorphPopover={false}
        pluginEngineModes={[
          { id: 'default', displayName: 'Default' }, { id: 'acceptEdits', displayName: 'Accept edits' },
          { id: 'auto', displayName: 'Auto' }, { id: 'plan', displayName: 'Plan' },
          { id: 'bypassPermissions', displayName: 'Full access' },
        ]}
      />
    </main>
  );
}

const antigravityEngines: PluginEngineView[] = [
  {
    key: '_root__cindy-antigravity-acp:agy',
    providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    ghostId: '_root__cindy-antigravity-acp',
    harnessId: 'agy',
    name: 'Antigravity',
    iconDataUrl: ANTIGRAVITY_MARK_DATA_URL,
    reportsUsage: true,
    availability: { state: 'available', version: '0.5.0' },
    models: [
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)' },
    ],
    permissionModes: modes,
    defaultPermissionMode: 'ask',
  },
  {
    ...engines[0]!,
    reportsUsage: true,
  },
];

function AntigravityQuotaPicker({ quick = false }: { quick?: boolean }) {
  const [active, setActive] = useState<PluginEngineSelection | null>({
    providerId: antigravityEngines[0]!.providerId,
    modelId: 'gemini-4-neon',
    effort: 'high',
  });
  return (
    <main className="mx-auto w-full max-w-[720px] p-3">
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-primary)] p-2">
        <ModelSelectorContent purpose="chat"
          modelId="claude-opus-5"
          effort="medium"
          currentProviderId="anthropic"
          onModelChange={() => {}}
          onEffortChange={() => {}}
          onUnifiedSelect={() => {}}
          pluginEngines={{ engines: antigravityEngines, active, onSelect: setActive }}
          remoteAgent={undefined}
          {...(quick ? { quickConfig: {} } : {})}
        />
      </div>
    </main>
  );
}

function RoutedAntigravityPicker() {
  const engine: PluginEngineView = {
    ...antigravityEngines[0]!, name: 'Google Gemini', iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL,
    harnessBrand: 'antigravity', standaloneProvider: true, hostModelRouting: { protocols: ['google-generative-ai'] },
  };
  const provider: ProviderView = {
    id: 'orchid', name: 'Orchid API', source: 'user', connected: true, agents: ['pi'], auth: { method: 'apiKey' },
    routing: { pi: { wireProtocol: 'google-generative-ai', authStrategy: 'api-key-header', upstream: 'https://fixture.invalid' } },
    models: { pi: [{
      id: 'neon', name: 'Gemini Neon', contextWindow: 200000, efforts: [], defaultEffort: null,
      piApi: 'google-generative-ai', nativeApi: 'google-generative-ai',
    }] },
  };
  const [active, setActive] = useState<PluginEngineSelection | null>({
    providerId: pluginEngineHostRoutedProviderId(engine.key, provider.id), modelId: 'neon',
  });
  return (
    <main className="flex w-full p-4">
      <ModelSelector purpose="chat" vendorKey="pi" remoteAgent={undefined} modelId="neon" effort=""
        currentProviderId={provider.id} providersOverride={[provider]} onUnifiedSelect={() => {}}
        onModelChange={() => {}} onEffortChange={() => {}}
        pluginEngines={{ engines: [engine], active, onSelect: setActive }} />
    </main>
  );
}

function AntigravityTask() {
  const [state, setState] = useState<{ modelId: string; effort: string }>({ modelId: 'gemini-4-neon', effort: 'high' });
  return (
    <main className="flex w-full justify-end p-3 pt-[360px]">
      <ModelSelector purpose="chat"
        modelId={state.modelId}
        effort={state.effort}
        onModelChange={() => {}}
        onEffortChange={() => {}}
        actualRoute
        remoteAgent={undefined}
        quickConfig={{}}
        useMorphPopover
        showEffortShortcut
        pluginEngineSession={{
          providerId: antigravityEngines[0]!.providerId,
          engine: antigravityEngines[0]!,
          engineName: 'Antigravity',
          modelId: state.modelId,
          effort: state.effort,
          onSelectModel: async (modelId, effort) => {
            setState({ modelId, effort: effort ?? state.effort });
            return true;
          },
        }}
      />
    </main>
  );
}

const owner = getDataOwnerGeneration();
const providerSnapshot = {
  dataOwnerId: owner.dataOwnerId,
  ownerGeneration: owner.generation,
  providers,
  providerOrder: providers.map((provider) => provider.id),
};
commitProvidersSnapshot(beginProvidersRefresh(), providerSnapshot);

void mountPage({
  host: (ctx) => ({
    ...(ctx.case === 'byok-droid-upstream' ? { modelAccess: { retryByok: async () => ({ state: 'ready' }) } } : {}),
    ...(ctx.case.startsWith('byok-droid-') ? { ghosts: {
      listSync: () => ({ ghosts: [{
        instanceKey: droidInstance, namespace: 'acme', namespaceState: 'confirmed',
        dir: '/fixture/_ns/acme/cindy-org-factory-droid', enabled: true,
        approval: { state: 'approved', revision: 'fixture' },
        manifest: { schemaVersion: 3, kind: 'chip', name: 'Factory Droid', id: 'cindy-org-factory-droid', version: '0.1.0',
          entry: 'main.js', settingsHtml: 'settings.html' },
      }] }),
      onChanged: subscription('ghostsChanged'),
    } } : {}),
    maker: {
      listProviders: async () => providerSnapshot,
      requestProviderModelsAutoRefresh: async () => undefined,
      listAvailableAgents: async () => ['claude-code'],
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      onProvidersChanged: subscription('providersChanged'),
      getPluginEngineUsage: async (engineKey: string) => {
        const now = Date.now();
        if (engineKey === '_root__cindy-antigravity-acp:agy') {
          if (ctx.case === 'scoped-quota') {
            return {
              updatedAt: now,
              windows: [
                { label: 'Pro · weekly', remainingPercent: 78, resetsAt: now + 150 * 60_000, models: ['gemini-4-neon'] },
                { label: 'Pro · 5h', remainingPercent: 0, resetsAt: now + 60 * 60_000, models: ['Claude-Sonnet-5-5'] },
              ],
            };
          }
          if (ctx.case === 'shared-quota') {
            return {
              updatedAt: now,
              windows: [
                { label: 'Weekly', remainingPercent: 0, resetsAt: now + 93 * 3_600_000, windowMinutes: 10080 },
                { label: 'Gemini Models · 5h', remainingPercent: 90, resetsAt: now + 184 * 60_000, windowMinutes: 300, models: ['gemini-4-neon'] },
              ],
            };
          }
          return {
            updatedAt: now,
            windows: [
              { label: 'Gemini Models · weekly', remainingPercent: 19, resetsAt: now + 93 * 3_600_000, windowMinutes: 10080 },
              { label: 'Gemini Models · 5h', remainingPercent: 97, resetsAt: now + 184 * 60_000, windowMinutes: 300 },
              { label: 'Claude and GPT models · weekly', remainingPercent: 50, resetsAt: now + 164 * 3_600_000, windowMinutes: 10080 },
              { label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: now + 92 * 60_000, windowMinutes: 300 },
            ],
          };
        }
        if (engineKey === 'dsh-plugin:dsh') {
          return {
            updatedAt: now,
            windows: [
              { label: 'Weekly', remainingPercent: 78, resetsAt: now + 4 * 86_400_000, windowMinutes: 10080 },
            ],
          };
        }
        return null;
      },
      getCapabilities: async () => ({
        hasFastMode: false,
        availableModels: [],
        effortLevels: [],
        permissionModes: [{ id: 'default', displayName: 'Default' }],
      }),
    },
  }),
  render: (ctx) =>
    ctx.case.startsWith('byok-droid-')
      ? <MemoryRouter><ConfirmDialogProvider><BoundDroidPicker scenario={ctx.case} /></ConfirmDialogProvider></MemoryRouter>
      : ctx.case === 'antigravity-quota' || ctx.case === 'shared-quota'
      ? <AntigravityQuotaPicker />
      : ctx.case === 'antigravity-custom'
      ? <MemoryRouter><ConfirmDialogProvider><RoutedAntigravityPicker /></ConfirmDialogProvider></MemoryRouter>
      : ctx.case === 'quick-draft'
      ? <AntigravityQuotaPicker quick />
      : ctx.case === 'quick-task' || ctx.case === 'scoped-quota'
      ? <AntigravityTask />
      : ctx.case === 'task-icons'
      ? <TaskIcons />
      : ctx.case === 'agent-modes'
      ? <AgentModes />
      : ctx.case.startsWith('task')
      ? <TaskTrigger engineGone={ctx.case === 'task-engine-gone'} />
      : <DraftPicker selected={ctx.case === 'draft-selected' || ctx.case === 'effort-config'} />,
});
