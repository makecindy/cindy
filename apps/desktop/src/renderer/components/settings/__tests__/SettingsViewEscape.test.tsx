/**
 * 设置页 Esc 的页面级接线（#5845）：PI 扩展子页先回到「通用」、帮助面板先关，
 * 再按一次才退出设置。各分区内容与本测试无关，统一替换为空壳。
 * @vitest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type Location } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiffPanelShell } from '@/components/diff-panel/DiffPanelShell';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { SettingsView } from '../SettingsView';
import '../VoiceInputSection';
import type { useVoiceInputModelSelection } from '@/hooks/useVoiceInputModelSelection';
import type { VoiceSpeakerFilterStatus } from '../../../../shared/voiceSpeakerFilter';
import { getAgentIslandSoundSettings, setAgentIslandEnabled, setAgentIslandSoundSettings } from '@/hooks/useAgentIslandSettings';
import { LocaleProvider, useLocale } from '@/hooks/useLocale';
import { WallpaperSettingsProvider } from '@/hooks/useWallpaperSettings';
import { DEFAULT_APPEARANCE_SETTINGS, type AppearanceSettings } from '../../../../shared/appearanceSettings';
import { getDefaultVoiceInputSettings } from '../../../../shared/voiceInputData';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => ({
    'settings.voiceInput.serviceSource.customAsr.websocketUrl.label': 'WebSocket URL',
    'settings.voiceInput.refinement.instructions.label': 'Refinement instructions',
    'settings.voiceInput.speakerFilter.hint': 'Recognize only your voice',
    'settings.voiceInput.speakerFilter.unsupported': 'Speaker filter unavailable',
    'settings.voiceInput.speakerFilter.strictness.label': 'Voice match strictness',
    'settings.agentIsland.skins.whitesnow.name': 'Apple Girl',
    'settings.agentIsland.soundOptions.startup-chime': 'Startup chime',
    'settings.taskEditor.label': 'Task editor picker',
    'settings.language.classical.label': 'Classical script and style',
    'settings.appearance.wallpaper.motionDynamic': 'Dynamic wallpaper',
  }[key] ?? key) }),
}));
const auth = vi.hoisted(() => ({
  mode: 'local' as 'local' | 'cloud',
  dataOwnerId: null as string | null,
  user: null as { name: string; membershipKind: 'personal' } | null,
  cloudAccess: 'hidden',
}));
vi.mock('@/features/cloud-settings/CloudInstanceAccess', () => ({
  useCloudInstanceAccess: () => auth.cloudAccess,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalDataOwnerGeneration: () => getDataOwnerGeneration().generation,
  useAuth: () => ({ mode: auth.mode, dataOwnerId: auth.dataOwnerId, user: auth.user }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(false) }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [],
}));
vi.mock('@/lib/useCindyVersions', () => ({
  useCindyVersions: () => ({ state: 'idle' }),
}));

const { Stub, voicePage, slowSection } = vi.hoisted(() => ({
  Stub: () => null, voicePage: { real: false },
  slowSection: { promise: null as Promise<void> | null, attempts: 0 },
}));
vi.mock('../VoiceConversationGlobalSettingsCard', () => ({ VoiceConversationGlobalSettingsCard: Stub }));
vi.mock('../VoiceSpeakerFilterCard', () => ({ VoiceSpeakerFilterCard: Stub }));
vi.mock('../VoiceOfflineAsrCard', () => ({ VoiceOfflineAsrCard: Stub }));
vi.mock('../UserProfileCard', () => ({ UserProfileCard: Stub }));
vi.mock('../VoiceInputSection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../VoiceInputSection')>();
  return {
    VoiceInputSection: ({ modelSelection }: { modelSelection: ReturnType<typeof useVoiceInputModelSelection> }) => (
      voicePage.real ? <actual.VoiceInputSection modelSelection={modelSelection} /> : (
        <>
          <button onClick={() => void modelSelection.setAsrProvider('openai')}>Use preset ASR</button>
          <button onClick={() => void modelSelection.setAsrProvider('custom-realtime-asr')}>Use custom ASR</button>
        </>
      )
    ),
  };
});
vi.mock('../AppearanceSection', () => ({ AppearanceSection: () => {
  if (slowSection.promise) { slowSection.attempts += 1; throw slowSection.promise; }
  return null;
} }));
vi.mock('../SubagentModelSection', () => ({ SubagentModelSection: Stub }));
vi.mock('../AuxiliaryModelSection', () => ({ AuxiliaryModelSection: Stub }));
const providersStub = vi.hoisted(() => ({
  mounts: 0,
  cachedSmartRoutes: false,
  beforeRoutingRender: undefined as (() => void) | undefined,
}));
vi.mock('@/features/model-groups/modelGroupsClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/model-groups/modelGroupsClient')>(),
  hasCachedSmartRoutes: () => providersStub.cachedSmartRoutes,
}));
vi.mock('../ProvidersSection', async () => {
  const { useEffect } = await import('react');
  function ProvidersSection({ routing, onRoutingChange }: { routing?: boolean; onRoutingChange?: (next: boolean) => void }) {
    useEffect(() => { providersStub.mounts += 1; }, []);
    if (routing) providersStub.beforeRoutingRender?.();
    return <button type="button" data-testid="providers-stub" data-routing={String(!!routing)} onClick={() => onRoutingChange?.(!routing)} />;
  }
  return { ProvidersSection };
});
vi.mock('../McpServersSection', () => ({ McpServersSection: Stub }));
vi.mock('../RemoteControlSection', async () => {
  const { useRemoteDevicesDeepLink } = await import('../useRemoteDevicesDeepLink');
  return {
    RemoteControlSection() {
      const { devicesOpen, toggleDevices } = useRemoteDevicesDeepLink();
      return <button aria-expanded={devicesOpen} onClick={toggleDevices}>Devices</button>;
    },
  };
});
vi.mock('../LocalAgentSection', () => ({ LocalAgentSection: Stub }));
vi.mock('@/features/device-link/SharedTaskDialog', () => ({ SharedTaskDialog: Stub }));
vi.mock('../NotificationSection', () => ({ NotificationSection: Stub }));
vi.mock('../WindowBehaviorSection', () => ({ WindowBehaviorSection: Stub }));
vi.mock('../AwayFromComputerSection', () => ({ AwayFromComputerSection: Stub }));
vi.mock('../ComposerSendShortcutSection', () => ({ ComposerSendShortcutSection: Stub }));
vi.mock('../KeyboardShortcutsSection', () => ({ KeyboardShortcutsSection: Stub }));
vi.mock('../AgentIslandSection', () => ({ AgentIslandSection: Stub }));
const editorPage = vi.hoisted(() => ({ real: false }));
vi.mock('../TaskEditorSection', async (importOriginal) => {
  const { TaskEditorSection } = await importOriginal<typeof import('../TaskEditorSection')>();
  return {
    TaskEditorSection: (props: Parameters<typeof TaskEditorSection>[0]) =>
      editorPage.real ? <TaskEditorSection {...props} /> : null,
  };
});
vi.mock('../LanguageSection', () => ({ LanguageSection: Stub }));
vi.mock('../LogoutSection', () => ({ LogoutSection: Stub }));
vi.mock('../AboutSection', () => ({ AboutSection: Stub }));
vi.mock('../WorktreeRecycleCard', () => ({ WorktreeRecycleCard: Stub }));
vi.mock('../StorageManagementCard', () => ({ StorageManagementCard: Stub }));
vi.mock('../UserPromptSection', () => ({ UserPromptSection: Stub }));
vi.mock('../CompactionSection', () => ({ CompactionSection: Stub }));
vi.mock('../TerminalShellSection', () => ({ TerminalShellSection: Stub }));
vi.mock('../LinkOpenSection', () => ({ LinkOpenSection: Stub }));
vi.mock('../StreamFadeSection', () => ({ StreamFadeSection: Stub }));
vi.mock('../TipsSection', () => ({ TipsSection: Stub }));
vi.mock('../ExperimentalSection', () => ({ ExperimentalSection: Stub }));
vi.mock('../GitSafetySection', () => ({ GitSafetySection: Stub }));
vi.mock('../SessionImportSection', () => ({ SessionImportSection: Stub }));
vi.mock('../AgentResourceSection', () => ({ AgentResourceSection: Stub }));
vi.mock('../CollaborationSection', () => ({ CollaborationSection: Stub }));
vi.mock('../NewChatDefaultPermissionSection', () => ({ NewChatDefaultPermissionSection: Stub }));
vi.mock('../BuiltinToolsSection', () => ({ BuiltinToolsSection: Stub }));
vi.mock('../ComputerUseSection', () => ({ ComputerUseSection: Stub }));
vi.mock('../CindyMakeSection', () => ({ CindyMakeSection: Stub }));
vi.mock('../SettingsCatalogPanel', () => ({ SettingsCatalogPanel: Stub }));
vi.mock('@/features/billing/BillingPage', () => ({
  BillingSettingsSection: ({ accountName }: { accountName?: string | null }) => (
    <p data-testid="billing-account-name">{accountName ?? 'none'}</p>
  ),
}));
vi.mock('@/features/bots/BotsGlobalSettingsSection', () => ({ BotsGlobalSettingsSection: Stub }));
vi.mock('../usage/UsageHistorySection', () => ({ UsageHistorySection: Stub }));
vi.mock('../ImBotSection', () => ({
  ImBotSection: Stub,
  isImBotSettingsGroup: (value: unknown) => value === 'cindy' || value === 'personal',
  isImBotSettingsApp: (value: unknown) => typeof value === 'string' && ['wechat', 'feishu', 'telegram', 'slack', 'discord', 'wecom', 'dingtalk', 'x'].includes(value),
}));
vi.mock('../PiPackagesSection', () => ({
  PiPackagesSection: () => <p>PI packages</p>,
}));
const memoryPanel = vi.hoisted(() => ({
  inDetail: false,
  leave: vi.fn(async () => true),
  back: vi.fn(async () => false),
}));
vi.mock('../MemoryEntriesPanel', async () => {
  const { useEffect } = await import('react');
  return { MemoryEntriesPanel: ({ backRef, leaveRef, initialTask, onBack }: {
    onBack: () => void;
    backRef: { current: (() => Promise<boolean>) | null };
    leaveRef: { current: (() => Promise<boolean>) | null };
    initialTask?: { workingDir: string } | null;
  }) => {
    backRef.current = async () => {
      if (!memoryPanel.inDetail) return memoryPanel.back();
      memoryPanel.inDetail = false;
      return true;
    };
    useEffect(() => {
      leaveRef.current = memoryPanel.leave;
      return () => { leaveRef.current = null; };
    }, [leaveRef]);
    return <>
      <button onClick={onBack}>Back to personalization</button>
      <p>Saved memories: {initialTask?.workingDir}</p>
    </>;
  } };
});
vi.mock('../HelpSection', () => ({
  HelpSection: ({ onAskHelp }: { onAskHelp: () => void }) => (
    <button type="button" onClick={onAskHelp}>
      Ask help
    </button>
  ),
}));
vi.mock('../HelpAssistantPanel', () => ({
  HelpAssistantPanel: ({ open, onClose }: { open: boolean; onClose: () => void }) => (
    <DiffPanelShell open={open} onClose={onClose} ariaLabel="Help assistant" title="Help">
      <p>Help thread</p>
    </DiffPanelShell>
  ),
}));

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <>
    <output data-testid="location">{location.pathname + location.search}</output>
    <output data-testid="location-state">{JSON.stringify(location.state)}</output>
    <button onClick={() => navigate('/settings?tab=providers', { replace: true })}>Open ordinary settings</button>
  </>;
}

function renderSettings(entry: string | Partial<Location>) {
  return render(settingsTree(entry));
}

function settingsTree(entry: string | Partial<Location>) {
  return (
    <LocaleProvider>
      <WallpaperSettingsProvider>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route path="/settings" element={<SettingsView />} />
            <Route path="/" element={<p>Home</p>} />
            <Route path="/task/:id" element={<p>Task</p>} />
          </Routes>
          <LocationProbe />
          <LocaleControls />
        </MemoryRouter>
      </WallpaperSettingsProvider>
    </LocaleProvider>
  );
}

function LocaleControls() {
  const { setLocale } = useLocale();
  return (
    <>
      <button onClick={() => setLocale('zh-Hans-x-lzh')}>Use classical locale</button>
      <button onClick={() => setLocale('en')}>Use English locale</button>
    </>
  );
}

function pressEscape() {
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  });
}

const location = () => screen.getByTestId('location').textContent;

beforeEach(() => {
  editorPage.real = false;
  voicePage.real = false;
  memoryPanel.leave.mockReset();
  memoryPanel.back.mockReset();
  providersStub.cachedSmartRoutes = false;
  auth.mode = 'local';
  auth.dataOwnerId = null;
  auth.user = null;
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('electronAPI', { platform: 'darwin', osRelease: '23.0.0', appVersion: '1.0.0',
    maker: {
      memoryGet: async () => ({ enabled: true }),
      memoryGetSettingsState: async () => ({ isCustomized: false }),
    },
    agentIsland: { setEnabled: vi.fn(async () => ({ ok: true })), setSoundSettings: vi.fn(async () => ({ ok: true })) }, voiceInput: {
    getModelSelection: vi.fn(async () => ({ selection: { serviceMode: 'cindy', asrProvider: 'openai' } })),
    onDataChanged: () => () => {},
  } });
  Element.prototype.scrollTo = function (options?: ScrollToOptions | number, y?: number) {
    this.scrollTop = typeof options === 'number' ? y ?? 0 : options?.top ?? 0;
  };
});

afterEach(() => {
  setDataOwnerGeneration(null);
  localStorage.clear();
  vi.unstubAllGlobals();
  auth.mode = 'local';
  auth.cloudAccess = 'hidden';
});

describe('SettingsView Escape', () => {
  it.each([undefined, '//evil', '/settings?tab=x', '/task/../settings', '/\\evil'])(
    'returns home without a safe return path (%s)', async returnTo => {
      renderSettings({ pathname: '/settings', state: returnTo === undefined ? null : { returnTo } });
      fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
      await waitFor(() => expect(location()).toBe('/'));
    },
  );

  it('opens the same page again with fresh values once a settings file can be read again', async () => {
    let announce: (event: { section: string; ownerStamp: { dataOwnerId: string; ownerGeneration: number } }) => void = () => {};
    Object.assign(window.electronAPI, { appPreferenceControl: {
      onSettingsChanged: (listener: typeof announce) => { announce = listener; return () => {}; },
    } });
    setDataOwnerGeneration('owner-a', 3);
    renderSettings('/settings?tab=providers');
    await screen.findByTestId('providers-stub');
    const mounted = providersStub.mounts;
    act(() => announce({ section: 'recovered-settings', ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 2 } }));
    expect(providersStub.mounts).toBe(mounted);
    act(() => announce({ section: 'recovered-settings', ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 3 } }));
    await waitFor(() => expect(providersStub.mounts).toBe(mounted + 1));
    expect(location()).toBe('/settings?tab=providers');
  });

  it.each(['escape', 'back'] as const)('preserves return state through an internal tab change (%s)', async action => {
    const returnState = { restoreOrcaTeam: { kind: 'new-task' }, retained: true };
    renderSettings({ pathname: '/settings', state: { returnTo: '/task/team?kept=1', returnState } });
    const mounted = providersStub.mounts;
    fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.providers' }));
    await waitFor(() => expect(location()).toBe('/settings?tab=providers'));
    await waitFor(() => expect(providersStub.mounts).toBe(mounted + 1));
    if (action === 'escape') pressEscape();
    else fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    await waitFor(() => expect(location()).toBe('/task/team?kept=1'));
    expect(screen.getByTestId('location-state').textContent).toBe(JSON.stringify(returnState));
  });

  it('returns to the team after collapsing devices opened from settings search', async () => {
    auth.mode = 'cloud';
    auth.user = { name: '小鱼', membershipKind: 'personal' };
    const owner = getDataOwnerGeneration();
    const returnState = { restoreOrcaTeam: { kind: 'enable-team', leadSessionId: 'team', owner } };
    renderSettings({
      pathname: '/settings',
      state: { returnTo: '/task/team?kept=1', returnState, returnOwner: owner },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'settings.search.ariaLabel' }), {
      target: { value: '我的设备' },
    });
    fireEvent.click(await screen.findByRole('option'));
    await waitFor(() => expect(location()).toContain('section=remoteControl.devices'));
    fireEvent.click(await screen.findByRole('button', { name: 'Devices', expanded: true }));
    await waitFor(() => expect(location()).toBe('/settings?tab=remote-control'));

    pressEscape();
    await waitFor(() => expect(location()).toBe('/task/team?kept=1'));
    expect(screen.getByTestId('location-state').textContent).toBe(JSON.stringify(returnState));
  });

  it.each(['manageProviders', 'openAuxiliary'] as const)(
    'returns to the team after navigating from voice input (%s)', async action => {
      voicePage.real = true;
      const owner = getDataOwnerGeneration();
      const returnState = { restoreOrcaTeam: { kind: 'enable-team', leadSessionId: 'team', owner }, retained: true };
      const snapshot = {
        selection: { serviceMode: 'byok', asrProvider: 'openai',
          refinerProviderChainSource: 'configured', refinerProviderChain: [] as string[] },
        asrProfiles: [], refinerProfiles: [],
        readiness: { ok: false, provider: 'openai', auth: 'api-key' },
      };
      const permissions = { microphone: { ok: true, status: 'granted' } };
      Object.assign(window.electronAPI.voiceInput, {
        getModelSelection: vi.fn(async () => structuredClone(snapshot)),
        getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('darwin') }),
        getHistory: () => [],
        setGlobalShortcut: vi.fn(async () => ({ ok: true })),
        getSystemPermissionsCached: () => permissions,
        getSystemPermissions: async () => permissions,
      });
      await act(async () => {
        renderSettings({
          pathname: '/settings', search: '?tab=voice-input',
          state: { returnTo: '/task/team?kept=1', returnState, returnOwner: owner },
        });
      });
      const label = action === 'manageProviders'
        ? 'settings.voiceInput.serviceSource.manageProviders'
        : 'settings.voiceInput.serviceSource.refiner.openAuxiliary';
      const targetSearch = action === 'manageProviders' ? 'tab=providers' : 'tab=personalization';
      fireEvent.click(await screen.findByRole('button', { name: label }, { timeout: 5000 }));
      await waitFor(() => expect(location()).toContain(targetSearch));

      pressEscape();
      await waitFor(() => expect(location()).toBe('/task/team?kept=1'));
      expect(screen.getByTestId('location-state').textContent).toBe(JSON.stringify(returnState));
    },
  );

  it.each(['escape', 'back'] as const)('returns to the team after opening and closing saved memories (%s)', async action => {
    const owner = getDataOwnerGeneration();
    const returnState = { restoreOrcaTeam: { kind: 'enable-team', leadSessionId: 'team', owner }, retained: true };
    renderSettings({
      pathname: '/settings', search: '?section=collaboration',
      state: { returnTo: '/task/team?kept=1', returnState, returnOwner: owner },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.personalization' }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.memory.entries.open' }));
    await screen.findByText(/Saved memories/);
    expect(location()).toBe('/settings?tab=personalization&openPanel=memory');

    if (action === 'escape') pressEscape();
    else fireEvent.click(screen.getByRole('button', { name: 'Back to personalization' }));
    await waitFor(() => expect(location()).toBe('/settings?tab=personalization'));
    expect(await screen.findByRole('button', { name: 'settings.memory.entries.open' })).toBeTruthy();

    if (action === 'escape') pressEscape();
    else fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    await waitFor(() => expect(location()).toBe('/task/team?kept=1'));
    expect(screen.getByTestId('location-state').textContent).toBe(JSON.stringify(returnState));
  });

  it.each(['tab', 'back', 'exit'] as const)('ignores a late memory %s action after external replacement', async action => {
    const pending = Promise.withResolvers<boolean>();
    const guard = action === 'back' ? memoryPanel.back : memoryPanel.leave;
    guard.mockReturnValueOnce(pending.promise);
    renderSettings({
      pathname: '/settings', search: '?tab=personalization&openPanel=memory',
      state: { returnTo: '/task/previous' },
    });
    await screen.findByText(/Saved memories/);
    if (action === 'tab') fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.general' }));
    else if (action === 'back') pressEscape();
    else fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    expect(guard).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Open ordinary settings' }));
    await waitFor(() => expect(location()).toBe('/settings?tab=providers'));
    await act(async () => { pending.resolve(action !== 'back'); });
    expect(location()).toBe('/settings?tab=providers');
    pressEscape();
    await waitFor(() => expect(location()).toBe('/'));
  });

  it.each(['external replacement', 'owner changed'] as const)('drops the previous return target when %s', async scenario => {
    renderSettings({ pathname: '/settings', state: { returnTo: '/task/previous' } });
    if (scenario === 'external replacement') {
      fireEvent.click(screen.getByRole('button', { name: 'Open ordinary settings' }));
      await waitFor(() => expect(location()).toBe('/settings?tab=providers'));
    } else act(() => setDataOwnerGeneration('different-owner'));

    pressEscape();
    await waitFor(() => expect(location()).toBe('/'));
  });

  it.each(['pi-extensions', 'memory'] as const)('closes %s before returning to the original page', async panel => {
    const search = panel === 'memory' ? '?tab=personalization&openPanel=memory' : '?openPanel=pi-extensions';
    renderSettings({ pathname: '/settings', search, state: { returnTo: '/task/team' } });
    if (panel === 'memory') {
      await screen.findByText(/Saved memories/);
      memoryPanel.leave.mockResolvedValueOnce(false);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'settings.back' })));
      expect(location()).toBe('/settings' + search);
    } else await screen.findByText('PI packages');
    pressEscape();
    await waitFor(() => expect(location()).toBe(panel === 'memory' ? '/settings?tab=personalization' : '/settings'));
    if (panel === 'memory') expect(await screen.findByRole('button', { name: 'settings.memory.entries.open' })).toBeTruthy();
    pressEscape();
    await waitFor(() => expect(location()).toBe('/task/team'));
  });

  it('distinguishes the settings search from the task editor picker on macOS', async () => {
    editorPage.real = true;
    await act(async () => { renderSettings('/settings'); });
    const search = screen.getByRole('combobox', { name: 'settings.search.ariaLabel' });
    const editor = screen.getByRole('combobox', { name: 'Task editor picker' });
    expect(search).not.toBe(editor);
    fireEvent.change(search, { target: { value: 'Task editor picker' } });
    expect(screen.getByRole('option').id).toBe('settings-search-result-general.taskEditor');
  });
  it('refreshes voice credentials and refinement after returning from their settings tabs', async () => {
    voicePage.real = true;
    const snapshot = {
      selection: { serviceMode: 'byok', asrProvider: 'openai',
        refinerProviderChainSource: 'configured', refinerProviderChain: [] as string[] },
      asrProfiles: [], refinerProfiles: [],
      readiness: { ok: false, provider: 'openai', auth: 'api-key' },
    };
    const permissions = { microphone: { ok: true, status: 'granted' } };
    Object.assign(window.electronAPI.voiceInput, {
      getModelSelection: vi.fn(async () => structuredClone(snapshot)),
      getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('darwin') }),
      getHistory: () => [],
      setGlobalShortcut: vi.fn(async () => ({ ok: true })),
      getSystemPermissionsCached: () => permissions,
      getSystemPermissions: async () => permissions,
    });
    await act(async () => { renderSettings('/settings?tab=voice-input'); });
    const missingCredential = 'settings.voiceInput.serviceSource.credentialError.gatewayMissing';
    const cannotRefine = 'settings.voiceInput.serviceSource.refiner.cannotRefine';
    expect(await screen.findByText(missingCredential, {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText(cannotRefine)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'settings.voiceInput.serviceSource.manageProviders' }));
    await waitFor(() => expect(location()).toContain('tab=providers'));
    snapshot.readiness.ok = true;
    fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.voiceInput' }));
    await waitFor(() => expect(screen.queryByText(missingCredential)).toBeNull());
    expect(screen.getByText(cannotRefine)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'settings.voiceInput.serviceSource.refiner.openAuxiliary' }));
    await waitFor(() => expect(location()).toContain('tab=personalization'));
    snapshot.selection.refinerProviderChain = ['configured-refiner'];
    fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.voiceInput' }));
    await waitFor(() => expect(screen.queryByText(cannotRefine)).toBeNull());
    expect(screen.getByText('settings.voiceInput.serviceSource.refiner.followHint')).toBeTruthy();
    expect(screen.queryByText(missingCredential)).toBeNull();
  }, 15_000);
  it.each(['darwin', 'linux'] as const)('updates speaker-filter search after capability and enrollment status pushes on %s', async (platform) => {
    window.electronAPI.platform = platform;
    let publish!: (status: VoiceSpeakerFilterStatus) => void;
    const status: VoiceSpeakerFilterStatus = {
      supported: false, enrolled: false, modelState: 'missing', downloadedBytes: 0, totalBytes: 0,
    };
    Object.assign(window.electronAPI.voiceInput, { speakerFilter: {
      getStatus: vi.fn(async () => status),
      onStatusChanged: (notify: typeof publish) => { publish = notify; return () => {}; },
    } });
    await act(async () => { renderSettings('/settings'); });
    for (const [supported, enrolled] of [[false, false], [true, false], [true, true], [true, false]] as const) {
      act(() => publish({ ...status, supported, enrolled }));
      for (const [query, visible] of [
        ['Recognize only your voice', supported],
        ['Speaker filter unavailable', !supported],
        ['Voice match strictness', supported && enrolled],
      ] as const) {
        fireEvent.change(screen.getByRole('combobox', { name: 'settings.search.ariaLabel' }), {
          target: { value: query },
        });
        expect(screen.queryAllByRole('option'), query).toHaveLength(visible ? 1 : 0);
      }
    }
  });
  it('finds an enabled WeCom card from the initial snapshot after endpoint withdrawal', async () => {
    auth.mode = 'cloud';
    const wecom = { url: '', available: false, capabilityPending: false, enabled: true };
    Object.assign(window.electronAPI, { hookControl: {
      get: async () => ({ hook: { wecom } }), onStatusChanged: () => () => {},
    } });
    await act(async () => { renderSettings('/settings'); });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '企业微信组织' } });
    expect(screen.getByRole('option').id).toBe('settings-search-result-imBot.cindy.wecom');
  });
  it('keeps WeCom search in sync with the current owner and ignores a late initial snapshot', async () => {
    auth.mode = 'cloud';
    auth.dataOwnerId = 'first';
    const hidden = { url: '', available: false, capabilityPending: false, enabled: false };
    type Snapshot = { wecom?: typeof hidden };
    let publish!: (hook: Snapshot) => void;
    let resolveInitial!: (response: { hook: Snapshot }) => void;
    const unsubscribe = vi.fn();
    const get = vi.fn<() => Promise<{ hook: Snapshot }>>().mockResolvedValue({ hook: {} })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }));
    Object.assign(window.electronAPI, { hookControl: {
      get, onStatusChanged: (notify: typeof publish) => { publish = notify; return unsubscribe; },
    } });
    const view = renderSettings('/settings');
    const search = () => fireEvent.change(screen.getByRole('combobox'), { target: { value: '企业微信组织' } });
    const result = () => screen.queryByRole('option');
    search();
    expect(result()).toBeNull();
    act(() => publish({ wecom: { ...hidden, url: 'wss://example.test/wecom' } }));
    await act(async () => resolveInitial({ hook: { wecom: hidden } }));
    expect(result()).not.toBeNull();
    fireEvent.click(result()!);
    await waitFor(() => expect(location()).toContain('section=imBot.cindy.wecom'));
    search();
    for (const override of [{ enabled: true }, { available: true }, { capabilityPending: true }]) {
      act(() => publish({ wecom: hidden }));
      expect(result()).toBeNull();
      act(() => publish({ wecom: { ...hidden, ...override } }));
      expect(result()).not.toBeNull();
    }
    expect(get).toHaveBeenCalledTimes(1);
    auth.dataOwnerId = 'second';
    await act(async () => view.rerender(settingsTree('/settings')));
    search();
    expect(result()).toBeNull();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
  });
  it('updates sound search results when the sound rows are enabled and disabled', async () => {
    await act(async () => { expect(await setAgentIslandEnabled(true)).toBe(true); });
    await act(async () => { renderSettings('/settings'); });
    fireEvent.change(screen.getByRole('combobox', { name: 'settings.search.ariaLabel' }), {
      target: { value: 'Startup chime' },
    });
    for (const enabled of [false, true, false]) {
      await act(async () => {
        expect(await setAgentIslandSoundSettings({ ...getAgentIslandSoundSettings(), enabled })).toBe(true);
      });
      expect(screen.queryAllByRole('option')).toHaveLength(enabled ? 1 : 0);
    }
  });
  it('updates wallpaper motion search as the selected wallpaper changes', async () => {
    let publish!: (settings: AppearanceSettings) => void;
    Object.assign(window.electronAPI, { appearanceSettings: {
      getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperVisibility: 0 }),
      onChanged: (notify: typeof publish) => { publish = notify; return () => {}; },
    } });
    await act(async () => { renderSettings('/settings'); });
    fireEvent.change(screen.getByRole('combobox', { name: 'settings.search.ariaLabel' }), {
      target: { value: 'Dynamic wallpaper' },
    });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    for (const [wallpaperId, customWallpaperUrl, visible] of [
      ['cindy-window', '', true],
      ['night-launch', '', false],
      ['custom', `cindy-media://client-wallpaper/${'a'.repeat(64)}.mp4`, true],
      ['custom', `cindy-media://client-wallpaper/${'b'.repeat(64)}.webp`, false],
      ['none', `cindy-media://client-wallpaper/${'a'.repeat(64)}.mp4`, false],
    ] as const) {
      act(() => publish({ ...DEFAULT_APPEARANCE_SETTINGS, wallpaperVisibility: 0, wallpaperId, customWallpaperUrl }));
      expect(screen.queryAllByRole('option')).toHaveLength(visible ? 1 : 0);
    }
  });
  it('updates classical search results after changing the display language', async () => {
    await act(async () => { renderSettings('/settings'); });
    fireEvent.change(screen.getByRole('combobox', { name: 'settings.search.ariaLabel' }), {
      target: { value: 'Classical script and style' },
    });
    const result = () => screen.queryByRole('option', { name: /^Classical script and style/ });
    expect(result()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use classical locale' }));
    expect(result()).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use English locale' }));
    expect(result()).toBeNull();
  });
  it('applies a language selection only after the profile store confirms it', async () => {
    let finishSave!: (saved: boolean) => void;
    window.electronAPI.saveDisplayLanguage = vi.fn(() => new Promise<boolean>(resolve => { finishSave = resolve; }));
    await act(async () => { renderSettings('/settings'); });
    fireEvent.click(screen.getByRole('button', { name: 'Use classical locale' }));
    expect(window.electronAPI.saveDisplayLanguage).toHaveBeenCalledWith('zh-Hans-x-lzh', false);
    expect(localStorage.getItem('language')).toBeNull();
    expect(document.documentElement.lang).toBe('en');

    await act(async () => finishSave(true));

    expect(localStorage.getItem('language')).toBe('zh-Hans-x-lzh');
    expect(document.documentElement.lang).toBe('zh-Hans-x-lzh');
  });

  it('updates mascot search results when Agent Island is enabled and disabled', async () => {
    await act(async () => { renderSettings('/settings'); });
    fireEvent.change(screen.getByRole('combobox', { name: 'settings.search.ariaLabel' }), {
      target: { value: 'Apple Girl' },
    });
    const results = () => screen.queryAllByRole('option');
    expect(results()).toHaveLength(0);
    expect(window.electronAPI.agentIsland.setEnabled).not.toHaveBeenCalled();
    await act(async () => { expect(await setAgentIslandEnabled(true)).toBe(true); });
    expect(results()).toHaveLength(1);
    await act(async () => { expect(await setAgentIslandEnabled(false)).toBe(true); });
    expect(results()).toHaveLength(0);
  });

  it('updates refinement search results when the saved toggle changes', async () => {
    let refinementEnabled = false;
    let notifySettings!: () => void;
    Object.assign(window.electronAPI.voiceInput, {
      getDataSnapshot: () => ({ settings: { refinementEnabled } }),
      onDataChanged: (notify: () => void) => { notifySettings = notify; return () => {}; },
    });
    await act(async () => { renderSettings('/settings'); });
    fireEvent.change(screen.getByRole('combobox', { name: 'settings.search.ariaLabel' }), {
      target: { value: 'Refinement instructions' },
    });
    const result = () => screen.queryByRole('option', { name: /^Refinement instructions/ });
    expect(result()).toBeNull();
    act(() => { refinementEnabled = true; notifySettings(); });
    expect(result()).not.toBeNull();
    act(() => { refinementEnabled = false; notifySettings(); });
    expect(result()).toBeNull();
  });

  it('updates custom ASR search results after loading and changing the voice selection', async () => {
    let resolveSelection!: (value: unknown) => void;
    const getSelection = vi.fn(() => new Promise((resolve) => { resolveSelection = resolve; }));
    const setSelection = vi.fn(async ({ asrProvider }: { asrProvider: string }) => ({
      selection: { serviceMode: 'cindy', asrProvider },
    }));
    Object.assign(window.electronAPI.voiceInput, { getModelSelection: getSelection, setModelSelection: setSelection });
    renderSettings('/settings');
    const search = screen.getByRole('combobox', { name: 'settings.search.ariaLabel' });
    const query = 'WebSocket URL';
    const result = () => screen.queryByRole('option', { name: /^WebSocket URL/ });
    fireEvent.change(search, { target: { value: query } });
    expect(result()).toBeNull();
    await act(async () => resolveSelection({ selection: { serviceMode: 'cindy', asrProvider: 'custom-realtime-asr' } }));
    expect(result()).not.toBeNull();
    fireEvent.click(result()!);
    await waitFor(() => expect(location()).toContain('tab=voice-input'));
    expect(location()).toContain('section=voiceInput.customAsrWebsocketUrl');
    fireEvent.change(search, { target: { value: query } });
    fireEvent.click(screen.getByRole('button', { name: 'Use preset ASR' }));
    await waitFor(() => expect(result()).toBeNull());
    await act(async () => resolveSelection({ selection: { serviceMode: 'cindy', asrProvider: 'custom-realtime-asr' } }));
    expect(result()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use custom ASR' }));
    await waitFor(() => expect(result()).not.toBeNull());
    expect(getSelection).toHaveBeenCalledTimes(2);
    expect(setSelection).toHaveBeenCalledTimes(2);
  });

  it.each(['escape', 'general'] as const)('cancels a pending section with %s without blanking the current page', async (action) => {
    let release!: () => void;
    slowSection.promise = new Promise<void>((resolve) => { release = resolve; });
    slowSection.attempts = 0;
    try {
      await act(async () => { renderSettings('/settings'); });
      fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.appearance' }));
      await waitFor(() => expect(slowSection.attempts).toBeGreaterThan(0));
      expect(screen.getByRole('tabpanel').id).toBe('settings-panel-general');
      if (action === 'escape') pressEscape();
      else fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.general' }));
      const destination = action === 'escape' ? '/' : '/settings';
      await waitFor(() => expect(location()).toBe(destination));
      await act(async () => { slowSection.promise = null; release(); });
      expect(location()).toBe(destination);
      if (action === 'general') expect(screen.getByRole('tabpanel').id).toBe('settings-panel-general');
      else expect(screen.getByText('Home')).toBeTruthy();
    } finally {
      slowSection.promise = null;
      release();
    }
  });

  it.each([false, true])('shows app behavior only outside a managed cloud instance (%s)', (hostOwned) => {
    Object.assign(window.electronAPI, { platform: 'linux', hostSettings: { hostOwned } });
    renderSettings('/settings');
    expect(!!document.getElementById('settings-window-behavior')).toBe(!hostOwned);
    expect(document.getElementById('settings-search-target-general-language')).toBeTruthy();
  });
  it.each(['back', 'escape'])('restores the scrolled General page after returning with %s', async (action) => {
    renderSettings('/settings');
    const entry = await screen.findByRole('button', { name: /settings.piPackages.manageLabel/ });
    const viewport = entry.closest<HTMLElement>('.overflow-y-auto')!;
    viewport.scrollTop = 640;
    fireEvent.click(entry);
    const back = await screen.findByRole('button', { name: 'settings.piPackages.backToGeneral' });
    const detailViewport = back.closest<HTMLElement>('.overflow-y-auto')!;
    expect(detailViewport).not.toBe(viewport);
    expect(detailViewport.scrollTop).toBe(0);
    detailViewport.scrollTop = 80;
    if (action === 'escape') pressEscape();
    else fireEvent.click(back);
    expect(await screen.findByRole('button', { name: /settings.piPackages.manageLabel/ })).toBe(entry);
    expect(viewport.scrollTop).toBe(640);
  });

  it('keeps the providers page mounted when switching between smart routing and a provider', async () => {
    renderSettings('/settings?tab=model-groups');
    const stub = await screen.findByTestId('providers-stub');
    const mounted = providersStub.mounts;
    expect(stub.getAttribute('data-routing')).toBe('true');
    fireEvent.click(stub);
    await waitFor(() => expect(screen.getByTestId('providers-stub').getAttribute('data-routing')).toBe('false'));
    fireEvent.click(screen.getByTestId('providers-stub'));
    await waitFor(() => expect(screen.getByTestId('providers-stub').getAttribute('data-routing')).toBe('true'));
    expect(providersStub.mounts).toBe(mounted);
    expect(screen.getByTestId('providers-stub')).toBe(stub);
  });

  it('stays on smart routing when clicking the Providers sidebar tab again', async () => {
    providersStub.cachedSmartRoutes = true;
    renderSettings('/settings');

    const providersTab = screen.getByRole('tab', { name: 'settings.tabs.providers' });
    fireEvent.click(providersTab);

    await waitFor(() => expect(location()).toBe('/settings?tab=model-groups'));
    expect((await screen.findByTestId('providers-stub')).getAttribute('data-routing')).toBe('true');
    expect(providersTab.getAttribute('aria-selected')).toBe('true');

    fireEvent.click(providersTab);
    expect(location()).toBe('/settings?tab=model-groups');
    expect(screen.getByTestId('providers-stub').getAttribute('data-routing')).toBe('true');

    providersStub.cachedSmartRoutes = false;
    fireEvent.click(providersTab);
    expect(location()).toBe('/settings?tab=model-groups');
    expect(screen.getByTestId('providers-stub').getAttribute('data-routing')).toBe('true');

    providersStub.cachedSmartRoutes = true;
    fireEvent.click(screen.getByTestId('providers-stub'));
    await waitFor(() => expect(location()).toBe('/settings?tab=providers'));
    expect(screen.getByTestId('providers-stub').getAttribute('data-routing')).toBe('false');
    fireEvent.click(providersTab);
    expect(location()).toBe('/settings?tab=providers');
    expect(screen.getByTestId('providers-stub').getAttribute('data-routing')).toBe('false');
  });

  it('preserves smart routing route query when re-clicking the Providers sidebar tab', async () => {
    renderSettings('/settings?tab=model-groups&route=work-main');
    expect((await screen.findByTestId('providers-stub')).getAttribute('data-routing')).toBe('true');

    const providersTab = screen.getByRole('tab', { name: 'settings.tabs.providers' });
    fireEvent.click(providersTab);

    expect(location()).toBe('/settings?tab=model-groups&route=work-main');
    expect(screen.getByTestId('providers-stub').getAttribute('data-routing')).toBe('true');
  });

  it('finishes switching from a provider to smart routing after clicking the Providers sidebar tab mid-switch', async () => {
    renderSettings('/settings?tab=providers');
    const provider = await screen.findByTestId('providers-stub');
    let releaseRouting!: () => void;
    const routingReady = new Promise<void>((resolve) => { releaseRouting = resolve; });
    const suspendRouting = vi.fn(() => { throw routingReady; });
    providersStub.beforeRoutingRender = suspendRouting;
    try {
      fireEvent.click(provider);
      await waitFor(() => expect(suspendRouting).toHaveBeenCalled());
      expect(location()).toBe('/settings?tab=providers');
      expect(provider.getAttribute('data-routing')).toBe('false');

      fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.providers' }));
    } finally {
      providersStub.beforeRoutingRender = undefined;
      await act(async () => { releaseRouting(); });
    }

    expect(location()).toBe('/settings?tab=model-groups');
    expect(screen.getByTestId('providers-stub').getAttribute('data-routing')).toBe('true');
  });

  it('keeps the smart routing detail when the Providers sidebar tab cancels a pending switch away', async () => {
    const routingDetail = '/settings?tab=model-groups&route=work-main';
    let resolveSlow!: () => void;
    slowSection.promise = new Promise<void>((resolve) => { resolveSlow = resolve; });
    slowSection.attempts = 0;
    try {
      renderSettings(routingDetail);
      expect((await screen.findByTestId('providers-stub')).getAttribute('data-routing')).toBe('true');

      fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.appearance' }));
      await waitFor(() => expect(slowSection.attempts).toBeGreaterThan(0));
      expect(location()).toBe(routingDetail);
      fireEvent.click(screen.getByRole('tab', { name: 'settings.tabs.providers' }));
    } finally {
      slowSection.promise = null;
      await act(async () => { resolveSlow(); });
    }

    expect(location()).toBe(routingDetail);
    expect(screen.getByTestId('providers-stub').getAttribute('data-routing')).toBe('true');
  });

  it('returns from the Pi extensions page to General before leaving Settings', async () => {
    renderSettings('/settings?openPanel=pi-extensions');
    expect(await screen.findByText('PI packages')).toBeTruthy();

    pressEscape();
    expect(location()).toBe('/settings');
    expect(screen.queryByText('PI packages')).toBeNull();

    pressEscape();
    expect(location()).toBe('/');
    expect(screen.getByText('Home')).toBeTruthy();
  });

  it('steps back inside the saved memories page, then to Personalization, before leaving Settings', async () => {
    memoryPanel.inDetail = true;
    renderSettings('/settings?tab=personalization&openPanel=memory&memoryTask=%2Frepo');
    expect(await screen.findByText('Saved memories: /repo')).toBeTruthy();

    pressEscape();
    await waitFor(() => expect(memoryPanel.inDetail).toBe(false));
    expect(location()).toBe('/settings?tab=personalization&openPanel=memory&memoryTask=%2Frepo');

    pressEscape();
    await waitFor(() => expect(location()).toBe('/settings?tab=personalization'));
    expect(screen.queryByText(/Saved memories/)).toBeNull();
    expect(await screen.findByRole('button', { name: 'settings.memory.entries.open' })).toBeTruthy();

    pressEscape();
    expect(location()).toBe('/');
  });

  it('closes the Help panel before leaving Settings', async () => {
    renderSettings('/settings?tab=help');
    fireEvent.click(await screen.findByRole('button', { name: 'Ask help' }));
    expect(
      screen.getByRole('complementary', { name: 'Help assistant' }).getAttribute('aria-hidden'),
    ).not.toBe('true');

    pressEscape();
    expect(location()).toBe('/settings?tab=help');

    pressEscape();
    expect(location()).toBe('/');
  });
});

it('passes the account nickname into the billing section', async () => {
  auth.mode = 'cloud';
  auth.user = { name: '小鱼', membershipKind: 'personal' };
  await act(async () => { renderSettings('/settings?tab=billing'); });
  expect((await screen.findByTestId('billing-account-name')).textContent).toBe('小鱼');
});
