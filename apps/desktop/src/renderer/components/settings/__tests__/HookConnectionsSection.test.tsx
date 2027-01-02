// @vitest-environment jsdom

import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SlackHookView } from '../../../../shared/hookControlIpc';
import { __testing as dataOwnerTesting, getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const ipc = vi.hoisted(() => ({
  get: vi.fn(),
  onStatusChanged: vi.fn<(listener: (view: SlackHookView) => void) => () => void>(() => () => {}),
  setEnabled: vi.fn(),
  setLifecycleAnnouncement: vi.fn(),
  setSlackCommunications: vi.fn(),
  providerBindStart: vi.fn(),
  setProviderEnabled: vi.fn(),
  providerBindCancel: vi.fn(),
  providerBindRevoke: vi.fn(),
  providerBindConfirm: vi.fn(),
  providerBindSelect: vi.fn(),
  addBinding: vi.fn(),
  rebindTeam: vi.fn(),
  cancelPendingBind: vi.fn(),
  revokeTeam: vi.fn(),
  openProviderAction: vi.fn(),
  openExternal: vi.fn(),
  setProviderDefaultWorkspace: vi.fn(),
  addProject: vi.fn(),
  removeProject: vi.fn(),
  imExistingTasksList: vi.fn(),
  showOpenDirectoryDialog: vi.fn(),
  setXCompanion: vi.fn(),
  imDefaultSettingsGet: vi.fn(),
  imDefaultSettingsReset: vi.fn(),
  pluginMarketLookup: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));
const dialog = vi.hoisted(() => ({ confirm: vi.fn() }));
const workspacePrefsEditor = vi.hoisted(() => ({ render: vi.fn() }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const authUser = vi.hoisted(() => ({
  current: null as { membershipKind: 'personal' | 'org'; orgSlug?: string | null; orgName?: string | null } | null,
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => authUser.current }));
const installedGhosts = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => installedGhosts.current }));

const tCalls: Array<{ key: string; vars?: Record<string, unknown> }> = [];
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      tCalls.push({ key, vars });
      return key === 'settings.remoteControl.hook.transportStatus' ? String(vars?.status) : key;
    },
  }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: dialog.confirm }),
}));

vi.mock('@/lib/toast', () => ({
  toast,
}));

vi.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    disabled,
    onCheckedChange,
    'aria-label': ariaLabel,
    'data-setting-id': settingId,
  }: {
    checked: boolean;
    disabled?: boolean;
    onCheckedChange: (checked: boolean) => void;
    'aria-label'?: string;
    'data-setting-id'?: string;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-setting-id={settingId}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));

const prefsReload = vi.fn(async () => {});
vi.mock('../HookWorkspacePrefsEditor', () => ({
  useHookWorkspacePrefs: () => ({
    reloadImDefaults: prefsReload,
    prefsFor: vi.fn(),
    providerSourceFor: vi.fn(() => null),
    applyProviderSource: vi.fn(),
    editable: false,
    pendingWs: null,
    hint: null,
    retry: null,
    imDefaults: null,
    applyPatch: vi.fn(),
  }),
  WorkspacePrefsEditor: (props: { alias: string }) => {
    workspacePrefsEditor.render(props);
    return null;
  },
}));

vi.mock('../ImDefaultSettingsSection', () => ({
  ImDefaultSettingsSection: ({ channel }: { channel?: string }) => (
    <div data-testid={`im-defaults-${channel ?? 'global'}`} />
  ),
}));

vi.mock('../TelegramBehaviorSettings', () => ({
  TelegramBehaviorSettings: ({ bindingId }: { bindingId?: string }) => (
    <div data-testid="telegram-behavior" data-binding-id={bindingId} />
  ),
  TelegramGroupActivationSettings: ({ bindingId }: { bindingId?: string }) => (
    <div data-testid="telegram-groups" data-binding-id={bindingId} />
  ),
}));

import { HookConnectionsSection } from '../HookConnectionsSection';
import { SettingsSearchNavigationContext } from '../SettingsSearchNavigation';
import { SettingsTargetProvider, type SettingsTargetApi } from '../settingsTarget';
import { clearOrgImConnectIntent, hasOrgImConnectIntent, requestOrgImConnect } from '../orgImConnectIntent';
import { resolveSettingsSearchEntry } from '../settingsSearchCatalog';
import { resetXUsageNoticeMemoryState } from '@/state/xUsageNotice';

async function expandChannelCard(titleKey: RegExp) {
  fireEvent.click(await screen.findByRole('button', { name: titleKey }));
}
const SLACK_CARD = /settings\.tina\.prefs\.providerSlack/;
const TELEGRAM_CARD = /settings\.tina\.prefs\.providerTelegram/;
const X_CARD = /settings\.tina\.prefs\.providerX/;
const FEISHU_CARD = /settings\.tina\.prefs\.providerFeishu/;
const DISCORD_CARD = /settings\.tina\.prefs\.providerDiscord/;
const WECOM_CARD = /settings\.tina\.prefs\.providerWecom/;
const DINGTALK_CARD = /settings\.tina\.prefs\.providerDingtalk/;
const TAPTAP_CARD = /settings\.tina\.prefs\.providerTaptap/;

const BASE_HOOK: SlackHookView = {
  enabled: false,
  lifecycleAnnouncement: false,
  url: 'wss://im.example.test',
  workspaces: {},
  status: 'disabled',
  lastError: null,
  binding: null,
  bindings: [],
  pendingBind: null,
  serverMultiTeam: false,
  telegram: {
    enabled: true,
    url: 'wss://telegram-hook.example.test',
    status: 'connected',
    lastError: null,
    available: true,
    capabilityPending: false,
    defaultWorkspace: null,
    binding: null,
  },
  x: {
    enabled: false,
    url: '',
    status: 'disabled',
    lastError: null,
    available: false,
    capabilityPending: false,
    defaultWorkspace: null,
    binding: null,
  },
  feishu: {
    enabled: false,
    url: '',
    status: 'disabled',
    lastError: null,
    available: false,
    capabilityPending: false,
    defaultWorkspace: null,
    binding: null,
  },
  discord: {
    enabled: false,
    url: '',
    status: 'disabled',
    lastError: null,
    available: false,
    capabilityPending: false,
    defaultWorkspace: null,
    binding: null,
  },
  wecom: {
    enabled: false,
    url: '',
    status: 'disabled',
    lastError: null,
    available: false,
    capabilityPending: false,
    defaultWorkspace: null,
    binding: null,
  },
  dingtalk: {
    enabled: false,
    url: '',
    status: 'disabled',
    lastError: null,
    available: false,
    capabilityPending: false,
    defaultWorkspace: null,
    binding: null,
  },
  taptap: {
    enabled: false,
    url: '',
    status: 'disabled',
    lastError: null,
    available: false,
    capabilityPending: false,
    defaultWorkspace: null,
    binding: null,
  },
};

describe('HookConnectionsSection binding actions (Telegram / X / Feishu)', () => {
  it.each(['telegram', 'x', 'feishu'] as const)('shows the %s account lifecycle without a false connected badge', async (provider) => {
    let pushStatus!: (view: SlackHookView) => void;
    ipc.onStatusChanged.mockImplementation((listener) => { pushStatus = listener; return () => {}; });
    const binding = { provider, state: 'confirmed' as const, attemptId: null, bindingId: 'binding-1',
      principalId: 'user-1', principalName: 'Alice', scopeId: 'scope-1', scopeName: 'Cindy',
      connectUrl: null, bindCode: null, expiresAt: null, reason: null, remediationUrl: null,
      actions: ['revoke'] };
    const view = { ...BASE_HOOK[provider], enabled: true, available: true, status: 'connected' as const,
      url: 'wss://im.example.test', binding };
    ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, [provider]: view } });
    render(<HookConnectionsSection />);
    await screen.findByRole('switch', { name: `settings.remoteControl.hook.${provider}.toggleAria` });
    const card = within(document.getElementById(`cindy-im-${provider}`)!);
    expect(card.getByRole('status').textContent).toBe('settings.remoteControl.hook.status.connected');
    await act(async () => pushStatus({ ...BASE_HOOK, [provider]: { ...view,
      binding: { ...binding, state: 'revoked', actions: ['retry'] } } }));
    expect(card.getByRole('status').textContent).toBe(`settings.remoteControl.hook.${provider}.status.none`);
    ipc.providerBindStart.mockResolvedValue({ hook: { ...BASE_HOOK, [provider]: { ...view,
      binding: { ...binding, state: 'revoked', actions: ['retry'] } } } });
    expect(card.queryByText(`settings.remoteControl.hook.${provider}.status.revoked`)).toBeNull();
    fireEvent.click(card.getByRole('button', { name: new RegExp(`settings\\.tina\\.prefs\\.provider${provider === 'x' ? 'X' : provider === 'feishu' ? 'Feishu' : 'Telegram'}`) }));
    fireEvent.click(await card.findByRole('button', { name: `settings.remoteControl.hook.${provider}.retry` }));
    await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledWith(provider));
    await act(async () => pushStatus({ ...BASE_HOOK, [provider]: { ...view,
      binding: { ...binding, state: 'pending', bindingId: null, attemptId: 'new-attempt', actions: ['cancel'] } } }));
    expect(card.getByRole('status').textContent).toBe('settings.remoteControl.hook.authorizing');
    await act(async () => pushStatus({ ...BASE_HOOK, [provider]: view }));
    expect(card.getByRole('status').textContent).toBe('settings.remoteControl.hook.status.connected');
    expect(ipc.setEnabled).not.toHaveBeenCalled();
    await act(async () => pushStatus({ ...BASE_HOOK, [provider]: { ...view,
      enabled: false, available: false, status: 'disabled',
      binding: { ...binding, state: 'revoked', actions: ['retry'] } } }));
    expect(card.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(card.getByRole('status').textContent).toBe(`settings.remoteControl.hook.${provider}.status.disabled`);
    expect(card.queryByText(`settings.remoteControl.hook.${provider}.status.revoked`)).toBeNull();
  });

  it.each([false, true])('does not claim a connected Slack account without a retained binding (communications: %s)', async (retained) => {
    ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, enabled: true, status: 'connected', serverMultiTeam: true,
      serverSlackCommunications: true, bindings: retained ? [{ teamId: 'T1', teamName: 'Workspace',
        slackUserId: 'U1', slackUserName: 'Alice', displaced: true, communicationsEnabled: true }] : [] } });
    render(<HookConnectionsSection />);
    await screen.findByRole('switch', { name: 'settings.remoteControl.hook.toggleAria' });
    expect(within(document.getElementById('cindy-im-slack')!).getByRole('status').textContent).toBe(
      retained ? 'settings.remoteControl.hook.status.connected' : 'settings.remoteControl.hook.statusUnbound',
    );
  });

  it.each(['telegram', 'x', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap'])('binds the %s switch to its provider search target', async (provider) => {
    ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK,
      x: { ...BASE_HOOK.x, url: 'wss://x.example.test' },
      feishu: { ...BASE_HOOK.feishu, url: 'wss://feishu.example.test' },
      discord: { ...BASE_HOOK.discord, url: 'wss://telegram-hook.example.test/discord' },
      wecom: { ...BASE_HOOK.wecom, url: 'wss://feishu-hook.example.test/wecom' },
      dingtalk: { ...BASE_HOOK.dingtalk, url: 'wss://feishu-hook.example.test/dingtalk' },
      taptap: { ...BASE_HOOK.taptap, url: 'wss://feishu-hook.example.test/taptap' },
    } });
    render(<HookConnectionsSection />);
    const toggle = await screen.findByRole('switch', { name: `settings.remoteControl.hook.${provider}.toggleAria` });
    const entry = resolveSettingsSearchEntry('im-bot', toggle.getAttribute('data-setting-id'));
    expect(entry?.id).toBe(`imBot.cindy.${provider}`);
    expect(document.getElementById(entry!.targetId)?.contains(toggle)).toBe(true);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    prefsReload.mockClear();
    tCalls.length = 0;
    authUser.current = null;
    resetXUsageNoticeMemoryState();
    ipc.onStatusChanged.mockReturnValue(() => {});
    ipc.setEnabled.mockResolvedValue({ hook: BASE_HOOK });
    ipc.setLifecycleAnnouncement.mockResolvedValue({ hook: BASE_HOOK });
    ipc.providerBindRevoke.mockResolvedValue({ hook: BASE_HOOK });
    ipc.addBinding.mockResolvedValue({ hook: BASE_HOOK });
    ipc.rebindTeam.mockResolvedValue({ hook: BASE_HOOK });
    ipc.cancelPendingBind.mockResolvedValue({ hook: BASE_HOOK });
    ipc.revokeTeam.mockResolvedValue({ hook: BASE_HOOK });
    ipc.openProviderAction.mockResolvedValue(undefined);
    ipc.imDefaultSettingsGet.mockResolvedValue({ isCustomized: false, customizedKeys: [] });
    ipc.imDefaultSettingsReset.mockResolvedValue({ isCustomized: false, customizedKeys: [] });
    dialog.confirm.mockResolvedValue(true);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      hookControl: {
        get: ipc.get,
        onStatusChanged: ipc.onStatusChanged,
        setEnabled: ipc.setEnabled,
        setLifecycleAnnouncement: ipc.setLifecycleAnnouncement,
        setSlackCommunications: ipc.setSlackCommunications,
        providerBindStart: ipc.providerBindStart,
        setProviderEnabled: ipc.setProviderEnabled,
        providerBindCancel: ipc.providerBindCancel,
        providerBindRevoke: ipc.providerBindRevoke,
        providerBindConfirm: ipc.providerBindConfirm,
        providerBindSelect: ipc.providerBindSelect,
        addBinding: ipc.addBinding,
        rebindTeam: ipc.rebindTeam,
        cancelPendingBind: ipc.cancelPendingBind,
        revokeTeam: ipc.revokeTeam,
        openProviderAction: ipc.openProviderAction,
        setProviderDefaultWorkspace: ipc.setProviderDefaultWorkspace,
        addProject: ipc.addProject,
        removeProject: ipc.removeProject,
        setXCompanion: ipc.setXCompanion,
      },
      maker: {
        imDefaultSettingsGet: ipc.imDefaultSettingsGet,
        imDefaultSettingsReset: ipc.imDefaultSettingsReset,
      },
      openExternal: ipc.openExternal,
      showOpenDirectoryDialog: ipc.showOpenDirectoryDialog,
      pluginMarket: { lookup: ipc.pluginMarketLookup },
    };
  });

  afterEach(() => cleanup());

  it('assigns and removes X without disconnecting the account', async () => {
    const unbound = { ...BASE_HOOK, x: { ...BASE_HOOK.x, url: 'wss://x.example.test' } };
    const bound = { ...unbound, x: { ...unbound.x, companionBotId: 'bot-fixture' } };
    ipc.get.mockResolvedValue({ hook: unbound });
    ipc.setXCompanion.mockResolvedValueOnce({ hook: bound }).mockResolvedValueOnce({ hook: unbound });
    render(<HookConnectionsSection companion={{ id: 'bot-fixture', name: 'Fixture' }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.officialX.bind' }));
    await waitFor(() => expect(ipc.setXCompanion).toHaveBeenCalledWith('bot-fixture', null));
    expect(screen.queryByRole('button', { name: SLACK_CARD })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.officialX.remove' }));
    await waitFor(() => expect(ipc.setXCompanion).toHaveBeenLastCalledWith(null, 'bot-fixture'));
    expect(ipc.providerBindRevoke).not.toHaveBeenCalled();
  });

  it('can remove an orphaned assignment from the global X settings', async () => {
    const unbound = { ...BASE_HOOK, x: { ...BASE_HOOK.x, url: 'wss://x.example.test' } };
    ipc.get.mockResolvedValue({ hook: { ...unbound, x: { ...unbound.x, companionBotId: 'deleted-bot' } } });
    ipc.setXCompanion.mockResolvedValue({ hook: unbound });
    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.officialX.remove' }));
    await waitFor(() => expect(ipc.setXCompanion).toHaveBeenCalledWith(null, 'deleted-bot'));
    expect(ipc.providerBindRevoke).not.toHaveBeenCalled();
  });

  it('keeps the X assignment unchanged when confirmation is cancelled', async () => {
    ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, x: { ...BASE_HOOK.x, url: 'wss://x.example.test' } } });
    dialog.confirm.mockResolvedValue(false);
    render(<HookConnectionsSection companion={{ id: 'bot-fixture', name: 'Fixture' }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'bots.channels.officialX.bind' }));
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalled());
    expect(ipc.setXCompanion).not.toHaveBeenCalled();
  });

  it('never leaks shared projects or pointer into companion mode even when official bots are enabled', async () => {
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        enabled: true,
        status: 'connected',
        workspaces: { cindy: '/code/cindy' },
        feishu: { ...BASE_HOOK.feishu, enabled: true, status: 'connected' },
        x: { ...BASE_HOOK.x, url: 'wss://x.example.test', enabled: true, status: 'connected', companionBotId: null },
      },
    });
    render(<HookConnectionsSection companion={{ id: 'bot-fixture', name: 'Fixture' }} />);
    await screen.findByRole('button', { name: 'bots.channels.officialX.bind' });
    expect(screen.queryByText('settings.remoteControl.hook.form.workspacesCardTitle')).toBeNull();
    expect(screen.queryByText('settings.remoteControl.hook.form.sharedSettingsPointer')).toBeNull();
  });

  it('项目与模型区块整页只有一处, 不随开启的机器人数量重复', async () => {
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        enabled: true,
        status: 'connected',
        workspaces: { cindy: '/code/cindy' },
        telegram: { ...BASE_HOOK.telegram, enabled: true, status: 'connected' },
      },
    });

    render(<HookConnectionsSection />);
    await screen.findByText('settings.remoteControl.hook.form.workspacesCardTitle');
    await expandChannelCard(SLACK_CARD);
    await expandChannelCard(TELEGRAM_CARD);

    expect(screen.getAllByText('settings.remoteControl.hook.form.workspacesCardTitle')).toHaveLength(1);
    expect(screen.getAllByRole('radiogroup')).toHaveLength(1);
    const aliases = new Set(
      workspacePrefsEditor.render.mock.calls.map(([props]) => (props as { alias: string }).alias),
    );
    expect([...aliases].sort()).toEqual(['chat', 'cindy']);
  });

  it.each([
    ['no IM plugin', null, false],
    ['a disabled IM plugin', false, false],
    ['an enabled IM plugin', true, true],
  ] as const)('with every official bot off and %s, shows 项目与模型: %s', async (_case, enabled, visible) => {
    ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, telegram: { ...BASE_HOOK.telegram, enabled: false, status: 'disabled' } } });
    installedGhosts.current = enabled === null ? [] : [{ enabled, iconDataUrl: undefined,
      manifest: { id: 'wechat', name: 'WeChat', imEntrance: true, agent: { tasks: true, targets: true } } }];
    try {
      render(<HookConnectionsSection projectsOnly />);
      await waitFor(() => expect(ipc.get).toHaveBeenCalled());
      await act(async () => {});
      expect(screen.queryByText('settings.remoteControl.hook.form.workspacesCardTitle') !== null).toBe(visible);
      expect(screen.queryByText('settings.remoteControl.hook.form.workspacesCardDescriptionWithPlugins') !== null).toBe(visible);
      expect(screen.queryByRole('button', { name: TELEGRAM_CARD })).toBeNull();
    } finally { installedGhosts.current = []; }
  });

  it('expands an official channel selected by settings search', async () => {
    ipc.get.mockResolvedValue({ hook: BASE_HOOK });

    render(
      <SettingsSearchNavigationContext.Provider
        value={{
          entry: {
            id: 'imBot.cindy.telegram',
            tab: 'im-bot',
            targetId: 'cindy-im-telegram',
            titleKey: 'settings.tina.prefs.providerTelegram',
            sectionKey: 'settings.imBot.groups.cindy',
          },
          activation: 1,
        }}
      >
        <HookConnectionsSection />
      </SettingsSearchNavigationContext.Provider>,
    );

    expect((await screen.findByRole('button', { name: TELEGRAM_CARD })).getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  it.each([true, false])('displaced workspace communications toggle (%s) never invokes Bot rebind or revoke', async (enabled) => {
    const row = { teamId: 'T1', teamName: 'Workspace', slackUserId: 'U1', slackUserName: 'tester', displaced: true, communicationsEnabled: enabled };
    const view: SlackHookView = { ...BASE_HOOK, enabled: true, status: 'connected', serverMultiTeam: true, serverSlackCommunications: true, bindings: [row] };
    ipc.get.mockResolvedValue({ hook: view });
    let finishCommunications!: (result: { hook: SlackHookView }) => void;
    ipc.setSlackCommunications.mockReturnValue(new Promise<{ hook: SlackHookView }>((resolve) => {
      finishCommunications = resolve;
    }));
    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    const toggle = await screen.findByRole('switch', { name: 'settings.remoteControl.hook.multi.localCommunications' });
    const entry = resolveSettingsSearchEntry('im-bot', toggle.getAttribute('data-setting-id'));
    expect(entry?.id).toBe('imBot.cindy.slack');
    expect(document.getElementById(entry!.targetId)?.contains(toggle)).toBe(true);
    const masterToggle = screen.getByRole('switch', { name: 'settings.remoteControl.hook.toggleAria' });
    expect(masterToggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.getAttribute('aria-checked')).toBe(String(enabled));
    fireEvent.click(toggle);
    await waitFor(() => expect(ipc.setSlackCommunications).toHaveBeenCalledWith('T1', !enabled));
    expect(masterToggle.getAttribute('aria-checked')).toBe('true');
    expect((masterToggle as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(masterToggle);
    expect(ipc.setEnabled).not.toHaveBeenCalled();
    await act(async () => {
      finishCommunications({ hook: { ...view, bindings: [{ ...row, communicationsEnabled: !enabled }] } });
    });
    await waitFor(() => expect((masterToggle as HTMLButtonElement).disabled).toBe(false));
    expect(toggle.getAttribute('aria-checked')).toBe(String(!enabled));
    fireEvent.click(masterToggle);
    await waitFor(() => expect(ipc.setEnabled).toHaveBeenCalledWith(false));
    expect(ipc.rebindTeam).not.toHaveBeenCalled();
    expect(ipc.revokeTeam).not.toHaveBeenCalled();
  });

  it.each([true, false])('workspace removal confirmation reflects device communications support (%s)', async (supported) => {
    const row = { teamId: 'T1', teamName: 'Workspace', slackUserId: 'U1', slackUserName: 'tester', displaced: true, communicationsEnabled: true };
    ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, enabled: true, status: 'connected', serverMultiTeam: true, serverSlackCommunications: supported, bindings: [row] } });
    dialog.confirm.mockResolvedValue(false);
    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.remoteControl.hook.multi.removeAria' }));
    expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: supported ? 'settings.remoteControl.hook.multi.removeCommunicationsConfirmDescription' : 'settings.remoteControl.hook.multi.removeDisplacedConfirmDescription',
    }));
    expect(ipc.revokeTeam).not.toHaveBeenCalled();
  });

  it('shows the lifecycle notification switch only after Slack is bound and persists changes', async () => {
    const boundHook: SlackHookView = {
      ...BASE_HOOK,
      enabled: true,
      status: 'connected',
      binding: {
        state: 'confirmed',
        slackUserId: 'U1',
        slackUserName: 'alice',
        message: null,
        authorizeUrl: null,
        reason: null,
        installUrl: null,
        teamName: 'Acme',
      },
    };
    ipc.get.mockResolvedValue({ hook: boundHook });
    ipc.setLifecycleAnnouncement.mockResolvedValue({
      hook: { ...boundHook, lifecycleAnnouncement: true },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);

    fireEvent.click(
      await screen.findByRole('switch', {
        name: 'settings.remoteControl.hook.lifecycleAnnouncement.label',
      }),
    );

    await waitFor(() => expect(ipc.setLifecycleAnnouncement).toHaveBeenCalledWith(true));
  });

  it('uses a localized fallback when persisting the lifecycle preference fails', async () => {
    const boundHook: SlackHookView = {
      ...BASE_HOOK,
      enabled: true,
      status: 'connected',
      binding: {
        state: 'confirmed',
        slackUserId: 'U1',
        slackUserName: 'alice',
        message: null,
        authorizeUrl: null,
        reason: null,
        installUrl: null,
        teamName: 'Acme',
      },
    };
    ipc.get.mockResolvedValue({ hook: boundHook });
    ipc.setLifecycleAnnouncement.mockRejectedValue(
      new Error('[INTERNAL] failed to persist Slack lifecycle notification preference'),
    );

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('switch', {
        name: 'settings.remoteControl.hook.lifecycleAnnouncement.label',
      }),
    );

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('settings.remoteControl.hook.toast.actionFailed'),
    );
  });

  it('offers an explicit link action when Telegram is enabled but unbound', async () => {
    ipc.get.mockResolvedValue({ hook: BASE_HOOK });
    ipc.providerBindStart.mockResolvedValue({ hook: BASE_HOOK });

    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.telegram.connect',
      }),
    );

    await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledOnce());
  });

  it('keeps the deep-link actions visible while Telegram binding is pending', async () => {
    const hook: SlackHookView = {
      ...BASE_HOOK,
      telegram: {
        ...BASE_HOOK.telegram,
        binding: {
          provider: 'telegram',
          state: 'pending',
          attemptId: 'attempt-1',
          bindingId: null,
          principalId: 'telegram-user-1',
          principalName: 'Cindy User',
          scopeId: 'bot-1',
          scopeName: 'cindy_example_bot',
          connectUrl: 'https://t.me/cindy_example_bot?start=one-time-token',
          bindCode: null,
          expiresAt: Date.now() + 60_000,
          reason: null,
          remediationUrl: null,
          actions: ['open_connect_url', 'copy_connect_url', 'cancel'],
        },
      },
    };
    ipc.get.mockResolvedValue({ hook });

    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);

    const openButton = await screen.findByRole('button', {
      name: 'settings.remoteControl.hook.telegram.openApp',
    });
    expect(
      screen.getByRole('button', { name: 'settings.remoteControl.hook.binding.copyLink' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'settings.remoteControl.hook.telegram.cancel' }),
    ).toBeTruthy();

    fireEvent.click(openButton);
    await waitFor(() => expect(ipc.openProviderAction).toHaveBeenCalledWith('telegram', 'connect'));
  });

  it('hides the X and Feishu cards entirely while the endpoint manifest leaves their URLs empty', async () => {
    ipc.get.mockResolvedValue({ hook: BASE_HOOK });

    render(<HookConnectionsSection />);
    await screen.findByRole('button', { name: TELEGRAM_CARD });

    expect(screen.queryByRole('button', { name: X_CARD })).toBeNull();
    expect(screen.queryByRole('button', { name: FEISHU_CARD })).toBeNull();
  });

  it('links through the existing action and targets each store account independently', async () => {
    const first: NonNullable<SlackHookView['feishu']['binding']> = {
      provider: 'feishu', state: 'confirmed', attemptId: null, bindingId: 'alice-binding',
      principalId: 'ou_alice', principalName: 'Alice', tenantKey: 'tenant-a', tenantName: 'Feishu Acme', scopeId: 'cli_store', scopeName: 'Cindy',
      connectUrl: null, bindCode: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke', 'select_device'],
    };
    const second = { ...first, bindingId: 'bob-binding', principalId: 'ou_bob', principalName: 'Bob', tenantKey: 'tenant-b', tenantName: 'Feishu Beta' };
    const hook: SlackHookView = { ...BASE_HOOK, feishu: { ...BASE_HOOK.feishu,
      enabled: true, available: true, status: 'connected', url: 'wss://feishu.example.test',
      multiBindAvailable: true, binding: first, bindings: [first, second],
    } };
    ipc.get.mockResolvedValue({ hook }); ipc.providerBindStart.mockResolvedValue({ hook });
    let finishSelection!: (value: { hook: SlackHookView }) => void;
    ipc.providerBindSelect.mockImplementation(() => new Promise((resolve) => { finishSelection = resolve; }));
    ipc.providerBindRevoke.mockResolvedValue({ hook });
    dialog.confirm.mockResolvedValue(true);
    const entry = resolveSettingsSearchEntry('im-bot', 'imBot.cindy.feishu.workingDevice');
    render(<SettingsSearchNavigationContext.Provider value={{ entry, activation: 1 }}>
      <HookConnectionsSection />
    </SettingsSearchNavigationContext.Provider>);
    await screen.findByText('Alice'); expect(screen.getByText('Bob')).toBeTruthy();
    expect(tCalls).toContainEqual({ key: 'settings.remoteControl.hook.feishu.connectionTenant', vars: { tenant: 'Feishu Acme' } });
    expect(tCalls).toContainEqual({ key: 'settings.remoteControl.hook.feishu.connectionTenant', vars: { tenant: 'Feishu Beta' } });
    expect(screen.queryByText(/tenant-[ab]/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.remoteControl.hook.feishu.connect' }));
    await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledWith('feishu'));
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.remoteControl.hook.feishu.setWorkingDevice' })[1]!);
    await waitFor(() => expect(ipc.providerBindSelect).toHaveBeenCalledWith('feishu', 'bob-binding'));
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.remoteControl.hook.feishu.unlink' })[0]!);
    await waitFor(() => expect(ipc.providerBindRevoke).toHaveBeenCalledWith('feishu', 'alice-binding'));
    await act(async () => finishSelection({ hook }));
    expect(toast.success).toHaveBeenCalledWith('settings.remoteControl.hook.feishu.workingDeviceSet');
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.remoteControl.hook.feishu.unlink' })[1]!);
    await waitFor(() => expect(ipc.providerBindRevoke).toHaveBeenCalledWith('feishu', 'bob-binding'));
    const listener = ipc.onStatusChanged.mock.calls[0]![0];
    await act(async () => listener({ ...hook, feishu: { ...hook.feishu, binding: { ...first,
      state: 'pending', bindingId: null, principalId: null, principalName: null, attemptId: 'new-auth',
      actions: ['cancel'], expiresAt: Date.now() + 60_000 }, bindings: [first] } }));
    expect(screen.getByText('Alice')).toBeTruthy(); expect(screen.queryByText('Bob')).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.remoteControl.hook.feishu.cancel' })).toBeTruthy();
    await act(async () => listener({ ...hook, feishu: { ...hook.feishu,
      binding: { ...first, state: 'failed', bindingId: null, principalId: null, attemptId: 'new-auth', reason: 'denied', actions: ['retry'] },
      bindings: [first] } }));
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getAllByText('settings.remoteControl.hook.feishu.status.failed').length).toBeGreaterThan(0);
  });

  it('shows the working computer per account and hides selection on this computer', async () => {
    const first: NonNullable<SlackHookView['feishu']['binding']> = {
      provider: 'feishu', state: 'confirmed', attemptId: null, bindingId: 'first', principalId: 'alice', principalName: 'Alice',
      scopeId: 'cli_a000000000000001', scopeName: 'Cindy', connectUrl: null, bindCode: null, expiresAt: null, reason: null, remediationUrl: null,
      actions: ['select_device', 'revoke'], workingDevice: { name: 'My Mac', isCurrent: true },
    };
    const second = { ...first, bindingId: 'second', principalId: 'bob', principalName: 'Bob', workingDevice: { name: 'Office PC', isCurrent: false } };
    const hook: SlackHookView = { ...BASE_HOOK, feishu: { ...BASE_HOOK.feishu, enabled: true, available: true, status: 'connected', multiBindAvailable: true,
      applications: [{ appId: 'cli_a000000000000001', brand: 'feishu', appType: 'store', botName: 'Cindy', organization: null }], binding: first, bindings: [first, second] } };
    ipc.get.mockResolvedValue({ hook }); ipc.providerBindSelect.mockResolvedValue({ hook });
    const entry = resolveSettingsSearchEntry('im-bot', 'imBot.cindy.feishu.workingDevice');
    render(<SettingsSearchNavigationContext.Provider value={{ entry, activation: 1 }}><HookConnectionsSection /></SettingsSearchNavigationContext.Provider>);
    await screen.findByText('Alice');
    const action = 'settings.remoteControl.hook.feishu.setWorkingDevice';
    expect(screen.getAllByRole('button', { name: action })).toHaveLength(1);
    expect(screen.getByText('· settings.remoteControl.hook.feishu.workingDeviceThisComputer')).toBeTruthy();
    expect(tCalls).toContainEqual({ key: 'settings.remoteControl.hook.feishu.workingDeviceLabel', vars: { name: 'Office PC' } });
    fireEvent.click(screen.getByRole('button', { name: action }));
    await waitFor(() => expect(ipc.providerBindSelect).toHaveBeenCalledWith('feishu', 'second'));
    const listener = ipc.onStatusChanged.mock.calls[0]![0];
    await act(async () => listener({ ...hook, feishu: { ...hook.feishu, bindings: [first, { ...second, workingDevice: { name: 'My Mac', isCurrent: true } }] } }));
    expect(screen.queryByRole('button', { name: action })).toBeNull();
    await act(async () => listener({ ...hook, feishu: { ...hook.feishu, available: false, applications: [], bindings: [], binding: null } }));
    expect(screen.queryByText('settings.remoteControl.hook.feishu.disabledHint')).toBeNull();
    expect(screen.getByText('settings.remoteControl.hook.feishu.unavailableHint')).toBeTruthy();
    expect(screen.queryByText('Alice')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.remoteControl.hook.feishu.connect' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.remoteControl.hook.feishu.connectBot' })).toBeNull();
    expect(ipc.get).toHaveBeenCalledTimes(1);
  });

  it('shows both bot names and sends link/open actions to the chosen application', async () => {
    authUser.current = { membershipKind: 'org', orgSlug: 'org-acme', orgName: 'Cindy organization' };
    const account: NonNullable<SlackHookView['feishu']['binding']> = {
      provider: 'feishu', state: 'confirmed', attemptId: null, bindingId: 'org-binding',
      principalId: 'org-user', principalName: 'Alice', scopeId: 'cli_org', scopeName: 'Acme bot',
      connectUrl: null, bindCode: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke', 'select_device'],
    };
    const hook: SlackHookView = { ...BASE_HOOK, feishu: { ...BASE_HOOK.feishu,
      enabled: true, available: true, status: 'connected', multiBindAvailable: true, binding: account, bindings: [account],
      applications: [
        { appId: 'cli_store', brand: 'feishu', appType: 'store', botName: 'Cindy Official', organization: 'org-acme' },
        { appId: 'cli_org', brand: 'feishu', appType: 'self_built', botName: 'Acme bot', organization: 'org-acme', tenantName: 'Feishu Acme' },
      ],
    } };
    ipc.get.mockResolvedValue({ hook }); ipc.providerBindStart.mockResolvedValue({ hook });
    ipc.openProviderAction.mockResolvedValue(undefined);
    const entry = resolveSettingsSearchEntry('im-bot', 'imBot.cindy.feishu.workingDevice');
    render(<SettingsSearchNavigationContext.Provider value={{ entry, activation: 1 }}><HookConnectionsSection /></SettingsSearchNavigationContext.Provider>);
    await screen.findByText('Cindy Official'); expect(screen.getByText('Acme bot')).toBeTruthy();
    expect(screen.getByText('settings.remoteControl.hook.feishu.appType.self_built · Feishu Acme')).toBeTruthy();
    expect(screen.queryByText(/org-acme/)).toBeNull();
    expect(screen.queryByText(/Cindy organization/)).toBeNull();
    expect(screen.queryByText('cli_store')).toBeNull();
    expect(within(screen.getByRole('group', { name: 'Cindy Official' })).getByRole('status').textContent).toBe('settings.remoteControl.hook.feishu.status.none');
    expect(tCalls).toContainEqual({ key: 'settings.remoteControl.hook.feishu.linkedBotsSummary', vars: { bots: 1, accounts: 1 } });
    expect(screen.getAllByRole('button', { name: 'settings.remoteControl.hook.feishu.connectBot' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'settings.remoteControl.hook.feishu.connectBot' }));
    await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledWith('feishu', 'cli_store'));
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.remoteControl.hook.feishu.openBot' })[1]!);
    await waitFor(() => expect(ipc.openProviderAction).toHaveBeenCalledWith('feishu', 'provider', 'cli_org'));
    const listener = ipc.onStatusChanged.mock.calls[0]![0];
    await act(async () => listener({ ...hook, feishu: { ...hook.feishu, binding: {
      ...account, scopeId: 'cli_store', state: 'pending', bindingId: null, attemptId: 'store-append',
      actions: ['cancel'], bindCode: 'TEST-CODE', expiresAt: Date.now() + 60_000 } } }));
    expect(screen.getAllByRole('button', { name: 'settings.remoteControl.hook.feishu.openBot' })).toHaveLength(2);
    expect(within(screen.getByRole('group', { name: 'Cindy Official' })).getByRole('status').textContent).toBe('settings.remoteControl.hook.authorizing');
    await act(async () => listener({ ...hook, feishu: { ...hook.feishu, binding: {
      ...account, scopeId: 'cli_store', state: 'failed', bindingId: null, reason: 'denied', actions: ['retry'] } } }));
    expect(within(screen.getByRole('group', { name: 'Cindy Official' })).getByRole('status').textContent).toBe('settings.remoteControl.hook.feishu.status.failed');
    expect(screen.getByText('Alice')).toBeTruthy();
    const storeAccount = { ...account, scopeId: 'cli_store', bindingId: 'store-account', principalId: 'store-user', principalName: 'Bob' };
    const linked = { ...hook, feishu: { ...hook.feishu, binding: storeAccount, bindings: [account, storeAccount] } };
    await act(async () => listener(linked));
    const addAccount = within(screen.getByRole('group', { name: 'Cindy Official' })).getByRole('button', { name: 'settings.remoteControl.hook.feishu.linkAnotherAccount' });
    fireEvent.click(addAccount);
    expect(ipc.providerBindStart).toHaveBeenLastCalledWith('feishu', 'cli_store');
    expect(tCalls).toContainEqual({ key: 'settings.remoteControl.hook.feishu.linkedBotsSummary', vars: { bots: 2, accounts: 2 } });
    await act(async () => listener({ ...linked, feishu: { ...linked.feishu, multiBindAvailable: false } }));
    expect(screen.queryByRole('button', { name: 'settings.remoteControl.hook.feishu.linkAnotherAccount' })).toBeNull();
    await act(async () => listener({ ...hook, feishu: { ...hook.feishu, status: 'error', lastError: 'TLS connection failed' } }));
    expect(screen.getByText('TLS connection failed')).toBeTruthy();
    await act(async () => listener({ ...hook, feishu: { ...hook.feishu, applications: hook.feishu.applications!.map((app) => ({ ...app, tenantName: null })) } }));
    expect(screen.getByText('settings.remoteControl.hook.feishu.appType.self_built')).toBeTruthy();
    expect(screen.queryByText(/org-acme/)).toBeNull();
    expect(screen.queryByText(/Cindy organization/)).toBeNull();
  });

  it('offers only allowed bots and keeps every first-link action scoped to its bot', async () => {
    const apps = [
      { appId: 'cli_org_a', brand: 'feishu' as const, appType: 'self_built' as const, botName: 'Acme bot', organization: 'Acme' },
      { appId: 'cli_org_b', brand: 'feishu' as const, appType: 'self_built' as const, botName: 'Beta bot', organization: 'Beta' },
    ];
    const hook: SlackHookView = { ...BASE_HOOK, feishu: { ...BASE_HOOK.feishu, enabled: true, available: true,
      status: 'connected', applications: apps, binding: null, bindings: [], multiBindAvailable: true } };
    ipc.get.mockResolvedValue({ hook }); ipc.providerBindStart.mockResolvedValue({ hook });
    const entry = resolveSettingsSearchEntry('im-bot', 'imBot.cindy.feishu.workingDevice');
    render(<SettingsSearchNavigationContext.Provider value={{ entry, activation: 1 }}><HookConnectionsSection /></SettingsSearchNavigationContext.Provider>);
    await screen.findByText('settings.remoteControl.hook.feishu.chooseBot');
    expect(screen.queryByText('Cindy Official')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'settings.remoteControl.hook.feishu.connectBot' })).toHaveLength(2);
    expect(ipc.providerBindStart).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('group', { name: 'Beta bot' })).getByRole('button', { name: 'settings.remoteControl.hook.feishu.connectBot' }));
    await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledWith('feishu', 'cli_org_b'));
    const listener = ipc.onStatusChanged.mock.calls[0]![0];
    await act(async () => listener({ ...hook, feishu: { ...hook.feishu, applications: [
      ...apps, { appId: 'cli_store', brand: 'feishu', appType: 'store', botName: 'Cindy Official', organization: null },
    ] } }));
    expect(screen.getByRole('group', { name: 'Cindy Official' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'settings.remoteControl.hook.feishu.connectBot' })).toHaveLength(3);
  });

  it.each(['success', 'failure', 'old-server', 'unlink'] as const)('offers a concise working-computer action with a confirmed result: %s', async (outcome) => {
    const hook: SlackHookView = { ...BASE_HOOK, feishu: { ...BASE_HOOK.feishu,
      enabled: true, available: true, status: 'connected', url: 'wss://feishu.example.test',
      binding: { provider: 'feishu', state: 'confirmed', attemptId: null, bindingId: 'local-feishu',
        principalId: 'ou_user', principalName: 'Alice', scopeId: 'cli_a000000000000001', scopeName: 'Cindy',
        connectUrl: null, bindCode: null, expiresAt: null, reason: null, remediationUrl: null,
        actions: outcome === 'old-server' ? ['revoke'] : ['revoke', 'select_device'] },
    } };
    ipc.get.mockResolvedValue({ hook });
    let resolve!: (value: { hook: SlackHookView }) => void; let reject!: (error: Error) => void;
    ipc.providerBindSelect.mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no; }));
    const entry = resolveSettingsSearchEntry('im-bot', 'imBot.cindy.feishu.workingDevice');
    render(<SettingsSearchNavigationContext.Provider value={{ entry, activation: 1 }}>
      <HookConnectionsSection />
    </SettingsSearchNavigationContext.Provider>);
    await screen.findByRole('switch', { name: 'settings.remoteControl.hook.feishu.toggleAria' });
    const name = 'settings.remoteControl.hook.feishu.setWorkingDevice';
    if (outcome === 'old-server') { expect(screen.queryByRole('button', { name })).toBeNull(); return; }
    const button = await screen.findByRole('button', { name });
    expect(resolveSettingsSearchEntry('im-bot', button.getAttribute('data-setting-id'))?.targetId).toBe(button.id);
    fireEvent.click(button);
    expect(ipc.providerBindSelect).toHaveBeenCalledWith('feishu');
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    if (outcome === 'unlink') {
      ipc.providerBindRevoke.mockResolvedValue({ hook });
      fireEvent.click(screen.getByRole('button', { name: 'settings.remoteControl.hook.feishu.unlink' }));
      await waitFor(() => expect(ipc.providerBindRevoke).toHaveBeenCalledWith('feishu'));
      await act(async () => { resolve({ hook }); });
      expect(button.hasAttribute('disabled')).toBe(false);
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    } else if (outcome === 'success') {
      resolve({ hook });
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('settings.remoteControl.hook.feishu.workingDeviceSet'));
    } else {
      reject(new Error('server unavailable'));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.remoteControl.hook.toast.actionFailed'));
      expect(toast.success).not.toHaveBeenCalled();
    }
  });

  it('shows the Feishu bind code with a copy action next to the authorize-page actions while pending', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const hook: SlackHookView = {
      ...BASE_HOOK,
      feishu: {
        enabled: true,
        url: 'ws://127.0.0.1:8794',
        status: 'connected',
        lastError: null,
        available: true,
        capabilityPending: false,
        defaultWorkspace: null,
        binding: {
          provider: 'feishu',
          state: 'pending',
          attemptId: 'attempt-f1',
          bindingId: null,
          principalId: null,
          principalName: null,
          scopeId: 'cli_a000000000000001',
          scopeName: 'Cindy',
          connectUrl:
            'https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=cli_a000000000000001&redirect_uri=https%3A%2F%2Fexample.test%2Fcb&state=st',
          bindCode: '7KQ4-M2XD',
          expiresAt: Date.now() + 60_000,
          reason: null,
          remediationUrl: null,
          actions: ['open_connect_url', 'copy_connect_url', 'copy_bind_code', 'cancel'],
        },
      },
    };
    ipc.get.mockResolvedValue({ hook });

    render(<HookConnectionsSection />);
    await expandChannelCard(FEISHU_CARD);

    const openButton = await screen.findByRole('button', {
      name: 'settings.remoteControl.hook.feishu.openApp',
    });
    expect(
      screen.getByRole('button', { name: 'settings.remoteControl.hook.binding.copyLink' }),
    ).toBeTruthy();
    expect(screen.getByText('7KQ4-M2XD')).toBeTruthy();
    expect(screen.getByText('settings.remoteControl.hook.feishu.bindCode.hint')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.remoteControl.hook.feishu.bindCode.copy' }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('7KQ4-M2XD'));
    expect(toast.success).toHaveBeenCalledWith('settings.remoteControl.hook.feishu.bindCode.copied');

    fireEvent.click(openButton);
    await waitFor(() => expect(ipc.openProviderAction).toHaveBeenCalledWith('feishu', 'connect'));
  });

  it('Discord: 端点下发前不显示; 关联中醒目显示关联码, 关联后显示账号与动作', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    let pushStatus!: (view: SlackHookView) => void;
    ipc.onStatusChanged.mockImplementation((listener) => { pushStatus = listener; return () => {}; });
    ipc.get.mockResolvedValue({ hook: BASE_HOOK });
    render(<HookConnectionsSection />);
    await screen.findByRole('switch', { name: 'settings.remoteControl.hook.telegram.toggleAria' });
    expect(document.getElementById('cindy-im-discord')).toBeNull();

    const appId = '100000000000000001';
    const pendingBinding = {
      provider: 'discord' as const,
      state: 'pending' as const,
      attemptId: 'attempt-d1',
      bindingId: null,
      principalId: null,
      principalName: null,
      scopeId: appId,
      scopeName: null,
      connectUrl: `https://discord.com/oauth2/authorize?client_id=${appId}`,
      bindCode: 'K7Q4-M2XD',
      expiresAt: Date.now() + 60_000,
      reason: null,
      remediationUrl: null,
      actions: ['copy_bind_code', 'open_connect_url', 'copy_connect_url', 'cancel'],
    };
    const discordView = {
      enabled: true,
      url: 'wss://telegram-hook.example.test/discord',
      status: 'connected' as const,
      lastError: null,
      available: true,
      capabilityPending: false,
      defaultWorkspace: null,
      binding: pendingBinding,
    };
    await act(async () => pushStatus({ ...BASE_HOOK, discord: discordView }));
    await expandChannelCard(DISCORD_CARD);
    const card = within(document.getElementById('cindy-im-discord')!);
    const addApp = await card.findByRole('button', { name: 'settings.remoteControl.hook.discord.openApp' });
    const code = card.getByText('K7Q4-M2XD');
    expect(code.compareDocumentPosition(addApp) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.getByText('settings.remoteControl.hook.discord.bindCode.hint')).toBeTruthy();
    expect(card.getAllByText('settings.remoteControl.hook.discord.status.pending')).toHaveLength(2);
    fireEvent.click(card.getByRole('button', { name: 'settings.remoteControl.hook.discord.bindCode.copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('K7Q4-M2XD'));
    expect(toast.success).toHaveBeenCalledWith('settings.remoteControl.hook.discord.bindCode.copied');
    fireEvent.click(addApp);
    await waitFor(() => expect(ipc.openProviderAction).toHaveBeenCalledWith('discord', 'connect'));

    await act(async () => pushStatus({ ...BASE_HOOK, discord: { ...discordView, binding: {
      ...pendingBinding, state: 'confirmed', attemptId: null, bindingId: 'binding-d1',
      principalId: '200000000000000002', principalName: 'cindy_user', connectUrl: null, bindCode: null,
      expiresAt: null, actions: ['revoke', 'open_provider', 'add_to_group'],
    } } }));
    expect(card.queryByText('K7Q4-M2XD')).toBeNull();
    expect(tCalls).toContainEqual({ key: 'settings.remoteControl.hook.discord.status.confirmed', vars: { user: 'cindy_user', bot: '' } });
    fireEvent.click(card.getByRole('button', { name: 'settings.remoteControl.hook.discord.addToGroup' }));
    fireEvent.click(card.getByRole('button', { name: 'settings.remoteControl.hook.discord.openBot' }));
    await waitFor(() => expect(ipc.openProviderAction).toHaveBeenCalledWith('discord', 'add-to-group'));
    expect(ipc.openProviderAction).toHaveBeenCalledWith('discord', 'provider');
    expect(card.getByRole('button', { name: 'settings.remoteControl.hook.discord.unlink' })).toBeTruthy();
  });

  it('企业微信(组织): 端点下发前不显示; 关联中只给关联码, 不出现任何链接按钮; 关联后只能解绑', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    let pushStatus!: (view: SlackHookView) => void;
    ipc.onStatusChanged.mockImplementation((listener) => { pushStatus = listener; return () => {}; });
    ipc.get.mockResolvedValue({ hook: BASE_HOOK });
    render(<HookConnectionsSection />);
    await screen.findByRole('switch', { name: 'settings.remoteControl.hook.telegram.toggleAria' });
    expect(document.getElementById('cindy-im-wecom')).toBeNull();

    const pendingBinding = {
      provider: 'wecom' as const,
      state: 'pending' as const,
      attemptId: 'attempt-w1',
      bindingId: null,
      principalId: null,
      principalName: null,
      scopeId: 'aib-bot-1',
      scopeName: 'Org',
      connectUrl: null,
      bindCode: 'K7Q4-M2XD',
      expiresAt: Date.now() + 60_000,
      reason: null,
      remediationUrl: null,
      actions: ['copy_bind_code', 'cancel'],
    };
    const wecomView = {
      enabled: true,
      url: 'wss://feishu-hook.example.test/wecom',
      status: 'connected' as const,
      lastError: null,
      available: true,
      capabilityPending: false,
      defaultWorkspace: null,
      binding: pendingBinding,
    };
    ipc.providerBindCancel.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: { ...wecomView, binding: null } } });
    await act(async () => pushStatus({ ...BASE_HOOK, wecom: wecomView }));
    await expandChannelCard(WECOM_CARD);
    const card = within(document.getElementById('cindy-im-wecom')!);
    const copyCode = await card.findByRole('button', { name: 'settings.remoteControl.hook.wecom.bindCode.copy' });
    expect(card.getByText('K7Q4-M2XD')).toBeTruthy();
    expect(card.getByText('settings.remoteControl.hook.wecom.bindCode.hint')).toBeTruthy();
    expect(card.getAllByText('settings.remoteControl.hook.wecom.status.pending')).toHaveLength(2);
    expect(card.queryByRole('button', { name: 'settings.remoteControl.hook.binding.copyLink' })).toBeNull();
    expect(tCalls.some((call) => call.key.startsWith('settings.remoteControl.hook.wecom.openApp'))).toBe(false);
    fireEvent.click(copyCode);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('K7Q4-M2XD'));
    expect(toast.success).toHaveBeenCalledWith('settings.remoteControl.hook.wecom.bindCode.copied');
    fireEvent.click(card.getByRole('button', { name: 'settings.remoteControl.hook.wecom.cancel' }));
    await waitFor(() => expect(ipc.providerBindCancel).toHaveBeenCalledWith('wecom'));

    await act(async () => pushStatus({ ...BASE_HOOK, wecom: { ...wecomView, binding: {
      ...pendingBinding, state: 'confirmed', attemptId: null, bindingId: 'binding-w1',
      principalId: 'member-1', principalName: null, bindCode: null, expiresAt: null, actions: ['revoke'],
    } } }));
    expect(card.queryByText('K7Q4-M2XD')).toBeNull();
    expect(tCalls).toContainEqual({ key: 'settings.remoteControl.hook.wecom.status.confirmed', vars: { user: 'member-1', bot: 'Org' } });
    expect(card.queryByRole('button', { name: 'settings.remoteControl.hook.wecom.openBot' })).toBeNull();
    expect(card.queryByRole('button', { name: 'settings.remoteControl.hook.wecom.addToGroup' })).toBeNull();
    fireEvent.click(card.getByRole('button', { name: 'settings.remoteControl.hook.wecom.unlink' }));
    await waitFor(() => expect(ipc.providerBindRevoke).toHaveBeenCalledWith('wecom'));
    expect(ipc.openProviderAction).not.toHaveBeenCalled();
  });

  it.each([
    ['org', 'org' as const, 'status.botNotConfigured'],
    ['personal', 'personal' as const, 'status.personalAccount'],
  ])('企业微信(组织): wecom_bot_not_configured 对 %s 账号给出可执行的说明', async (_label, membershipKind, statusKey) => {
    authUser.current = { membershipKind };
    ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: {
      ...BASE_HOOK.wecom, enabled: true, url: 'wss://feishu-hook.example.test/wecom', status: 'connected', available: true,
      binding: {
        provider: 'wecom', state: 'failed', attemptId: null, bindingId: null, principalId: null, principalName: null,
        scopeId: null, scopeName: null, connectUrl: null, bindCode: null, expiresAt: null,
        reason: 'wecom_bot_not_configured', remediationUrl: null, actions: ['retry'],
      },
    } } });
    render(<HookConnectionsSection />);
    await expandChannelCard(WECOM_CARD);
    const card = within(document.getElementById('cindy-im-wecom')!);
    expect(await card.findByRole('button', { name: 'settings.remoteControl.hook.wecom.retry' })).toBeTruthy();
    expect(card.getAllByText(`settings.remoteControl.hook.wecom.${statusKey}`)).toHaveLength(2);
    expect(card.queryByText('settings.remoteControl.hook.wecom.status.failed')).toBeNull();
  });

  const officialWecomGhost = {
    enabled: true,
    dir: '/plugins/wecom',
    namespace: null,
    namespaceState: 'confirmed',
    approval: { state: 'approved', revision: 'r1' },
    publishingSource: { kind: 'public-market', pluginId: 'c7235187250e6de49ee15fda2' },
    manifest: { id: 'wecom', name: 'WeCom', version: '1.1.0', settingsHtml: 'settings.html' },
  };
  const wecomOrgHook = { ...BASE_HOOK, wecom: { ...BASE_HOOK.wecom, url: 'wss://feishu-hook.example.test/wecom' } };

  it('企业微信(组织): 卡片里一行打开已安装的官方企业微信插件设置页', async () => {
    installedGhosts.current = [officialWecomGhost];
    try {
      ipc.get.mockResolvedValue({ hook: wecomOrgHook });
      render(<HookConnectionsSection />);
      await expandChannelCard(WECOM_CARD);
      const card = within(document.getElementById('cindy-im-wecom')!);
      expect(card.getByText('settings.remoteControl.hook.wecom.pluginLabel')).toBeTruthy();
      fireEvent.click(await card.findByRole('button', { name: 'settings.remoteControl.hook.wecom.pluginOpen' }));
      expect(navigate).toHaveBeenCalledWith('/plugins?ghost=wecom&section=settings&device=local');
      expect(ipc.pluginMarketLookup).not.toHaveBeenCalled();
    } finally { installedGhosts.current = []; }
  });

  it.each([
    ['nothing installed', []],
    ['only a local copy with the same id', [{ ...officialWecomGhost, namespace: 'local', publishingSource: { kind: 'local', source: 'manual' } }]],
    ['an unrelated public plugin', [{ ...officialWecomGhost, manifest: { ...officialWecomGhost.manifest, id: 'wecom-helper' } }]],
  ])('企业微信(组织): %s 时插件行打开官方企业微信插件的市场详情', async (_label, ghosts) => {
    installedGhosts.current = ghosts;
    ipc.pluginMarketLookup.mockResolvedValue({
      items: [
        { pluginId: 'git-copy', ghostId: 'wecom', namespace: null, scope: 'public', sourceType: 'git-market' },
        { pluginId: 'c7235187250e6de49ee15fda2', ghostId: 'wecom', namespace: null, scope: 'public', sourceType: 'server' },
      ],
      unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    });
    try {
      ipc.get.mockResolvedValue({ hook: wecomOrgHook });
      render(<HookConnectionsSection />);
      await expandChannelCard(WECOM_CARD);
      const card = within(document.getElementById('cindy-im-wecom')!);
      fireEvent.click(await card.findByRole('button', { name: 'settings.remoteControl.hook.wecom.pluginOpen' }));
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/plugins?market=c7235187250e6de49ee15fda2'));
      expect(ipc.pluginMarketLookup).toHaveBeenCalledWith(['wecom']);
    } finally { installedGhosts.current = []; }
  });

  it('企业微信(组织): 远程电脑的设置页不显示本机插件行', async () => {
    installedGhosts.current = [officialWecomGhost];
    try {
      ipc.get.mockResolvedValue({ hook: wecomOrgHook });
      render(
        <SettingsTargetProvider target={{ deviceId: 'remote-device', api: {
          hookControl: window.electronAPI.hookControl,
          telegramBot: {} as SettingsTargetApi['telegramBot'],
          imDefaultSettingsGet: ipc.imDefaultSettingsGet,
          showOpenDirectoryDialog: ipc.showOpenDirectoryDialog,
        } }}>
          <HookConnectionsSection />
        </SettingsTargetProvider>,
      );
      await expandChannelCard(WECOM_CARD);
      const card = within(document.getElementById('cindy-im-wecom')!);
      expect(await card.findByRole('switch', { name: 'settings.remoteControl.hook.wecom.toggleAria' })).toBeTruthy();
      expect(card.queryByText('settings.remoteControl.hook.wecom.pluginLabel')).toBeNull();
      expect(card.queryByRole('button', { name: 'settings.remoteControl.hook.wecom.pluginOpen' })).toBeNull();
    } finally { installedGhosts.current = []; }
  });

  describe('企业微信(组织): 从官方插件点「关联企业微信」跳来', () => {
    const unlinked = {
      ...wecomOrgHook.wecom,
      enabled: true,
      status: 'connected' as const,
      available: true,
      capabilityPending: false,
      binding: null,
    };
    const pendingBinding = {
      provider: 'wecom' as const, state: 'pending' as const, attemptId: 'attempt-w2', bindingId: null,
      principalId: null, principalName: null, scopeId: 'aib-bot-1', scopeName: 'Org', connectUrl: null,
      bindCode: 'Q4M2-XD7K', expiresAt: Date.now() + 60_000, reason: null, remediationUrl: null,
      actions: ['copy_bind_code', 'cancel'],
    };
    const confirmedBinding = {
      ...pendingBinding, state: 'confirmed' as const, attemptId: null, bindingId: 'binding-w2',
      principalId: 'member-2', bindCode: null, expiresAt: null, actions: ['revoke'],
    };
    let writeText: ReturnType<typeof vi.fn>;
    let pushStatus: (view: SlackHookView) => void;

    beforeEach(() => {
      writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      ipc.onStatusChanged.mockImplementation((listener) => { pushStatus = listener; return () => {}; });
    });
    afterEach(() => {
      clearOrgImConnectIntent('wecom');
      clearOrgImConnectIntent('dingtalk');
      dataOwnerTesting.reset();
    });

    it('未关联: 自动生成关联码并复制, 只做一次', async () => {
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: unlinked } });
      ipc.providerBindStart.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: { ...unlinked, binding: pendingBinding } } });
      requestOrgImConnect('wecom');
      render(<HookConnectionsSection />);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('Q4M2-XD7K'));
      expect(ipc.providerBindStart).toHaveBeenCalledExactlyOnceWith('wecom');
      expect(toast.success).toHaveBeenCalledWith('settings.remoteControl.hook.wecom.bindCode.copied');
      expect(await screen.findByText('Q4M2-XD7K')).toBeTruthy();
      await act(async () => pushStatus({ ...BASE_HOOK, wecom: unlinked }));
      expect(ipc.providerBindStart).toHaveBeenCalledOnce();
      expect(writeText).toHaveBeenCalledOnce();
    });

    it('开关关着: 先打开开关, 连上后再生成关联码', async () => {
      const off = { ...unlinked, enabled: false, status: 'disabled' as const, available: false };
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: off } });
      ipc.setProviderEnabled.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: { ...off, enabled: true, status: 'connecting' } } });
      ipc.providerBindStart.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: { ...unlinked, binding: pendingBinding } } });
      requestOrgImConnect('wecom');
      render(<HookConnectionsSection />);
      await waitFor(() => expect(ipc.setProviderEnabled).toHaveBeenCalledWith('wecom', true));
      expect(ipc.providerBindStart).not.toHaveBeenCalled();
      await act(async () => pushStatus({ ...BASE_HOOK, wecom: unlinked }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('Q4M2-XD7K'));
      expect(ipc.providerBindStart).toHaveBeenCalledExactlyOnceWith('wecom');
    });

    it('已关联: 不生成新关联码, 也不复制', async () => {
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: { ...unlinked, binding: confirmedBinding } } });
      requestOrgImConnect('wecom');
      render(<HookConnectionsSection />);
      expect(await screen.findByRole('switch', { name: 'settings.remoteControl.hook.wecom.toggleAria' })).toBeTruthy();
      await act(async () => pushStatus({ ...BASE_HOOK, wecom: unlinked }));
      expect(ipc.providerBindStart).not.toHaveBeenCalled();
      expect(writeText).not.toHaveBeenCalled();
    });

    it('没有跳转意图时打开卡片不会自动生成关联码', async () => {
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: unlinked } });
      render(<HookConnectionsSection />);
      expect(await screen.findByRole('switch', { name: 'settings.remoteControl.hook.wecom.toggleAria' })).toBeTruthy();
      expect(ipc.providerBindStart).not.toHaveBeenCalled();
    });

    it('切换账号后不会消费上一账号的企微连接意图', async () => {
      setDataOwnerGeneration('owner-a', 1);
      requestOrgImConnect('wecom');
      setDataOwnerGeneration('owner-b', 2);
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: unlinked } });
      render(<HookConnectionsSection />);
      expect(await screen.findByRole('switch', { name: 'settings.remoteControl.hook.wecom.toggleAria' })).toBeTruthy();
      expect(ipc.setProviderEnabled).not.toHaveBeenCalled();
      expect(ipc.providerBindStart).not.toHaveBeenCalled();
      expect(writeText).not.toHaveBeenCalled();
    });

    it('切换账号后不会消费上一账号的钉钉连接意图', async () => {
      const dingtalkUnlinked = {
        ...BASE_HOOK.dingtalk,
        url: 'wss://feishu-hook.example.test/dingtalk',
        enabled: true,
        status: 'connected' as const,
        available: true,
        capabilityPending: false,
        binding: null,
      };
      setDataOwnerGeneration('owner-a', 1);
      requestOrgImConnect('dingtalk');
      setDataOwnerGeneration('owner-b', 2);
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, dingtalk: dingtalkUnlinked } });
      render(<HookConnectionsSection />);
      expect(await screen.findByRole('switch', { name: 'settings.remoteControl.hook.dingtalk.toggleAria' })).toBeTruthy();
      expect(ipc.setProviderEnabled).not.toHaveBeenCalled();
      expect(ipc.providerBindStart).not.toHaveBeenCalled();
      expect(writeText).not.toHaveBeenCalled();
    });

    it('在途关联请求跨账号返回或失败时不影响新账号的意图与状态', async () => {
      setDataOwnerGeneration('owner-a', 1);
      let resolveFirstStart: ((value: { hook: SlackHookView }) => void) | null = null;
      let rejectSecondStart: ((reason?: unknown) => void) | null = null;
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: unlinked } });
      ipc.providerBindStart
        .mockImplementationOnce(
          () => new Promise((resolve) => {
            resolveFirstStart = resolve;
          }),
        )
        .mockImplementationOnce(
          () => new Promise((_resolve, reject) => {
            rejectSecondStart = reject;
          }),
        )
        .mockResolvedValueOnce({
          hook: {
            ...BASE_HOOK,
            wecom: { ...unlinked, binding: { ...pendingBinding, bindCode: 'NEW2-CODE' } },
          },
        });
      requestOrgImConnect('wecom');
      render(<HookConnectionsSection />);
      await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledTimes(1));

      await act(async () => {
        setDataOwnerGeneration('owner-b', 2);
      });
      await act(async () => {
        resolveFirstStart?.({ hook: { ...BASE_HOOK, wecom: { ...unlinked, binding: pendingBinding } } });
        await Promise.resolve();
      });
      expect(writeText).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();

      await act(async () => {
        requestOrgImConnect('wecom');
      });
      await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledTimes(2));

      await act(async () => {
        setDataOwnerGeneration('owner-c', 3);
        requestOrgImConnect('wecom');
      });
      await act(async () => {
        rejectSecondStart?.(new Error('stale owner error'));
        await Promise.resolve();
      });
      expect(toast.error).not.toHaveBeenCalled();
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('NEW2-CODE'));
      expect(hasOrgImConnectIntent('wecom')).toBe(false);
    });

    it('clears a failed WeCom connect intent even after the settings view unmounts', async () => {
      setDataOwnerGeneration('owner-a', 1);
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, wecom: unlinked } });
      let rejectStart: ((reason?: unknown) => void) | undefined;
      ipc.providerBindStart.mockImplementationOnce(
        () => new Promise((_resolve, reject) => {
          rejectStart = reject;
        }),
      );
      requestOrgImConnect('wecom');
      const { unmount } = render(<HookConnectionsSection />);
      await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledTimes(1));

      unmount();
      await act(async () => {
        rejectStart?.(new Error('network failed'));
        await Promise.resolve();
      });
      expect(toast.error).not.toHaveBeenCalled();
      expect(hasOrgImConnectIntent('wecom')).toBe(false);

      render(<HookConnectionsSection />);
      expect(await screen.findByRole('switch', { name: 'settings.remoteControl.hook.wecom.toggleAria' })).toBeTruthy();
      expect(ipc.providerBindStart).toHaveBeenCalledTimes(1);
    });
  });

  describe('钉钉(组织)', () => {
    const dingtalkOrgHook = { ...BASE_HOOK, dingtalk: { ...BASE_HOOK.dingtalk, url: 'wss://feishu-hook.example.test/dingtalk' } };
    const unlinked = {
      ...dingtalkOrgHook.dingtalk,
      enabled: true,
      status: 'connected' as const,
      available: true,
      capabilityPending: false,
      binding: null,
    };
    const pendingBinding = {
      provider: 'dingtalk' as const, state: 'pending' as const, attemptId: 'attempt-d1', bindingId: null,
      principalId: null, principalName: null, scopeId: 'dingrobot1', scopeName: 'Org Robot', connectUrl: null,
      bindCode: 'H3KD7QXA', expiresAt: Date.now() + 60_000, reason: null, remediationUrl: null,
      actions: ['copy_bind_code', 'cancel'],
    };
    let writeText: ReturnType<typeof vi.fn>;
    let pushStatus: (view: SlackHookView) => void;

    beforeEach(() => {
      writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      ipc.onStatusChanged.mockImplementation((listener) => { pushStatus = listener; return () => {}; });
    });
    afterEach(() => {
      clearOrgImConnectIntent('dingtalk');
      installedGhosts.current = [];
    });

    it('端点下发前不显示; 关联中只给关联码, 不出现链接按钮; 关联后只能解绑', async () => {
      ipc.get.mockResolvedValue({ hook: BASE_HOOK });
      render(<HookConnectionsSection />);
      await screen.findByRole('switch', { name: 'settings.remoteControl.hook.telegram.toggleAria' });
      expect(document.getElementById('cindy-im-dingtalk')).toBeNull();

      await act(async () => pushStatus({ ...BASE_HOOK, dingtalk: { ...unlinked, binding: pendingBinding } }));
      await expandChannelCard(DINGTALK_CARD);
      const card = within(document.getElementById('cindy-im-dingtalk')!);
      const copyCode = await card.findByRole('button', { name: 'settings.remoteControl.hook.dingtalk.bindCode.copy' });
      expect(card.getByText('H3KD7QXA')).toBeTruthy();
      expect(card.getByText('settings.remoteControl.hook.dingtalk.bindCode.hint')).toBeTruthy();
      expect(card.queryByRole('button', { name: 'settings.remoteControl.hook.binding.copyLink' })).toBeNull();
      fireEvent.click(copyCode);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('H3KD7QXA'));
      expect(toast.success).toHaveBeenCalledWith('settings.remoteControl.hook.dingtalk.bindCode.copied');

      await act(async () => pushStatus({ ...BASE_HOOK, dingtalk: { ...unlinked, binding: {
        ...pendingBinding, state: 'confirmed', attemptId: null, bindingId: 'binding-d1',
        principalId: 'staff-1', principalName: null, bindCode: null, expiresAt: null, actions: ['revoke'],
      } } }));
      expect(card.queryByText('H3KD7QXA')).toBeNull();
      expect(tCalls).toContainEqual({ key: 'settings.remoteControl.hook.dingtalk.status.confirmed', vars: { user: 'staff-1', bot: 'Org Robot' } });
      fireEvent.click(card.getByRole('button', { name: 'settings.remoteControl.hook.dingtalk.unlink' }));
      await waitFor(() => expect(ipc.providerBindRevoke).toHaveBeenCalledWith('dingtalk'));
      expect(ipc.openProviderAction).not.toHaveBeenCalled();
    });

    it.each([
      ['org', 'org' as const, 'status.botNotConfigured'],
      ['personal', 'personal' as const, 'status.personalAccount'],
    ])('dingtalk_bot_not_configured 对 %s 账号给出可执行的说明', async (_label, membershipKind, statusKey) => {
      authUser.current = { membershipKind };
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, dingtalk: { ...unlinked, binding: {
        ...pendingBinding, state: 'failed', attemptId: null, scopeId: null, scopeName: null, bindCode: null,
        expiresAt: null, reason: 'dingtalk_bot_not_configured', actions: ['retry'],
      } } } });
      render(<HookConnectionsSection />);
      await expandChannelCard(DINGTALK_CARD);
      const card = within(document.getElementById('cindy-im-dingtalk')!);
      expect(await card.findByRole('button', { name: 'settings.remoteControl.hook.dingtalk.retry' })).toBeTruthy();
      expect(card.getAllByText(`settings.remoteControl.hook.dingtalk.${statusKey}`)).toHaveLength(2);
      expect(card.queryByText('settings.remoteControl.hook.dingtalk.status.failed')).toBeNull();
    });

    it('卡片里一行打开官方钉钉插件, 未安装时去市场详情', async () => {
      ipc.pluginMarketLookup.mockResolvedValue({
        items: [
          { pluginId: 'wecom-listing', ghostId: 'wecom', namespace: null, scope: 'public', sourceType: 'server' },
          { pluginId: 'dingtalk-listing', ghostId: 'dingtalk', namespace: null, scope: 'public', sourceType: 'server' },
        ],
        unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
      });
      ipc.get.mockResolvedValue({ hook: dingtalkOrgHook });
      render(<HookConnectionsSection />);
      await expandChannelCard(DINGTALK_CARD);
      const card = within(document.getElementById('cindy-im-dingtalk')!);
      expect(card.getByText('settings.remoteControl.hook.dingtalk.pluginLabel')).toBeTruthy();
      fireEvent.click(await card.findByRole('button', { name: 'settings.remoteControl.hook.dingtalk.pluginOpen' }));
      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/plugins?market=dingtalk-listing'));
      expect(ipc.pluginMarketLookup).toHaveBeenCalledWith(['dingtalk']);
    });

    it('从官方钉钉插件跳来且未关联: 先开开关, 连上后生成关联码并复制, 只做一次', async () => {
      const off = { ...unlinked, enabled: false, status: 'disabled' as const, available: false };
      ipc.get.mockResolvedValue({ hook: { ...BASE_HOOK, dingtalk: off } });
      ipc.setProviderEnabled.mockResolvedValue({ hook: { ...BASE_HOOK, dingtalk: { ...off, enabled: true, status: 'connecting' } } });
      ipc.providerBindStart.mockResolvedValue({ hook: { ...BASE_HOOK, dingtalk: { ...unlinked, binding: pendingBinding } } });
      requestOrgImConnect('dingtalk');
      render(<HookConnectionsSection />);
      await waitFor(() => expect(ipc.setProviderEnabled).toHaveBeenCalledWith('dingtalk', true));
      expect(ipc.providerBindStart).not.toHaveBeenCalled();
      await act(async () => pushStatus({ ...BASE_HOOK, dingtalk: unlinked }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('H3KD7QXA'));
      expect(ipc.providerBindStart).toHaveBeenCalledExactlyOnceWith('dingtalk');
      expect(toast.success).toHaveBeenCalledWith('settings.remoteControl.hook.dingtalk.bindCode.copied');
      await act(async () => pushStatus({ ...BASE_HOOK, dingtalk: unlinked }));
      expect(ipc.providerBindStart).toHaveBeenCalledOnce();
      expect(ipc.setProviderEnabled).not.toHaveBeenCalledWith('wecom', true);
    });

    it('旧版 Host 的快照没有 dingtalk 字段时不渲染钉钉(组织)卡片', async () => {
      const legacy: Partial<SlackHookView> = { ...BASE_HOOK };
      delete legacy.dingtalk;
      ipc.get.mockResolvedValue({ hook: legacy as SlackHookView });
      render(<HookConnectionsSection />);
      await screen.findByRole('switch', { name: 'settings.remoteControl.hook.telegram.toggleAria' });
      expect(document.getElementById('cindy-im-dingtalk')).toBeNull();
    });
  });

  describe('TapTap', () => {
    const KEY = 'settings.remoteControl.hook.taptap';
    const unlinked = {
      ...BASE_HOOK.taptap,
      url: 'wss://feishu-hook.example.test/taptap',
      enabled: true,
      status: 'connected' as const,
      available: true,
      capabilityPending: false,
      binding: null,
    };
    const pendingBinding = {
      provider: 'taptap' as const, state: 'pending' as const, attemptId: 'attempt-t1', bindingId: null,
      principalId: null, principalName: null, scopeId: '9001', scopeName: null, connectUrl: null,
      bindCode: 'H3KD-7QXA', expiresAt: Date.now() + 600_000, reason: null, remediationUrl: null,
      actions: ['copy_bind_code', 'cancel'],
    };
    const awaitingBinding = {
      ...pendingBinding, state: 'awaiting_confirmation' as const, principalId: '20001', principalName: '示例玩家',
      bindCode: null, actions: ['confirm', 'cancel'],
    };
    const confirmedBinding = {
      ...awaitingBinding, state: 'confirmed' as const, attemptId: null, bindingId: 'binding-t1', expiresAt: null,
      actions: ['revoke'],
    };
    type TaptapBinding = NonNullable<SlackHookView['taptap']['binding']>;
    const withBinding = (binding: TaptapBinding | null): SlackHookView => ({ ...BASE_HOOK, taptap: { ...unlinked, binding } });
    let writeText: ReturnType<typeof vi.fn>;
    let pushStatus: (view: SlackHookView) => void;

    beforeEach(() => {
      writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      ipc.onStatusChanged.mockImplementation((listener) => { pushStatus = listener; return () => {}; });
    });
    afterEach(() => vi.useRealTimers());

    async function openCard(binding: TaptapBinding | null) {
      ipc.get.mockResolvedValue({ hook: withBinding(binding) });
      render(<HookConnectionsSection />);
      await expandChannelCard(TAPTAP_CARD);
      return within(document.getElementById('cindy-im-taptap')!);
    }

    it('端点下发前不显示; 未关联时点按钮开始; 等待发码时只给关联码和取消', async () => {
      ipc.get.mockResolvedValue({ hook: BASE_HOOK });
      ipc.providerBindStart.mockResolvedValue({ hook: withBinding(pendingBinding) });
      ipc.providerBindCancel.mockResolvedValue({ hook: withBinding(null) });
      render(<HookConnectionsSection />);
      await screen.findByRole('switch', { name: 'settings.remoteControl.hook.telegram.toggleAria' });
      expect(document.getElementById('cindy-im-taptap')).toBeNull();

      await act(async () => pushStatus(withBinding(null)));
      await expandChannelCard(TAPTAP_CARD);
      const card = within(document.getElementById('cindy-im-taptap')!);
      expect(card.queryByText(`${KEY}.linkedHint`)).toBeNull();
      fireEvent.click(await card.findByRole('button', { name: `${KEY}.connect` }));
      await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledExactlyOnceWith('taptap'));

      expect(await card.findByText('H3KD-7QXA')).toBeTruthy();
      expect(card.getByText(`${KEY}.bindCode.hint`)).toBeTruthy();
      expect(card.queryByRole('button', { name: `${KEY}.connect` })).toBeNull();
      expect(card.queryByRole('button', { name: `${KEY}.account.confirm` })).toBeNull();
      expect(card.queryByRole('button', { name: 'settings.remoteControl.hook.binding.copyLink' })).toBeNull();
      fireEvent.click(card.getByRole('button', { name: `${KEY}.bindCode.copy` }));
      await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith('H3KD-7QXA'));
      expect(toast.success).toHaveBeenCalledWith(`${KEY}.bindCode.copied`);

      fireEvent.click(card.getByRole('button', { name: `${KEY}.cancel` }));
      await waitFor(() => expect(ipc.providerBindCancel).toHaveBeenCalledExactlyOnceWith('taptap'));
      expect(await card.findByRole('button', { name: `${KEY}.connect` })).toBeTruthy();
      expect(card.queryByText('H3KD-7QXA')).toBeNull();
    });

    it('有账号发出关联码后显示昵称和 ID, 点确认只提交屏幕上的那个账号, 关联后只能解绑', async () => {
      ipc.providerBindConfirm.mockResolvedValue({ hook: withBinding(awaitingBinding) });
      const card = await openCard(awaitingBinding);
      expect(await card.findByText('示例玩家')).toBeTruthy();
      expect(card.getByText('20001')).toBeTruthy();
      expect(card.getByText(`${KEY}.account.hint`)).toBeTruthy();
      expect(card.queryByText(`${KEY}.linkedHint`)).toBeNull();
      expect(card.queryByRole('button', { name: `${KEY}.unlink` })).toBeNull();
      expect(ipc.providerBindConfirm).not.toHaveBeenCalled();

      const confirm = await card.findByRole('button', { name: `${KEY}.account.confirm` }) as HTMLButtonElement;
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      await waitFor(() => expect(confirm.disabled).toBe(true));
      expect(ipc.providerBindConfirm).toHaveBeenCalledExactlyOnceWith('taptap', 'attempt-t1', '20001');

      await act(async () => pushStatus(withBinding(confirmedBinding)));
      expect(card.queryByRole('button', { name: `${KEY}.account.confirm` })).toBeNull();
      expect(card.queryByText(`${KEY}.account.hint`)).toBeNull();
      expect(card.getByText(`${KEY}.linkedHint`)).toBeTruthy();
      expect(tCalls).toContainEqual({ key: `${KEY}.status.confirmed`, vars: { user: '示例玩家', bot: '' } });
      fireEvent.click(card.getByRole('button', { name: `${KEY}.unlink` }));
      await waitFor(() => expect(ipc.providerBindRevoke).toHaveBeenCalledExactlyOnceWith('taptap'));
      expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({
        title: `${KEY}.unlinkConfirmTitle`, description: `${KEY}.unlinkConfirmDescription`,
      }));
      expect(ipc.openProviderAction).not.toHaveBeenCalled();
    });

    it('没有昵称时只显示 TapTap ID, 仍可确认', async () => {
      ipc.providerBindConfirm.mockResolvedValue({ hook: withBinding(confirmedBinding) });
      const card = await openCard({ ...awaitingBinding, principalName: null });
      expect((await card.findByText('20001')).className).toContain('font-mono');
      fireEvent.click(await card.findByRole('button', { name: `${KEY}.account.confirm` }));
      await waitFor(() => expect(ipc.providerBindConfirm).toHaveBeenCalledExactlyOnceWith('taptap', 'attempt-t1', '20001'));
    });

    it('确认后一直没有结果: 等待时间过后按钮恢复, 可以再点', async () => {
      ipc.providerBindConfirm.mockResolvedValue({ hook: withBinding(awaitingBinding) });
      const card = await openCard(awaitingBinding);
      const confirm = await card.findByRole('button', { name: `${KEY}.account.confirm` }) as HTMLButtonElement;
      vi.useFakeTimers();
      fireEvent.click(confirm);
      await act(async () => { await vi.advanceTimersByTimeAsync(9_900); });
      expect(confirm.disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(confirm.disabled).toBe(false);
      await act(async () => { fireEvent.click(confirm); });
      expect(ipc.providerBindConfirm).toHaveBeenCalledTimes(2);
    });

    it('确认没有提交成功: 提示原因, 按钮马上可以再点', async () => {
      ipc.providerBindConfirm.mockRejectedValue(new Error('offline'));
      const card = await openCard(awaitingBinding);
      const confirm = await card.findByRole('button', { name: `${KEY}.account.confirm` }) as HTMLButtonElement;
      fireEvent.click(confirm);
      await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
      expect(confirm.disabled).toBe(false);
      expect(card.getByText('示例玩家')).toBeTruthy();
    });

    it('不是自己的账号: 取消关联, 不会发出确认', async () => {
      ipc.providerBindCancel.mockResolvedValue({ hook: withBinding(null) });
      const card = await openCard(awaitingBinding);
      fireEvent.click(await card.findByRole('button', { name: `${KEY}.cancel` }));
      await waitFor(() => expect(ipc.providerBindCancel).toHaveBeenCalledExactlyOnceWith('taptap'));
      await waitFor(() => expect(card.queryByText('示例玩家')).toBeNull());
      expect(ipc.providerBindConfirm).not.toHaveBeenCalled();
    });

    it.each([
      ['taptap_bind_code_contested', 'status.codeContested'],
      ['taptap_other_reason', 'status.failed'],
    ])('关联失败 (%s) 时说明原因并可重新关联', async (reason, statusKey) => {
      ipc.providerBindStart.mockResolvedValue({ hook: withBinding(pendingBinding) });
      const card = await openCard({ ...pendingBinding, state: 'failed', bindCode: null, expiresAt: null, reason, actions: ['retry'] });
      const retry = await card.findByRole('button', { name: `${KEY}.retry` });
      expect(card.getAllByText(`${KEY}.${statusKey}`)).toHaveLength(2);
      fireEvent.click(retry);
      await waitFor(() => expect(ipc.providerBindStart).toHaveBeenCalledExactlyOnceWith('taptap'));
    });

    it.each([
      ['没有「确认」动作', { ...awaitingBinding, actions: ['cancel'] }],
      ['缺少关联序号', { ...awaitingBinding, attemptId: null }],
      ['缺少账号 ID', { ...awaitingBinding, principalId: null }],
    ])('%s时不给确认按钮, 只能取消', async (_label, binding) => {
      const card = await openCard(binding);
      expect(await card.findByRole('button', { name: `${KEY}.cancel` })).toBeTruthy();
      expect(card.queryByRole('button', { name: `${KEY}.account.confirm` })).toBeNull();
    });

    it('远程电脑的旧版本没有确认接口时不给确认按钮', async () => {
      delete (window.electronAPI.hookControl as Partial<typeof window.electronAPI.hookControl>).providerBindConfirm;
      const card = await openCard(awaitingBinding);
      expect(await card.findByRole('button', { name: `${KEY}.cancel` })).toBeTruthy();
      expect(card.getByText('示例玩家')).toBeTruthy();
      expect(card.queryByRole('button', { name: `${KEY}.account.confirm` })).toBeNull();
    });

    it('旧版 Host 的快照没有 taptap 字段时不渲染 TapTap 卡片, 其余渠道照常', async () => {
      const legacy: Partial<SlackHookView> = { ...BASE_HOOK };
      delete legacy.taptap;
      ipc.get.mockResolvedValue({ hook: legacy as SlackHookView });
      render(<HookConnectionsSection />);
      await screen.findByRole('switch', { name: 'settings.remoteControl.hook.telegram.toggleAria' });
      expect(document.getElementById('cindy-im-taptap')).toBeNull();
    });
  });

  it('旧版 Host 的快照没有 wecom 字段时不渲染企业微信(组织)卡片, 其余渠道照常', async () => {
    const { wecom: _omitted, ...legacy } = BASE_HOOK;
    ipc.get.mockResolvedValue({ hook: legacy as SlackHookView });
    render(<HookConnectionsSection />);
    await screen.findByRole('switch', { name: 'settings.remoteControl.hook.telegram.toggleAria' });
    expect(document.getElementById('cindy-im-wecom')).toBeNull();
  });

  it.each([
    ['org', 'org' as const, 'unavailableHint', 'status.unavailable'],
    ['personal', 'personal' as const, 'unavailableHintPersonal', 'status.unavailablePersonal'],
  ])('explains why the Feishu bot is unavailable to a %s account when the server lacks provider:feishu', async (_label, membershipKind, hintKey, badgeKey) => {
    authUser.current = { membershipKind };
    const hook: SlackHookView = {
      ...BASE_HOOK,
      feishu: {
        enabled: true,
        url: 'ws://127.0.0.1:8794',
        status: 'connected',
        lastError: null,
        available: false,
        capabilityPending: false,
        defaultWorkspace: null,
        binding: null,
      },
    };
    ipc.get.mockResolvedValue({ hook });

    render(<HookConnectionsSection />);
    await expandChannelCard(FEISHU_CARD);

    expect(await screen.findByText(`settings.remoteControl.hook.feishu.${hintKey}`)).toBeTruthy();
    expect(screen.getByText(`settings.remoteControl.hook.feishu.${badgeKey}`)).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'settings.remoteControl.hook.feishu.connect' }),
    ).toBeNull();
  });

  it('says the Feishu bot was changed, not that another device took over, when the binding ends with app_changed', async () => {
    const hook: SlackHookView = {
      ...BASE_HOOK,
      feishu: {
        enabled: true,
        url: 'ws://127.0.0.1:8794',
        status: 'connected',
        lastError: null,
        available: true,
        capabilityPending: false,
        defaultWorkspace: null,
        binding: {
          provider: 'feishu',
          state: 'superseded',
          attemptId: null,
          bindingId: 'binding-feishu-1',
          principalId: 'ou_user',
          principalName: 'Cindy User',
          scopeId: 'cli_new_app',
          scopeName: 'Cindy',
          connectUrl: null,
          bindCode: null,
          expiresAt: null,
          reason: 'app_changed',
          remediationUrl: null,
          actions: ['retry'],
        },
      },
    };
    ipc.get.mockResolvedValue({ hook });

    render(<HookConnectionsSection />);
    await expandChannelCard(FEISHU_CARD);

    expect(
      await screen.findByRole('button', { name: 'settings.remoteControl.hook.feishu.retry' }),
    ).toBeTruthy();
    expect(screen.getAllByText('settings.remoteControl.hook.feishu.status.appChanged')).toHaveLength(2);
    expect(screen.queryByText('settings.remoteControl.hook.feishu.status.superseded')).toBeNull();
  });

  it('keeps the OAuth deep-link actions visible while X binding is pending', async () => {
    const hook: SlackHookView = {
      ...BASE_HOOK,
      x: {
        enabled: true,
        url: 'wss://x-hook.example.test',
        status: 'connected',
        lastError: null,
        available: true,
        capabilityPending: false,
        defaultWorkspace: null,
        binding: {
          provider: 'x',
          state: 'pending',
          attemptId: 'attempt-x1',
          bindingId: null,
          principalId: null,
          principalName: null,
          scopeId: 'bot-x',
          scopeName: 'CindyBot',
          connectUrl:
            'https://x.com/i/oauth2/authorize?response_type=code&client_id=c1&redirect_uri=r&scope=s&state=st&code_challenge=cc&code_challenge_method=S256',
          bindCode: null,
          expiresAt: Date.now() + 60_000,
          reason: null,
          remediationUrl: null,
          actions: ['open_connect_url', 'copy_connect_url', 'cancel'],
        },
      },
    };
    ipc.get.mockResolvedValue({ hook });

    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);

    const openButton = await screen.findByRole('button', {
      name: 'settings.remoteControl.hook.x.openApp',
    });
    expect(
      screen.getByRole('button', { name: 'settings.remoteControl.hook.binding.copyLink' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'settings.remoteControl.hook.x.cancel' }),
    ).toBeTruthy();

    fireEvent.click(openButton);
    await waitFor(() => expect(ipc.openProviderAction).toHaveBeenCalledWith('x', 'connect'));
  });

  it('renders confirmed X actions from the wire action list and never a group action', async () => {
    const hook: SlackHookView = {
      ...BASE_HOOK,
      x: {
        enabled: true,
        url: 'wss://x-hook.example.test',
        status: 'connected',
        lastError: null,
        available: true,
        capabilityPending: false,
        defaultWorkspace: null,
        binding: {
          provider: 'x',
          state: 'confirmed',
          attemptId: null,
          bindingId: 'x-binding-1',
          principalId: 'x-user-1',
          principalName: '@dash',
          scopeId: 'bot-x',
          scopeName: 'CindyBot',
          connectUrl: null,
          bindCode: null,
          expiresAt: null,
          reason: null,
          remediationUrl: 'https://x.com/CindyBot',
          actions: ['open_provider', 'revoke'],
        },
      },
    };
    ipc.get.mockResolvedValue({ hook });

    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);

    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.remoteControl.hook.x.openBot' }),
    );
    await waitFor(() => expect(ipc.openProviderAction).toHaveBeenCalledWith('x', 'provider'));

    expect(
      screen.queryByRole('button', { name: 'settings.remoteControl.hook.x.addToGroup' }),
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: 'settings.remoteControl.hook.x.unlink' }),
    ).toBeTruthy();
  });

  it('uses the latest Slack install URL after an async confirmation', async () => {
    let pushStatus: ((view: SlackHookView) => void) | undefined;
    let resolveConfirm: ((value: boolean) => void) | undefined;
    dialog.confirm.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    );
    ipc.onStatusChanged.mockImplementation((listener: (view: SlackHookView) => void) => {
      pushStatus = listener;
      return () => {};
    });
    const awaitingInstall = (installUrl: string): SlackHookView => ({
      ...BASE_HOOK,
      enabled: true,
      status: 'connected',
      binding: {
        state: 'failed',
        slackUserId: null,
        slackUserName: null,
        message: 'not installed',
        authorizeUrl: null,
        reason: 'not-installed',
        installUrl,
        teamName: null,
      },
    });
    ipc.get.mockResolvedValue({
      hook: awaitingInstall('https://hook.example.test/slack/install?team=OLD'),
    });

    render(<HookConnectionsSection />);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledOnce());
    expect(within(document.getElementById('cindy-im-slack')!).getByRole('status').textContent).toBe(
      'settings.remoteControl.hook.notInstalled.status',
    );
    await expandChannelCard(SLACK_CARD);
    expect(
      screen.queryByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    ).toBeNull();
    act(() => {
      pushStatus?.(awaitingInstall('https://hook.example.test/slack/install?team=NEW'));
    });
    await act(async () => {
      resolveConfirm?.(true);
      await Promise.resolve();
    });

    expect(ipc.openExternal).toHaveBeenCalledWith(
      'https://hook.example.test/slack/install?team=NEW',
    );
  });

  it('does not apply an old install confirmation to another Slack target', async () => {
    let pushStatus: ((view: SlackHookView) => void) | undefined;
    let resolveConfirm: ((value: boolean) => void) | undefined;
    dialog.confirm.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    );
    ipc.onStatusChanged.mockImplementation((listener: (view: SlackHookView) => void) => {
      pushStatus = listener;
      return () => {};
    });
    const awaitingInstall = (teamId: string): SlackHookView => ({
      ...BASE_HOOK,
      enabled: true,
      status: 'connected',
      serverMultiTeam: true,
      pendingBind: {
        state: 'failed',
        message: 'not installed',
        authorizeUrl: null,
        reason: 'not-installed',
        installUrl: `https://hook.example.test/slack/install?team=${teamId}`,
        teamId,
        intent: 'add',
      },
      binding: {
        state: 'failed',
        slackUserId: null,
        slackUserName: null,
        message: 'not installed',
        authorizeUrl: null,
        reason: 'not-installed',
        installUrl: `https://hook.example.test/slack/install?team=${teamId}`,
        teamName: null,
      },
    });
    ipc.get.mockResolvedValue({ hook: awaitingInstall('TEAM_A') });

    render(<HookConnectionsSection />);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledOnce());
    act(() => {
      pushStatus?.(awaitingInstall('TEAM_B'));
    });
    await act(async () => {
      resolveConfirm?.(true);
      await Promise.resolve();
    });

    expect(ipc.openExternal).not.toHaveBeenCalled();
  });

  it('invalidates an old install confirmation when the same Slack target is retried', async () => {
    let pushStatus: ((view: SlackHookView) => void) | undefined;
    const confirmResolvers: Array<(value: boolean) => void> = [];
    dialog.confirm.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          confirmResolvers.push(resolve);
        }),
    );
    ipc.onStatusChanged.mockImplementation((listener: (view: SlackHookView) => void) => {
      pushStatus = listener;
      return () => {};
    });
    const awaitingInstall: SlackHookView = {
      ...BASE_HOOK,
      enabled: true,
      status: 'connected',
      serverMultiTeam: true,
      pendingBind: {
        state: 'failed',
        message: 'not installed',
        authorizeUrl: null,
        reason: 'not-installed',
        installUrl: 'https://hook.example.test/slack/install?team=TEAM_A',
        teamId: 'TEAM_A',
        intent: 'add',
      },
      binding: {
        state: 'failed',
        slackUserId: null,
        slackUserName: null,
        message: 'not installed',
        authorizeUrl: null,
        reason: 'not-installed',
        installUrl: 'https://hook.example.test/slack/install?team=TEAM_A',
        teamName: null,
      },
    };
    ipc.get.mockResolvedValue({ hook: awaitingInstall });

    render(<HookConnectionsSection />);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledOnce());
    await act(async () => {
      pushStatus?.({ ...BASE_HOOK, enabled: true, status: 'connected' });
      await Promise.resolve();
    });
    act(() => {
      pushStatus?.(awaitingInstall);
    });
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(2));

    await act(async () => {
      confirmResolvers[0]?.(true);
      await Promise.resolve();
    });
    expect(ipc.openExternal).not.toHaveBeenCalled();

    await act(async () => {
      confirmResolvers[1]?.(true);
      await Promise.resolve();
    });
    expect(ipc.openExternal).toHaveBeenCalledOnce();
  });

  it('offers a direct Slack reauthorization action after single-workspace authorization is denied', async () => {
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        status: 'connected',
        binding: {
          state: 'denied',
          slackUserId: null,
          slackUserName: null,
          message: 'server-specific cancellation text',
          authorizeUrl: null,
          reason: null,
          installUrl: null,
          teamName: null,
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    expect(
      await screen.findByText('settings.remoteControl.hook.binding.state.denied'),
    ).toBeTruthy();
    expect(screen.queryByText('server-specific cancellation text')).toBeNull();
    expect(within(document.getElementById('cindy-im-slack')!).getByRole('status').textContent).toBe(
      'settings.remoteControl.hook.status.disabled',
    );
    expect(tCalls).toContainEqual({
      key: 'settings.remoteControl.hook.accountStatus',
      vars: { status: 'settings.remoteControl.hook.statusUnbound' },
    });
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );

    await waitFor(() => expect(ipc.setEnabled).toHaveBeenCalledWith(true));
    expect(ipc.addBinding).not.toHaveBeenCalled();
  });

  it('keeps the confirmed Slack account visible while the transport reconnects', async () => {
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        enabled: true,
        status: 'connecting',
        binding: {
          state: 'confirmed',
          slackUserId: 'USER_BOUND',
          slackUserName: 'bound-user',
          message: null,
          authorizeUrl: null,
          reason: null,
          installUrl: null,
          teamName: 'Bound workspace',
        },
      },
    });

    render(<HookConnectionsSection />);
    await waitFor(() =>
      expect(tCalls).toContainEqual({
        key: 'settings.remoteControl.hook.accountStatus',
        vars: { status: 'settings.remoteControl.hook.statusBoundTeam' },
      }),
    );
    expect(within(document.getElementById('cindy-im-slack')!).getByRole('status').textContent).toBe(
      'settings.remoteControl.hook.status.connecting',
    );
  });

  it('keeps active Slack workspaces visible while the multi-workspace transport is offline', async () => {
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        enabled: true,
        status: 'error',
        lastError: 'network unavailable',
        serverMultiTeam: true,
        bindings: [
          {
            teamId: 'TEAM_BOUND',
            teamName: 'Bound workspace',
            slackUserId: 'USER_BOUND',
            slackUserName: 'bound-user',
            displaced: false,
          },
        ],
      },
    });

    render(<HookConnectionsSection />);
    await waitFor(() =>
      expect(tCalls).toContainEqual({
        key: 'settings.remoteControl.hook.accountStatus',
        vars: { status: 'settings.remoteControl.hook.statusBoundTeam' },
      }),
    );
    expect(within(document.getElementById('cindy-im-slack')!).getByRole('status').textContent).toBe(
      'settings.remoteControl.hook.status.error',
    );
  });

  it('allows only one Slack reauthorization request while the action is in flight', async () => {
    let resolveEnable: ((value: { hook: SlackHookView }) => void) | undefined;
    ipc.setEnabled.mockReturnValue(
      new Promise<{ hook: SlackHookView }>((resolve) => {
        resolveEnable = resolve;
      }),
    );
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        status: 'connected',
        binding: {
          state: 'expired',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: null,
          reason: null,
          installUrl: null,
          teamName: null,
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    const button = await screen.findByRole('button', {
      name: 'settings.remoteControl.hook.binding.reauthorize',
    });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(ipc.setEnabled).toHaveBeenCalledTimes(1);
    expect(button).toHaveProperty('disabled', true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    button.focus();
    expect(document.activeElement).not.toBe(button);
    await act(async () => {
      resolveEnable?.({ hook: BASE_HOOK });
      await Promise.resolve();
    });
  });

  it('does not let a stale reauthorization reply replace a newer Slack push', async () => {
    let pushStatus: ((view: SlackHookView) => void) | undefined;
    let resolveEnable: ((value: { hook: SlackHookView }) => void) | undefined;
    const deniedHook: SlackHookView = {
      ...BASE_HOOK,
      status: 'connected',
      binding: {
        state: 'denied',
        slackUserId: null,
        slackUserName: null,
        message: null,
        authorizeUrl: null,
        reason: null,
        installUrl: null,
        teamName: null,
      },
    };
    ipc.get.mockResolvedValue({ hook: deniedHook });
    ipc.setEnabled.mockReturnValue(
      new Promise<{ hook: SlackHookView }>((resolve) => {
        resolveEnable = resolve;
      }),
    );
    ipc.onStatusChanged.mockImplementation((listener: (view: SlackHookView) => void) => {
      pushStatus = listener;
      return () => {};
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );
    act(() => {
      pushStatus?.({
        ...BASE_HOOK,
        enabled: true,
        status: 'connected',
        binding: {
          state: 'confirmed',
          slackUserId: 'USER_NEW',
          slackUserName: 'new-user',
          message: null,
          authorizeUrl: null,
          reason: null,
          installUrl: null,
          teamName: 'New workspace',
        },
      });
    });
    await act(async () => {
      resolveEnable?.({ hook: deniedHook });
      await Promise.resolve();
    });

    expect(
      screen.queryByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    ).toBeNull();
  });

  it('restarts the initial multi-workspace authorization through the existing enable flow', async () => {
    const denied = {
      state: 'denied' as const,
      message: null,
      authorizeUrl: null,
      reason: null,
      installUrl: null,
      teamId: null,
      intent: 'add',
    };
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        status: 'connected',
        serverMultiTeam: true,
        pendingBind: denied,
        binding: {
          ...denied,
          slackUserId: null,
          slackUserName: null,
          teamName: null,
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );

    await waitFor(() => expect(ipc.setEnabled).toHaveBeenCalledWith(true));
    expect(ipc.addBinding).not.toHaveBeenCalled();
  });

  it('retries a failed additional Slack workspace without disturbing active bindings', async () => {
    const denied = {
      state: 'denied' as const,
      message: null,
      authorizeUrl: null,
      reason: null,
      installUrl: null,
      teamId: null,
      intent: 'add',
    };
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        enabled: true,
        status: 'connected',
        serverMultiTeam: true,
        bindings: [
          {
            teamId: 'TEAM_ACTIVE',
            teamName: 'Active workspace',
            slackUserId: 'USER_ACTIVE',
            slackUserName: 'active-user',
            displaced: false,
          },
        ],
        pendingBind: denied,
        binding: {
          ...denied,
          slackUserId: null,
          slackUserName: null,
          teamName: null,
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );

    await waitFor(() => expect(ipc.addBinding).toHaveBeenCalledOnce());
    expect(ipc.setEnabled).not.toHaveBeenCalled();
  });

  it('retries a pinned Slack workspace authorization with rebindTeam', async () => {
    const denied = {
      state: 'denied' as const,
      message: null,
      authorizeUrl: null,
      reason: null,
      installUrl: null,
      teamId: 'TEAM_PINNED',
      intent: 'rebind',
    };
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        enabled: true,
        status: 'connected',
        serverMultiTeam: true,
        bindings: [
          {
            teamId: 'TEAM_ACTIVE',
            teamName: 'Active workspace',
            slackUserId: 'USER_ACTIVE',
            slackUserName: 'active-user',
            displaced: false,
          },
        ],
        pendingBind: denied,
        binding: {
          ...denied,
          slackUserId: null,
          slackUserName: null,
          teamName: null,
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );

    await waitFor(() => expect(ipc.rebindTeam).toHaveBeenCalledWith('TEAM_PINNED'));
    expect(ipc.addBinding).not.toHaveBeenCalled();
    expect(ipc.setEnabled).not.toHaveBeenCalled();
  });

  it('re-runs the add flow instead of rebinding when an add attempt fails as already-bound', async () => {
    const alreadyBound = {
      state: 'failed' as const,
      message: null,
      authorizeUrl: null,
      reason: 'already-bound',
      installUrl: null,
      teamId: 'TEAM_ACTIVE',
      intent: 'add',
    };
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        enabled: true,
        status: 'connected',
        serverMultiTeam: true,
        bindings: [
          {
            teamId: 'TEAM_ACTIVE',
            teamName: 'Active workspace',
            slackUserId: 'USER_ACTIVE',
            slackUserName: 'active-user',
            displaced: false,
          },
        ],
        pendingBind: alreadyBound,
        binding: {
          ...alreadyBound,
          slackUserId: null,
          slackUserName: null,
          teamName: null,
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );

    await waitFor(() => expect(ipc.addBinding).toHaveBeenCalledOnce());
    expect(ipc.rebindTeam).not.toHaveBeenCalled();
    expect(ipc.setEnabled).not.toHaveBeenCalled();
  });

  it('keeps the retry in the add flow when a terminal add state echoes a teamId', async () => {
    const deniedWithTeam = {
      state: 'denied' as const,
      message: null,
      authorizeUrl: null,
      reason: null,
      installUrl: null,
      teamId: 'TEAM_ECHOED',
      intent: 'add' as const,
    };
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        enabled: true,
        status: 'connected',
        serverMultiTeam: true,
        bindings: [
          {
            teamId: 'TEAM_ACTIVE',
            teamName: 'Active workspace',
            slackUserId: 'USER_ACTIVE',
            slackUserName: 'active-user',
            displaced: false,
          },
        ],
        pendingBind: deniedWithTeam,
        binding: {
          ...deniedWithTeam,
          slackUserId: null,
          slackUserName: null,
          teamName: null,
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );

    await waitFor(() => expect(ipc.addBinding).toHaveBeenCalledOnce());
    expect(ipc.rebindTeam).not.toHaveBeenCalled();
    expect(ipc.setEnabled).not.toHaveBeenCalled();
  });

  it('blocks conflicting Slack authorization controls while reauthorization is in flight', async () => {
    let resolveAdd: ((value: { hook: SlackHookView }) => void) | undefined;
    ipc.addBinding.mockReturnValue(
      new Promise<{ hook: SlackHookView }>((resolve) => {
        resolveAdd = resolve;
      }),
    );
    const denied = {
      state: 'denied' as const,
      message: null,
      authorizeUrl: null,
      reason: null,
      installUrl: null,
      teamId: null,
      intent: 'add',
    };
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        enabled: true,
        status: 'connected',
        serverMultiTeam: true,
        bindings: [
          {
            teamId: 'TEAM_ACTIVE',
            teamName: 'Active workspace',
            slackUserId: 'USER_ACTIVE',
            slackUserName: 'active-user',
            displaced: false,
          },
        ],
        pendingBind: denied,
        binding: {
          ...denied,
          slackUserId: null,
          slackUserName: null,
          teamName: null,
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );
    const toggle = screen.getByRole('switch', {
      name: 'settings.remoteControl.hook.toggleAria',
    });
    const addWorkspace = screen.getByRole('button', {
      name: 'settings.remoteControl.hook.multi.addWorkspace',
    });
    const dismiss = screen.getByRole('button', {
      name: 'settings.remoteControl.hook.multi.dismiss',
    });
    expect(toggle).toHaveProperty('disabled', true);
    expect(addWorkspace).toHaveProperty('disabled', true);
    expect(dismiss).toHaveProperty('disabled', true);
    fireEvent.click(toggle);
    fireEvent.click(addWorkspace);
    fireEvent.click(dismiss);

    expect(ipc.addBinding).toHaveBeenCalledTimes(1);
    expect(ipc.setEnabled).not.toHaveBeenCalled();
    expect(ipc.cancelPendingBind).not.toHaveBeenCalled();
    await act(async () => {
      resolveAdd?.({ hook: BASE_HOOK });
      await Promise.resolve();
    });
  });

  it('unlocks Slack reauthorization after an IPC failure', async () => {
    ipc.setEnabled
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ hook: BASE_HOOK });
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        status: 'connected',
        binding: {
          state: 'expired',
          slackUserId: null,
          slackUserName: null,
          message: null,
          authorizeUrl: null,
          reason: null,
          installUrl: null,
          teamName: null,
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.binding.reauthorize',
      }),
    );

    await waitFor(() => expect(ipc.setEnabled).toHaveBeenCalledTimes(2));
  });

  it('shows the actionable Telegram transport error instead of only a generic failure', async () => {
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        telegram: {
          ...BASE_HOOK.telegram,
          status: 'error',
          lastError: 'Unexpected server response: 503',
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);

    expect(await screen.findByText('Unexpected server response: 503')).toBeTruthy();
  });

  it('does not let a delayed initial snapshot overwrite a newer pushed binding state', async () => {
    let resolveGet: ((value: { hook: SlackHookView }) => void) | undefined;
    let pushStatus: ((view: SlackHookView) => void) | undefined;
    ipc.get.mockReturnValue(
      new Promise<{ hook: SlackHookView }>((resolve) => {
        resolveGet = resolve;
      }),
    );
    ipc.onStatusChanged.mockImplementation((listener: (view: SlackHookView) => void) => {
      pushStatus = listener;
      return () => {};
    });

    render(<HookConnectionsSection />);
    await waitFor(() => expect(pushStatus).toBeTypeOf('function'));
    act(() => {
      pushStatus?.({
        ...BASE_HOOK,
        telegram: {
          ...BASE_HOOK.telegram,
          binding: {
            provider: 'telegram',
            state: 'awaiting_confirmation',
            attemptId: 'attempt-new',
            bindingId: null,
            principalId: 'telegram-user-1',
            principalName: 'Cindy User',
            scopeId: 'bot-1',
            scopeName: 'cindy_example_bot',
            connectUrl: 'https://t.me/cindy_example_bot?start=one-time-token',
            bindCode: null,
            expiresAt: Date.now() + 60_000,
            reason: null,
            remediationUrl: null,
            actions: ['open_connect_url', 'copy_connect_url', 'cancel'],
          },
        },
      });
    });
    await expandChannelCard(TELEGRAM_CARD);
    expect(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.telegram.cancel',
      }),
    ).toBeTruthy();

    await act(async () => {
      resolveGet?.({ hook: BASE_HOOK });
      await Promise.resolve();
    });
    expect(
      screen.queryByRole('button', {
        name: 'settings.remoteControl.hook.telegram.connect',
      }),
    ).toBeNull();
    expect(
      screen.getByRole('button', {
        name: 'settings.remoteControl.hook.telegram.cancel',
      }),
    ).toBeTruthy();
  });

  it('does not let an older action reply overwrite a newer local action reply', async () => {
    let resolveFirst: ((value: { hook: SlackHookView }) => void) | undefined;
    let resolveSecond: ((value: { hook: SlackHookView }) => void) | undefined;
    ipc.get.mockResolvedValue({ hook: BASE_HOOK });
    ipc.providerBindStart
      .mockReturnValueOnce(
        new Promise<{ hook: SlackHookView }>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<{ hook: SlackHookView }>((resolve) => {
          resolveSecond = resolve;
        }),
      );

    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);
    const connect = await screen.findByRole('button', {
      name: 'settings.remoteControl.hook.telegram.connect',
    });
    fireEvent.click(connect);
    fireEvent.click(connect);
    expect(ipc.providerBindStart).toHaveBeenCalledTimes(2);

    const pendingHook: SlackHookView = {
      ...BASE_HOOK,
      telegram: {
        ...BASE_HOOK.telegram,
        binding: {
          provider: 'telegram',
          state: 'pending',
          attemptId: 'attempt-new',
          bindingId: null,
          principalId: null,
          principalName: null,
          scopeId: 'bot-1',
          scopeName: 'cindy_example_bot',
          connectUrl: 'https://t.me/cindy_example_bot?start=one-time-token',
          bindCode: null,
          expiresAt: Date.now() + 60_000,
          reason: null,
          remediationUrl: null,
          actions: ['open_connect_url', 'copy_connect_url', 'cancel'],
        },
      },
    };
    await act(async () => {
      resolveSecond?.({ hook: pendingHook });
      await Promise.resolve();
    });
    expect(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.telegram.cancel',
      }),
    ).toBeTruthy();

    await act(async () => {
      resolveFirst?.({ hook: BASE_HOOK });
      await Promise.resolve();
    });
    expect(
      screen.queryByRole('button', {
        name: 'settings.remoteControl.hook.telegram.connect',
      }),
    ).toBeNull();
    expect(
      screen.getByRole('button', {
        name: 'settings.remoteControl.hook.telegram.cancel',
      }),
    ).toBeTruthy();
  });

  it('does not unlink a replacement Telegram binding from a stale confirmation', async () => {
    let pushStatus: ((view: SlackHookView) => void) | undefined;
    let resolveConfirm: ((value: boolean) => void) | undefined;
    dialog.confirm.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    );
    ipc.onStatusChanged.mockImplementation((listener: (view: SlackHookView) => void) => {
      pushStatus = listener;
      return () => {};
    });
    const confirmed = (bindingId: string): SlackHookView => ({
      ...BASE_HOOK,
      telegram: {
        ...BASE_HOOK.telegram,
        binding: {
          provider: 'telegram',
          state: 'confirmed',
          attemptId: null,
          bindingId,
          principalId: `user-${bindingId}`,
          principalName: 'Cindy User',
          scopeId: 'bot-1',
          scopeName: 'cindy_example_bot',
          connectUrl: null,
          bindCode: null,
          expiresAt: null,
          reason: null,
          remediationUrl: 'https://t.me/cindy_example_bot',
          actions: ['revoke'],
        },
      },
    });
    ipc.get.mockResolvedValue({ hook: confirmed('binding-1') });

    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.telegram.unlink',
      }),
    );
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledOnce());

    act(() => {
      pushStatus?.(confirmed('binding-2'));
    });
    await act(async () => {
      resolveConfirm?.(true);
      await Promise.resolve();
    });

    expect(ipc.providerBindRevoke).not.toHaveBeenCalled();
  });

  it('官方 Telegram 卡不再有「新对话配置」, 绑定后回应与引用设置收在「更多设置」里，隐藏群参与模式', async () => {
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        telegram: {
          ...BASE_HOOK.telegram,
          behaviorAvailable: true,
          binding: {
            provider: 'telegram',
            state: 'confirmed',
            attemptId: null,
            bindingId: 'binding-settings',
            principalId: '12345',
            principalName: 'Cindy User',
            scopeId: 'bot-1',
            scopeName: 'cindy_example_bot',
            connectUrl: null,
            bindCode: null,
            expiresAt: null,
            reason: null,
            remediationUrl: 'https://t.me/cindy_example_bot',
            actions: ['revoke'],
          },
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);
    expect(screen.queryByTestId('telegram-behavior')).toBeNull();
    fireEvent.click(screen.getByText('settings.imBot.sections.more').closest('button')!);
    expect(screen.getByTestId('telegram-behavior').getAttribute('data-binding-id')).toBe(
      'binding-settings',
    );
    expect(screen.queryByTestId('im-defaults-global')).toBeNull();
    expect(screen.queryByTestId('telegram-groups')).toBeNull();
  });

  it('老服务端(无 behavior 能力)时不渲染行为/群设置, 也不回退出「新对话配置」', async () => {
    ipc.get.mockResolvedValue({
      hook: {
        ...BASE_HOOK,
        telegram: {
          ...BASE_HOOK.telegram,
          behaviorAvailable: false,
          binding: {
            provider: 'telegram',
            state: 'confirmed',
            attemptId: null,
            bindingId: 'legacy-binding',
            principalId: '12345',
            principalName: 'Cindy User',
            scopeId: 'bot-1',
            scopeName: 'cindy_example_bot',
            connectUrl: null,
            bindCode: null,
            expiresAt: null,
            reason: null,
            remediationUrl: 'https://t.me/cindy_example_bot',
            actions: ['revoke'],
          },
        },
      },
    });

    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);
    expect(await screen.findAllByRole('radio')).not.toHaveLength(0);
    expect(screen.queryByTestId('telegram-behavior')).toBeNull();
    expect(screen.queryByTestId('telegram-groups')).toBeNull();
    expect(screen.queryByTestId('im-defaults-global')).toBeNull();
  });

  it('does not remove a changed Slack binding from a stale confirmation', async () => {
    let pushStatus: ((view: SlackHookView) => void) | undefined;
    let resolveConfirm: ((value: boolean) => void) | undefined;
    dialog.confirm.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    );
    ipc.onStatusChanged.mockImplementation((listener: (view: SlackHookView) => void) => {
      pushStatus = listener;
      return () => {};
    });
    const withBinding = (displaced: boolean): SlackHookView => ({
      ...BASE_HOOK,
      enabled: true,
      status: 'connected',
      serverMultiTeam: true,
      bindings: [
        {
          teamId: 'team-1',
          teamName: 'Cindy Team',
          slackUserId: 'user-1',
          slackUserName: 'Cindy User',
          displaced,
        },
      ],
    });
    ipc.get.mockResolvedValue({ hook: withBinding(false) });

    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.hook.multi.removeAria',
      }),
    );
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledOnce());

    act(() => {
      pushStatus?.(withBinding(true));
    });
    await act(async () => {
      resolveConfirm?.(true);
      await Promise.resolve();
    });

    expect(ipc.revokeTeam).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'server capability lost', supported: false, enabled: true, removes: false },
    { name: 'communication disabled', supported: true, enabled: false, removes: false },
    { name: 'communication grant removed', supported: true, enabled: undefined, removes: false },
    { name: 'unchanged grant', supported: true, enabled: true, removes: true },
  ])('rechecks Slack removal confirmation: $name', async ({ supported, enabled, removes }) => {
    let pushStatus: ((view: SlackHookView) => void) | undefined;
    let resolveConfirm: ((value: boolean) => void) | undefined;
    dialog.confirm.mockReturnValue(new Promise<boolean>((resolve) => { resolveConfirm = resolve; }));
    ipc.onStatusChanged.mockImplementation((listener: (view: SlackHookView) => void) => {
      pushStatus = listener;
      return () => {};
    });
    const initial: SlackHookView = {
      ...BASE_HOOK,
      enabled: true,
      status: 'connected',
      serverMultiTeam: true,
      serverSlackCommunications: true,
      bindings: [{
        teamId: 'team-1', teamName: 'Cindy Team', slackUserId: 'user-1',
        slackUserName: 'Cindy User', displaced: true, communicationsEnabled: true,
      }],
    };
    ipc.get.mockResolvedValue({ hook: initial });
    render(<HookConnectionsSection />);
    await expandChannelCard(SLACK_CARD);
    fireEvent.click(await screen.findByRole('button', {
      name: 'settings.remoteControl.hook.multi.removeAria',
    }));
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledOnce());
    expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: 'settings.remoteControl.hook.multi.removeCommunicationsConfirmDescription',
    }));
    act(() => {
      pushStatus?.({
        ...initial,
        serverSlackCommunications: supported,
        bindings: [{ ...initial.bindings[0], communicationsEnabled: enabled }],
      });
    });
    await act(async () => { resolveConfirm?.(true); });
    if (removes) {
      expect(ipc.revokeTeam).toHaveBeenCalledExactlyOnceWith('team-1');
    } else {
      expect(ipc.revokeTeam).not.toHaveBeenCalled();
    }
  });

  it('默认项目是项目区块里唯一的一组单选, 各渠道卡里不再各有一个', async () => {
    const lane = {
      enabled: true,
      url: 'wss://x-hook.example.test',
      status: 'connected' as const,
      lastError: null,
      available: true,
      capabilityPending: false,
      defaultWorkspace: null,
      binding: null,
    };
    const hook: SlackHookView = {
      ...BASE_HOOK,
      workspaces: { cindy: '/code/cindy' },
      x: lane,
      telegram: { ...lane, url: 'wss://tg-hook.example.test' },
    };
    ipc.get.mockResolvedValue({ hook });

    render(<HookConnectionsSection />);
    const radios = await screen.findAllByRole('radio');
    expect(radios).toHaveLength(2);
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    expect(radios[1].getAttribute('aria-checked')).toBe('false');
    await expandChannelCard(X_CARD);
    await expandChannelCard(TELEGRAM_CARD);
    expect(screen.getAllByRole('radio')).toHaveLength(2);

    fireEvent.click(radios[1]);
    await waitFor(() => expect(ipc.setProviderDefaultWorkspace).toHaveBeenCalledTimes(1));
    expect(ipc.setProviderDefaultWorkspace.mock.calls[0][1]).toBe('cindy');
  });

  function hookWithWorkdirs(
    telegramDefault: string | null,
    opts: { telegramEnabled?: boolean } = {},
  ): SlackHookView {
    const lane = {
      enabled: true,
      url: 'wss://tg-hook.example.test',
      status: 'connected' as const,
      lastError: null,
      available: true,
      capabilityPending: false,
      defaultWorkspace: telegramDefault,
      binding: null,
    };
    return {
      ...BASE_HOOK,
      workspaces: { cindy: '/Users/dash/Code/cindy', blog: '/Users/dash/Code/blog' },
      telegram: { ...lane, enabled: opts.telegramEnabled ?? true },
      x: { ...lane, url: 'wss://x-hook.example.test', defaultWorkspace: null },
    };
  }

  it('方向键能在目录之间切换默认工作目录(roving tabIndex 之外还要能换项)', async () => {
    ipc.get.mockResolvedValue({ hook: hookWithWorkdirs(null) });
    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);

    const radios = await screen.findAllByRole('radio');
    expect(radios).toHaveLength(3);
    radios[0].focus();
    fireEvent.keyDown(radios[0], { key: 'ArrowDown' });
    await waitFor(() => expect(ipc.setProviderDefaultWorkspace).toHaveBeenCalledTimes(1));
    expect(ipc.setProviderDefaultWorkspace.mock.calls[0][1]).toBe('cindy');
    expect(document.activeElement).toBe(radios[1]);
  });

  it('项目区块列出侧栏项目且不可在此改名; 添加项目走 addProject 并刷新清单', async () => {
    ipc.get.mockResolvedValue({ hook: hookWithWorkdirs('cindy') });
    ipc.showOpenDirectoryDialog.mockResolvedValue({ canceled: false, path: '/code/new-project' });
    ipc.addProject.mockResolvedValue({
      hook: { ...hookWithWorkdirs('cindy'), workspaces: { 'new-project': '/code/new-project' } },
    });
    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);
    await screen.findAllByRole('radio');

    expect(screen.getByText('cindy')).toBeTruthy();
    expect(screen.queryByDisplayValue('cindy')).toBeNull();

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.remoteControl.hook.form.addProject' }),
    );
    await waitFor(() => expect(ipc.addProject).toHaveBeenCalledWith('/code/new-project'));
    expect(await screen.findByText('new-project')).toBeTruthy();
    expect(screen.queryByText('blog')).toBeNull();
  });

  it('项目可从 IM 移除并加回: 先说明影响, 取消不动, 对话行没有移除', async () => {
    const buddy = '/profile/owners/o1/bots/bot_1/workspace';
    const listed = { ...hookWithWorkdirs('cindy'), workspaces: { cindy: '/code/cindy', 'Buddy A': buddy }, removedProjects: {} };
    const removed = { ...hookWithWorkdirs(null), workspaces: { 'Buddy A': buddy }, removedProjects: { cindy: '/code/cindy' } };
    ipc.get.mockResolvedValue({ hook: listed });
    ipc.removeProject.mockResolvedValue({ hook: removed });
    ipc.addProject.mockResolvedValue({ hook: listed });
    const maker = (window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI.maker;
    maker.imExistingTasksFollowDefault = vi.fn();
    maker.imExistingTasksList = ipc.imExistingTasksList;
    ipc.imExistingTasksList.mockResolvedValue({
      tasks: [{ sessionId: 's1', title: 'T', channel: 'feishu', personal: false, workspace: 'cindy', followsDefault: true }],
      projectUses: [{ workspace: 'cindy', channel: 'telegram', scope: 'chat', name: '产品群' }],
    });
    const key = (name: string) => `settings.remoteControl.hook.removeProject.${name}`;
    const effects = () => {
      const { content } = dialog.confirm.mock.lastCall![0] as { content: ReactElement };
      const view = render(content);
      const lines = [...view.container.querySelectorAll('li')].map((line) => line.textContent);
      view.unmount();
      return lines;
    };
    render(<HookConnectionsSection show="projects" />);
    await screen.findByText('cindy');
    await waitFor(() => expect(ipc.imExistingTasksList).toHaveBeenCalled());
    const buttons = screen.getAllByRole('button', { name: key('aria') });
    expect(buttons).toHaveLength(2);

    dialog.confirm.mockResolvedValueOnce(false);
    fireEvent.click(buttons[1]);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(1));
    expect(dialog.confirm.mock.lastCall![0]).toMatchObject({ description: key('descriptionBuddy') });
    expect(effects()).toEqual([key('effectChats')]);
    expect(ipc.removeProject).not.toHaveBeenCalled();

    fireEvent.click(buttons[0]);
    await waitFor(() => expect(ipc.removeProject).toHaveBeenCalledWith('/code/cindy'));
    expect(dialog.confirm.mock.lastCall![0]).toMatchObject({ description: key('description') });
    expect(effects()).toEqual([key('effectDefault'), key('effectChosen'), key('effectTasks'), key('effectChats')]);

    fireEvent.click(await screen.findByText(key('removedTitle')));
    fireEvent.click(await screen.findByRole('button', { name: key('restoreAria') }));
    await waitFor(() => expect(ipc.addProject).toHaveBeenCalledWith('/code/cindy'));
    await waitFor(() => expect(screen.queryByText(key('removedTitle'))).toBeNull());
  });

  it('确认框打开期间换了账号: 旧确认作废, 不移除', async () => {
    ipc.get.mockResolvedValue({ hook: { ...hookWithWorkdirs('cindy'), removedProjects: {} } });
    const answer = Promise.withResolvers<boolean>();
    dialog.confirm.mockReturnValueOnce(answer.promise);
    render(<HookConnectionsSection show="projects" />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'settings.remoteControl.hook.removeProject.aria' }))[0]);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalled());
    const owner = getDataOwnerGeneration();
    setDataOwnerGeneration('another-owner', owner.generation + 1);
    await act(async () => { answer.resolve(true); await answer.promise; });
    expect(ipc.removeProject).not.toHaveBeenCalled();
    setDataOwnerGeneration(owner.dataOwnerId, owner.generation + 2);
  });

  it('另一端版本较旧、没有移除能力时不显示移除', async () => {
    ipc.get.mockResolvedValue({ hook: hookWithWorkdirs('cindy') });
    render(<HookConnectionsSection show="projects" />);
    await screen.findByText('cindy');
    expect(screen.queryByRole('button', { name: 'settings.remoteControl.hook.removeProject.aria' })).toBeNull();
  });

  it('设置页不再提示旧版全局默认, 也不从界面发起重置', async () => {
    ipc.get.mockResolvedValue({ hook: hookWithWorkdirs(null) });
    ipc.imDefaultSettingsGet.mockResolvedValue({
      isCustomized: true,
      customizedKeys: ['agentKind'],
      agentKind: 'codex',
      agents: {},
    });
    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);
    await screen.findAllByRole('radio');
    expect(screen.queryByTestId('hook-legacy-global-defaults')).toBeNull();
    expect(ipc.imDefaultSettingsReset).not.toHaveBeenCalled();
  });

  function xUnboundHook(): SlackHookView {
    return {
      ...BASE_HOOK,
      x: { ...BASE_HOOK.x, url: 'wss://x-hook.example.test' },
    };
  }

  function xConfirmedHook(principalId: string): SlackHookView {
    return {
      ...BASE_HOOK,
      x: {
        enabled: true,
        url: 'wss://x-hook.example.test',
        status: 'connected',
        lastError: null,
        available: true,
        capabilityPending: false,
        defaultWorkspace: null,
        binding: {
          provider: 'x',
          state: 'confirmed',
          attemptId: null,
          bindingId: `x-binding-${principalId}`,
          principalId,
          principalName: '@dash',
          scopeId: 'bot-x',
          scopeName: 'CindyBot',
          connectUrl: null,
          bindCode: null,
          expiresAt: null,
          reason: null,
          remediationUrl: 'https://x.com/CindyBot',
          actions: ['open_provider', 'revoke'],
        },
      },
    };
  }

  it('用法与风险小节只出现在 X 卡: Telegram 是私密通道, 没有这条性质差异', async () => {
    ipc.get.mockResolvedValue({ hook: xUnboundHook() });
    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);
    expect(
      await screen.findByText('settings.remoteControl.hook.x.guide.riskPublicBody'),
    ).toBeTruthy();

    cleanup();
    ipc.get.mockResolvedValue({ hook: xUnboundHook() });
    render(<HookConnectionsSection />);
    await expandChannelCard(TELEGRAM_CARD);
    expect(screen.queryByText('settings.remoteControl.hook.x.guide.riskPublicBody')).toBeNull();
  });

  it('说明区可选可复制: 弹窗根节点带 select-none, 不覆盖就复制不了 @askmycindy', async () => {
    ipc.get.mockResolvedValue({ hook: xUnboundHook() });
    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);
    const body = await screen.findByText('settings.remoteControl.hook.x.guide.usageBody');
    const root = body.closest('.select-text');
    expect(root, 'XUsageGuide 根节点必须带 select-text 覆盖弹窗的 select-none').not.toBeNull();
    expect(root?.textContent?.includes('settings.remoteControl.hook.x.guide.withdrawBody')).toBe(
      true,
    );
  });

  it('说明区没有任何小于 12px 的字号: 这是逐句阅读的正文, 不是辅助标签', async () => {
    ipc.get.mockResolvedValue({ hook: xUnboundHook() });
    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);
    const root = (await screen.findByText('settings.remoteControl.hook.x.guide.usageBody')).closest(
      '.select-text',
    );
    expect(root).not.toBeNull();

    const tooSmall: string[] = [];
    for (const el of [root!, ...Array.from(root!.querySelectorAll('*'))]) {
      for (const cls of Array.from(el.classList)) {
        const px = /^text-(\d+)$/.exec(cls)?.[1] ?? /^text-\[(\d+)px\]$/.exec(cls)?.[1];
        if (px !== undefined && Number(px) < 12) tooSmall.push(cls);
      }
    }
    expect(tooSmall, `说明区出现了小于 12px 的字号: ${tooSmall.join(', ')}`).toEqual([]);
  });

  it('三组都在场, 且「默认工作目录」那条风险必须写出来', async () => {
    ipc.get.mockResolvedValue({ hook: xUnboundHook() });
    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);
    for (const key of [
      'usageLabel',
      'usageBody',
      'riskLabel',
      'riskPublicBody',
      'riskWorkdirBody',
      'withdrawLabel',
      'withdrawBody',
    ]) {
      expect(await screen.findByText(`settings.remoteControl.hook.x.guide.${key}`)).toBeTruthy();
    }
  });

  it('X 未启用、未绑定时小节照样显示: 评估阶段最需要看到风险', async () => {
    ipc.get.mockResolvedValue({ hook: xUnboundHook() });
    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);
    expect(
      await screen.findByText('settings.remoteControl.hook.x.guide.riskWorkdirBody'),
    ).toBeTruthy();
  });

  it('首次绑定成功弹一次确认门: 单按钮、不可用取消绕过', async () => {
    ipc.get.mockResolvedValue({ hook: xConfirmedHook('x-user-1') });
    render(<HookConnectionsSection />);

    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(1));
    expect(dialog.confirm.mock.calls[0][0]).toMatchObject({
      title: 'settings.remoteControl.hook.x.guide.ackTitle',
      confirmText: 'settings.remoteControl.hook.x.guide.ackConfirm',
      showCancel: false,
    });
  });

  it('点过「我明白」之后不再弹: 一次性告知, 不是每次开设置都拦', async () => {
    ipc.get.mockResolvedValue({ hook: xConfirmedHook('x-user-1') });
    render(<HookConnectionsSection />);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(1));

    cleanup();
    dialog.confirm.mockClear();
    ipc.get.mockResolvedValue({ hook: xConfirmedHook('x-user-1') });
    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);
    await waitFor(() =>
      expect(screen.queryByText('settings.remoteControl.hook.x.guide.usageBody')).toBeTruthy(),
    );
    expect(dialog.confirm).not.toHaveBeenCalled();
  });

  it('换绑到另一个 X 账号会再确认一次: 新账号 = 新的公开面', async () => {
    ipc.get.mockResolvedValue({ hook: xConfirmedHook('x-user-1') });
    render(<HookConnectionsSection />);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(1));

    cleanup();
    dialog.confirm.mockClear();
    ipc.get.mockResolvedValue({ hook: xConfirmedHook('x-user-2') });
    render(<HookConnectionsSection />);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(1));
  });

  it('Esc / 点遮罩关掉不算已知晓: 下次仍然弹', async () => {
    dialog.confirm.mockResolvedValue(false);
    ipc.get.mockResolvedValue({ hook: xConfirmedHook('x-user-1') });
    render(<HookConnectionsSection />);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(1));

    cleanup();
    dialog.confirm.mockClear();
    dialog.confirm.mockResolvedValue(true);
    ipc.get.mockResolvedValue({ hook: xConfirmedHook('x-user-1') });
    render(<HookConnectionsSection />);
    await waitFor(() => expect(dialog.confirm).toHaveBeenCalledTimes(1));
  });

  it('未绑定 / 绑定中不弹确认门: 只在转入 confirmed 那一沿', async () => {
    const pending = xConfirmedHook('x-user-1');
    ipc.get.mockResolvedValue({
      hook: {
        ...pending,
        x: {
          ...pending.x,
          binding: { ...pending.x.binding!, state: 'pending' as const },
        },
      },
    });
    render(<HookConnectionsSection />);
    await expandChannelCard(X_CARD);
    await waitFor(() =>
      expect(screen.queryByText('settings.remoteControl.hook.x.guide.usageBody')).toBeTruthy(),
    );
    expect(dialog.confirm).not.toHaveBeenCalled();
  });
});
