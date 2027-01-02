import { HookConnectionsSection } from '../../../src/renderer/components/settings/HookConnectionsSection';
import { SettingsSearchNavigationContext } from '../../../src/renderer/components/settings/SettingsSearchNavigation';
import { mountPage, subscription } from '../../ui-page/harness';
import type { ProviderHookView, SlackHookView } from '../../../src/shared/hookControlIpc';

const TAPTAP_URL = 'wss://hook.example.test/taptap';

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
  provider: 'taptap',
  state: 'pending',
  attemptId: 'a1',
  bindingId: null,
  principalId: null,
  principalName: null,
  scopeId: '1',
  scopeName: null,
  connectUrl: null,
  bindCode: 'K7Q4-M2XD',
  expiresAt: Date.now() + 600_000,
  reason: null,
  remediationUrl: null,
  actions: ['copy_bind_code', 'cancel'],
};

function taptap(kind: string, nickname: string | null): ProviderHookView {
  const live = { ...disabledLane, enabled: true, url: TAPTAP_URL, status: 'connected' as const, available: true };
  if (kind === 'none') return live;
  if (kind === 'awaiting') {
    return { ...live, binding: { ...pendingBinding, state: 'awaiting_confirmation', principalId: '100200300',
      principalName: nickname, bindCode: null, actions: ['confirm', 'cancel'] } };
  }
  if (kind === 'confirmed') {
    return { ...live, binding: { ...pendingBinding, state: 'confirmed', attemptId: null, bindingId: 'b1',
      principalId: '100200300', principalName: nickname, bindCode: null, expiresAt: null, actions: ['revoke'] } };
  }
  if (kind === 'contested') {
    return { ...live, binding: { ...pendingBinding, state: 'failed', bindCode: null, expiresAt: null,
      reason: 'taptap_bind_code_contested', actions: ['retry'] } };
  }
  if (kind === 'unavailable') return { ...live, available: false };
  if (kind === 'disabled') return { ...disabledLane, url: TAPTAP_URL };
  return { ...live, binding: pendingBinding };
}

function view(kind: string, nickname: string | null): SlackHookView {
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
    dingtalk: disabledLane,
    taptap: taptap(kind, nickname),
  };
}

void mountPage({
  route: '/settings?tab=im-bot',
  host: (ctx) => ({
    hookControl: {
      get: async () => ({ hook: view(String(ctx.data.kind), ctx.data.nickname ?? null) }),
      onStatusChanged: subscription('hook-status'),
      onSharedProjectPrefsChanged: subscription('hook-shared-prefs'),
      onWorkspaceProviderSourcesChanged: subscription('hook-sources'),
      getSharedProjectPrefs: async () => ({ prefs: { prefs: [] } }),
      getWorkspaceProviderSources: async () => ({ entries: [] }),
      providerBindConfirm: async () => ({ hook: view(String(ctx.data.kind), ctx.data.nickname ?? null) }),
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
            id: 'imBot.cindy.taptap',
            tab: 'im-bot',
            targetId: 'cindy-im-taptap',
            titleKey: 'settings.tina.prefs.providerTaptap',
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
