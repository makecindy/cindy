import { HookConnectionsSection } from '../../../src/renderer/components/settings/HookConnectionsSection';
import { SettingsSearchNavigationContext } from '../../../src/renderer/components/settings/SettingsSearchNavigation';
import { mountPage, subscription } from '../../ui-page/harness';
import type { ProviderHookView, SlackHookView } from '../../../src/shared/hookControlIpc';

const DINGTALK_URL = 'wss://hook.example.test/dingtalk';

const disabledLane: ProviderHookView = {
  enabled: false,
  url: '',
  status: 'disabled',
  lastError: null,
  available: false,
  capabilityPending: false,
  defaultWorkspace: null,
  binding: null,
};

const pendingBinding: NonNullable<ProviderHookView['binding']> = {
  provider: 'dingtalk',
  state: 'pending',
  attemptId: 'a1',
  bindingId: null,
  principalId: null,
  principalName: null,
  scopeId: 'example-bot-1',
  scopeName: 'Example Org',
  connectUrl: null,
  bindCode: 'K7Q4-M2XD',
  expiresAt: Date.now() + 600_000,
  reason: null,
  remediationUrl: null,
  actions: ['copy_bind_code', 'cancel'],
};

function dingtalk(kind: string): ProviderHookView {
  const live = { ...disabledLane, enabled: true, url: DINGTALK_URL, status: 'connected' as const, available: true };
  if (kind === 'confirmed') {
    return { ...live, binding: { ...pendingBinding, state: 'confirmed', attemptId: null, bindingId: 'b1',
      principalId: 'demo-user', principalName: null, bindCode: null, expiresAt: null, actions: ['revoke'] } };
  }
  if (kind === 'awaiting') {
    return { ...live, binding: { ...pendingBinding, state: 'awaiting_confirmation', principalId: 'demo-user',
      bindCode: null, actions: ['cancel'] } };
  }
  if (kind === 'bot-not-configured') {
    return { ...live, binding: { ...pendingBinding, state: 'failed', attemptId: null, scopeId: null, scopeName: null,
      bindCode: null, expiresAt: null, reason: 'dingtalk_bot_not_configured', actions: ['retry'] } };
  }
  if (kind === 'unavailable') return { ...live, available: false };
  if (kind === 'disabled') return { ...disabledLane, url: DINGTALK_URL };
  return { ...live, binding: pendingBinding };
}

function view(kind: string): SlackHookView {
  return {
    enabled: false,
    lifecycleAnnouncement: false,
    url: '',
    workspaces: {},
    status: 'disabled',
    lastError: null,
    binding: null,
    bindings: [],
    pendingBind: null,
    serverMultiTeam: false,
    telegram: disabledLane,
    x: disabledLane,
    feishu: disabledLane,
    discord: disabledLane,
    wecom: disabledLane,
    dingtalk: dingtalk(kind),
    taptap: disabledLane,
  };
}

void mountPage({
  route: '/settings?tab=im-bot',
  host: (ctx) => ({
    hookControl: {
      get: async () => ({ hook: view(String(ctx.data.kind)) }),
      onStatusChanged: subscription('hook-status'),
      onSharedProjectPrefsChanged: subscription('hook-shared-prefs'),
      onWorkspaceProviderSourcesChanged: subscription('hook-sources'),
      getSharedProjectPrefs: async () => ({ prefs: { prefs: [] } }),
      getWorkspaceProviderSources: async () => ({ entries: [] }),
    },
    maker: {
      imDefaultSettingsGet: async () => ({
        agentKind: 'codex',
        agents: { codex: { model: 'gpt-example' } },
        isCustomized: false,
        customizedKeys: [],
      }),
    },
  }),
  render: () => (
    <div className="min-h-screen bg-[var(--surface)] p-4 text-[var(--text-primary)]">
      <SettingsSearchNavigationContext.Provider
        value={{
          entry: {
            id: 'imBot.cindy.dingtalk',
            tab: 'im-bot',
            targetId: 'cindy-im-dingtalk',
            titleKey: 'settings.tina.prefs.providerDingtalk',
            sectionKey: 'settings.imBot.groups.cindy',
          },
          activation: 1,
        }}
      >
        <HookConnectionsSection />
      </SettingsSearchNavigationContext.Provider>
    </div>
  ),
});
