import assert from 'node:assert/strict';

const inert = Object.fromEntries([
  ['features/first-run-guide/FirstRunGuide', 'FirstRunGuide'],
  ['components/performance-trace/PerformanceTrace', 'PerformanceTrace,openPerformanceTrace'],
  ['features/bots/ChatInviteHost', 'ChatInviteHost,reportMalformedChatInvite,requestChatInvite,requestPublicGroup'],
  ['features/device-link/JoinSharedTaskDialog', 'JoinSharedTaskDialog'],
  ['components/layout/BrowserWebviewPool', 'BrowserWebviewPool'],
  ['components/layout/ChromeActions', 'ChromeActions'],
  ['components/sidebar/Sidebar', 'Sidebar'],
  ['layout/PanelDragController', 'PanelDragController'],
  ['features/right-sidebar/TabDragController', 'TabDragController'],
  ['cindy-brain/GhostMediaLightboxHost', 'GhostMediaLightboxHost'],
  ['components/title-bar/WindowControls', 'WindowControls'],
  ['components/UpdateNoticeDialog', 'UpdateNoticeDialog'],
  ['components/feishuBot/FeishuConflictDialogHost', 'FeishuConflictDialogHost'],
  ['components/log-support/StartupRecoveryDialogs', 'StartupRecoveryDialogs'],
  ['components/layout/GlobalDropImportListener', 'GlobalDropImportListener'],
  ['components/settings/SessionShareImportWizard', 'SessionShareImportWizard'],
  ['features/remote-desktop/TaskRemoteDesktopButton', 'TaskRemoteDesktopButton'],
  ['components/layout/CredentialStoreBanner', 'CredentialStoreBanner'],
  ['features/scheduler/components/ScheduleSessionIndexOwner', 'ScheduleSessionIndexOwner'],
  ['features/bots/voice/GlobalVoiceCall', 'GlobalVoiceCallHost,RemoteVoiceCallSurface,VoiceCallFloatingSlot'],
  ['features/provider-share/ProviderShareGlobalHost', 'ProviderShareGlobalHost'],
  ['features/relay-share/RelayShareGlobalHost', 'RelayShareGlobalHost'],
  ['components/sidebar/UpdateBanner', 'FloatingUpdateBanner'],
  ['components/sidebar/MobileDownloadDialog', 'MobileDownloadDialog,resolveMobileDownloadUrl'],
  ['components/auth/LegalTermsUpdateGate', 'LegalTermsUpdateGate'],
  ['hooks/usePendingAlertAttention', 'usePendingAlertAttention,noteSessionTurnStartedForAlerts,refreshPendingAlerts'],
  ['hooks/useCorruptionRestoredToast', 'useCorruptionRestoredToast'],
  ['hooks/useSchemaDriftWarningToast', 'useSchemaDriftWarningToast'],
  ['hooks/useVoiceInputShortcutRecoveryToast', 'useVoiceInputShortcutRecoveryToast'],
  ['hooks/usePluginRemovalNoticeToast', 'usePluginRemovalNoticeToast'],
  ['features/device-link/useDeviceLinkRemoteProjects', 'useDeviceLinkRemoteProjects'],
  ['features/device-link/agentIslandRemoteSessions', 'useAgentIslandRemoteSessionsSync'],
  ['features/bots/useSessionEntryLocationCommits', 'useSessionEntryLocationCommits'],
].map(([path, names]) => [`src/renderer/${path}`,
  names.split(',').map(name => `export const ${name} = () => null;`).join('\n')]));

export default {
  name: 'plugin-global-route', entry: './fixture.tsx', viewport: { width: 960, height: 640 },
  real: 'MainLayout (including initial collapsed state and visibility events), openPluginUiView, global tabs, LayoutRoot, RightSidebar and fixed show controls',
  notCovered: 'Companion verification is driven by fixture controls. Actual plugin installation, Interactive view communication, native OS window lifecycle. Unrelated background UI/hosts are inert; the iframe is labeled fixture content.',
  stubs: {
    ...inert,
    'src/renderer/features/remote-device/ControlledBanner': 'const empty = []; export const ControlledBanner = () => null; export const useControlledBy = () => empty;',
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ dataOwnerId: "fixture", dataOwnerGeneration: 1, dataOwnerRecoveryEpoch: 0 }); export const useOptionalDataOwnerGeneration = () => 1; export const useOptionalAuthDeviceId = () => null; export const useOptionalAuthUser = () => null;',
    'src/renderer/hooks/useUpdateNotice': 'export const useUpdateNotice = () => ({ open: false, releaseNotes: null });',
    'src/renderer/features/cc-agent/useSessionBrowseHistory': 'export const useSessionBrowseHistory = () => ({});',
    'src/renderer/features/remote-desktop/useTaskLiveScreens': 'export const useTaskLiveScreens = () => [];',
    'src/renderer/features/remote-desktop/TaskLiveScreenButtons': 'export const useAutoOpenTaskLiveScreens = () => []; export const TaskLiveScreenButtons = () => null; export const TASK_LIVE_SCREEN_LIMIT = 4;',
    'src/renderer/features/bots/botStore': { partial: 'const empty = []; export const useBotProfiles = () => empty; export const getBotProfiles = () => empty; export const ensureBotProfilesLoaded = async () => {};' },
    'src/renderer/cindy-brain/PluginUiContributions': 'const empty = []; export const usePluginUiWindowCandidates = () => ({ settings: empty, sidebarSections: empty, titlebarEntries: empty }); export const PluginUiSlotControls = () => null;',
    'src/renderer/cindy-brain/ghostPanels': 'export const ensureGhostPanelsRegistered = () => {}; export const useGhostPanelsSync = () => {};',
    'src/renderer/features/right-sidebar/RightSidebarShell': `
      import React from 'react';
      import { useGlobalTabs } from '@/features/right-sidebar/globalTabs';
      import { RightSidebarToggle } from '@/components/layout/RightSidebarToggle';
      export function RightSidebarShell({ onCloseSidebar, groupId }) {
        const tabs = useGlobalTabs();
        const c = window.__uiPage.ctx.case;
        if (c === 'companion-switch') {
          return groupId === 'left' ? React.createElement('div', { className: 'p-4' }, '全局插件主视图') : null;
        }
        if (c === 'companion-switch-right' || c === 'companion-switch-right-explicit') {
          if (groupId === 'left') return null;
          return React.createElement(React.Fragment, null,
            React.createElement(RightSidebarToggle, { action: 'close', collapsed: false, onToggle: onCloseSidebar }),
            React.createElement('div', { className: 'p-4', 'data-testid': 'global-main-view' }, '全局插件主视图'));
        }
        return tabs.length ? React.createElement(React.Fragment, null,
          React.createElement(RightSidebarToggle, { action: 'close', collapsed: false, onToggle: onCloseSidebar }),
          React.createElement('iframe', { title: '全局插件页面',
          style: { width: '100%', height: '100%', border: 0 },
          srcDoc: '<!doctype html><html style="color-scheme:' + window.__uiPage.ctx.theme +
            ';font-family:system-ui"><body style="background:Canvas;color:CanvasText"><h1>全局具名页</h1><p>隔离验收内容</p></body></html>' })) : null;
      }`,
  },
  cases: {
    'companion-switch': { about: 'Visible global plugin keeps its width during local and remote companion verification' },
    'companion-switch-right': {
      about: 'Already visible right-docked global plugin main view (default side) keeps its width across a read-only companion handoff',
      storage: { 'right-tabs-preferred-width:partner': '420' },
    },
    'companion-switch-right-explicit': {
      about: 'Already visible right-docked global plugin main view (side: right) keeps its width across a read-only companion handoff',
      storage: { 'right-tabs-preferred-width:partner': '420' },
    },
    default: { about: 'Cold start on /plugins: explicit open, collapse, reopen and remove the named global page' },
    task: { about: 'The existing task-route sidebar stays visible' },
  },
  async ready(page) { await page.getByRole('button', { name: '打开全局页' }).waitFor(); },
  async check(page, ui) {
    const companionRight = ui.case === 'companion-switch-right' || ui.case === 'companion-switch-right-explicit';
    if (ui.case === 'default') {
      assert.equal(await page.getByTitle('全局插件页面').count(), 0);
      assert.equal(await page.getByTestId('right-sidebar-fixed-trigger').count(), 0);
    }
    if (companionRight) await page.locator('[data-panel-drag-root="right-tabs"]').waitFor({ state: 'attached' });
    await page.getByRole('button', { name: '打开全局页' }).click();
    if (ui.case === 'companion-switch') {
      const panel = page.locator('[data-tab-group="left"]');
      await panel.waitFor({ state: 'visible' });
      const width = () => panel.evaluate(el => el.getBoundingClientRect().width);
      const initial = await width();
      assert.ok(initial > 0);
      await page.getByRole('button', { name: '切换伙伴' }).click();
      await page.getByText('伙伴 B · 正在核验，只读').waitFor();
      await ui.capture('during-verification');
      assert.equal(await width(), initial);
      assert.equal(await panel.locator('xpath=ancestor::*[@inert]').count(), 0);
      await page.getByRole('button', { name: '完成核验' }).click();
      assert.equal(await width(), initial);
      await page.getByRole('button', { name: '切换远端伙伴' }).click();
      await page.getByText('远端伙伴 · 正在核验，只读').waitFor();
      await ui.capture('remote-verification');
      if (ui.role === 'after') {
        assert.equal(await width(), initial);
        assert.equal(await panel.locator('xpath=ancestor::*[@inert]').count(), 0);
      }
      await page.getByRole('button', { name: '完成核验' }).click();
      await panel.waitFor({ state: 'visible' });
      assert.equal(await width(), initial);
      await page.getByRole('button', { name: '离开对话' }).click();
      await page.waitForFunction(() => document.querySelector('[data-tab-group="left"]')?.closest('[inert]') != null);
      assert.equal(await width(), 0);
      await page.getByRole('button', { name: '完成核验' }).click();
      await panel.waitFor({ state: 'visible' });
      assert.equal(await width(), initial);
      return;
    }
    if (companionRight) {
      const pane = page.locator('[data-panel-drag-root="right-tabs"]');
      const marker = page.getByTestId('global-main-view');
      const width = () => pane.evaluate(el => el.getBoundingClientRect().width);
      const waitWidth = (expected) => page.waitForFunction(
        (value) => (document.querySelector('[data-panel-drag-root="right-tabs"]')?.getBoundingClientRect().width ?? 0) === value,
        expected);
      await waitWidth(420);
      const initial = await width();
      assert.equal(initial, 420);
      assert.equal(await marker.count(), 1);
      await page.getByRole('button', { name: '切换伙伴' }).click();
      await page.getByText('伙伴 B · 正在核验，只读').waitFor();
      await ui.capture('during-verification-right');
      assert.equal(await width(), initial);
      assert.equal(await marker.count(), 1);
      assert.equal(await pane.locator('xpath=ancestor::*[@inert]').count(), 0);
      await page.getByRole('button', { name: '完成核验' }).click();
      await page.getByText('伙伴 B', { exact: true }).waitFor();
      assert.equal(await width(), initial);
      await pane.getByRole('button', {
        name: await ui.t('rightSidebar.tabs.controls.closeAria'), exact: true,
      }).click();
      await waitWidth(0);
      await page.getByRole('button', { name: '切换伙伴' }).click();
      await page.getByText('伙伴 B · 正在核验，只读').waitFor();
      assert.equal(await width(), 0);
      await page.getByRole('button', { name: '完成核验' }).click();
      assert.equal(await width(), 0);
      await page.getByRole('button', { name: '打开全局页' }).click();
      await waitWidth(initial);
      assert.equal(await width(), initial);
      await page.getByRole('button', { name: '离开对话' }).click();
      await waitWidth(0);
      await page.getByRole('button', { name: '完成核验' }).click();
      await waitWidth(initial);
      assert.equal(await width(), initial);
      return;
    }
    const frame = page.getByTitle('全局插件页面');
    await frame.waitFor({ state: 'attached' });
    const rect = await frame.boundingBox();
    const trigger = page.getByTestId('right-sidebar-fixed-trigger').getByRole('button');
    assert.deepEqual({ visible: Boolean(rect && rect.width > 300 && rect.height > 200),
      showControls: await trigger.count() }, { visible: true, showControls: 1 },
      `explicit open must expand the actual MainLayout state and expose the control: ${JSON.stringify(rect)}`);
    await ui.capture('visible-global-page');
    if (ui.platform !== 'darwin') {
      assert.equal(await page.locator('[data-panel-drag-root="chat-main"]').evaluate(el =>
        el.style.getPropertyValue('--content-top-right-actions-inset')), '32px');
    }
    await page.getByRole('button', { name: await ui.t('rightSidebar.tabs.controls.closeAria'), exact: true }).click();
    await page.waitForFunction(() => document.querySelector('iframe')?.getBoundingClientRect().width === 0);
    await trigger.click();
    await page.waitForFunction(() => (document.querySelector('iframe')?.getBoundingClientRect().width ?? 0) > 300);
    await ui.capture('reopened-global-page');
    await page.getByRole('button', { name: '关闭全局页', exact: true }).click();
    await frame.waitFor({ state: 'detached' });
    if (ui.case === 'default') assert.equal(await trigger.count(), 0);
    await page.getByRole('button', { name: '打开全局页' }).click();
    await page.waitForFunction(() => (document.querySelector('iframe')?.getBoundingClientRect().width ?? 0) > 300);
  },
};
