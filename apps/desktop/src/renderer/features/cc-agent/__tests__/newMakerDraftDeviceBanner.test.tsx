// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, Outlet, Route, RouterProvider, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { renameDeviceLinkDevice, retryDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { clearSetupMigrationOfferBanner, showSetupMigrationOfferBanner } from '@/features/setup-migration/setupMigrationStore';
import * as sessionHooks from '@/hooks/useCCSessions';
import i18n from '@/i18n';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { applyAgentDeviceModelChoice, getDraft, patchDraft, setNewMakerDraftOwner } from '@/state/newMakerDraft';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';

const owner = 'draft-owner';
vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: owner, dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));
vi.mock('@/components/new-chat/ChatInput', () => ({ ChatInput: () => null }));

afterEach(() => {
  cleanup();
  clearSetupMigrationOfferBanner();
  vi.restoreAllMocks();
  setCurrentAuthDeviceId(null);
  setNewMakerDraftOwner(null);
  setDataOwnerGeneration(null);
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

async function prepareDraftDevices() {
  const agent = { deviceId: 'agent', name: 'Studio', platform: 'win32', appVersion: '1',
    online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false, lastSeenAt: null };
  const host = { ...agent, deviceId: 'host', name: 'Office' };
  const self = { ...agent, deviceId: 'controller', name: 'My PC', selfName: 'System', isSelf: true };
  const directory = Promise.withResolvers<{ devices: DeviceLinkDeviceView[] }>();
  const subscribe = () => () => {};
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    deviceLink: {
      getState: async () => ({ linkStatus: 'online' }), listDevices: () => directory.promise,
      onPresenceChanged: subscribe, onStatusChanged: subscribe, onRemotePush: subscribe,
      invoke: async (_id: string, channel: string) => {
        if (channel === 'maker:plugins:get-state') return { effectiveEnabled: true, collabWorkspaceKind: 'dialogue' };
        if (channel === 'maker:model-catalog:read') return {
          locations: [agent, self].map(device => ({ agentDeviceId: device.deviceId, name: device.name })),
        };
        return null;
      },
      subscribe, unsubscribe: subscribe,
    },
    maker: {
      listAvailableAgents: async () => ['codex'], getCapabilities: async () => null,
      plugins: { getState: async () => ({ effectiveEnabled: true }) },
      crossAgent: { onStep: subscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: subscribe, onPiPackagesChanged: subscribe,
    },
    ghosts: { listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [], onChanged: subscribe },
    localDb: {
      projectAliases: { list: async () => [], onChanged: subscribe },
      recentWorkdirs: { list: async () => [], onChanged: subscribe },
    },
    onNewMakerWorktreeBranchChanged: subscribe,
    getNewMakerWorktreeBranchPreference: async () => null,
    worktreeListAll: async () => [],
    gitContext: { listAllPrRefs: async () => [], onPrRefsChanged: subscribe },
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: subscribe },
    modelGroups: { get: async () => ({ routes: [] }) },
  });
  setDataOwnerGeneration(owner);
  setCurrentAuthDeviceId(self.deviceId);
  setNewMakerDraftOwner(owner);
  retryDeviceLinkDeviceList();
  await i18n.changeLanguage('zh-CN');
  return { agent, host, self, directory };
}

it.each(['center', 'bottom'])('shows one migration hint on an empty local home after release notes close with %s input', async position => {
  localStorage.setItem('chat.draftInputPosition', position);
  const { host, self, directory } = await prepareDraftDevices();
  directory.resolve({ devices: [host, self] });
  const empty = { isLoading: false, hasSessions: false, error: null, createSession: vi.fn() };
  const sessions = vi.spyOn(sessionHooks, 'useCCSessionsSummary').mockReturnValue(empty);
  showSetupMigrationOfferBanner({ kind: 'home-migration', ownerId: owner, pending: false });
  const home = (onboardingSuspended = false) => (
    <ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}>
        <MemoryRouter initialEntries={['/cc-agent/new']}>
          <Routes>
            <Route element={<Outlet context={{ onboardingSuspended }} />}>
              <Route path="/cc-agent/new" element={<NewMakerDraftRoute />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>
  );
  const hint = i18n.t('firstRunGuide.steps.migration');
  const view = render(home(true));
  expect(screen.queryByText(hint)).toBeNull();
  view.rerender(home());
  expect(await screen.findByText(hint)).toBeTruthy();
  act(() => patchDraft({ deviceLinkDeviceId: host.deviceId, deviceLinkDeviceName: host.name }));
  expect(screen.queryByText(hint)).toBeNull();
  act(() => patchDraft({ deviceLinkDeviceId: null, deviceLinkDeviceName: null }));
  expect(await screen.findByText(hint)).toBeTruthy();
  for (const state of [{ isLoading: true }, { error: new Error('unavailable') }, { hasSessions: true }]) {
    sessions.mockReturnValue({ ...empty, ...state });
    view.rerender(home());
    expect(screen.queryByText(hint)).toBeNull();
  }
});

it('refreshes the selected model source on the new task page without changing the draft choice', async () => {
  const { agent, host, self, directory } = await prepareDraftDevices();
  expect(applyAgentDeviceModelChoice({
    agentDeviceId: agent.deviceId, agentDeviceName: 'Before', agent: 'codex',
    model: 'gpt-5.5', providerId: 'fixture-provider', effort: 'medium', fastMode: false,
  })).toBe(true);
  const choice = { ...getDraft().remoteModelChoice };
  setNewMakerDraftOwner(null);
  setNewMakerDraftOwner(owner);
  const router = createMemoryRouter([{ path: '/cc-agent/new', element: <NewMakerDraftRoute /> }], {
    initialEntries: ['/cc-agent/new'],
  });
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><RouterProvider router={router} /></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  const banner = (device: string) => i18n.t('ccAgent.draft.agentDeviceBanner', { device });
  expect(await screen.findByText(banner('Before'))).toBeTruthy();
  await act(async () => directory.resolve({ devices: [host, agent, self] }));
  expect(screen.getByText(banner('Studio'))).toBeTruthy();
  act(() => renameDeviceLinkDevice(agent.deviceId, 'Studio new'));
  expect(screen.getByText(banner('Studio new'))).toBeTruthy();
  expect(getDraft().remoteModelChoice).toEqual(choice);
  act(() => patchDraft({ deviceLinkDeviceId: host.deviceId, deviceLinkDeviceName: host.name,
    agentDeviceId: agent.deviceId, agentDeviceName: 'Before' }));
  expect(await screen.findByText(i18n.t('ccAgent.draft.agentDeviceElsewhereBanner', { device: 'Studio new' }))).toBeTruthy();
  expect(getDraft()).toMatchObject({ deviceLinkDeviceId: host.deviceId, agentDeviceId: agent.deviceId });
  act(() => patchDraft({ agentDeviceId: self.deviceId, agentDeviceName: 'Before' }));
  expect(await screen.findByText(i18n.t('ccAgent.draft.agentDeviceElsewhereBanner', { device: 'My PC' }))).toBeTruthy();
  act(() => renameDeviceLinkDevice(self.deviceId, 'Design PC'));
  expect(screen.getByText(i18n.t('ccAgent.draft.agentDeviceElsewhereBanner', { device: 'Design PC' }))).toBeTruthy();
  expect(screen.getByText(i18n.t('ccAgent.draft.remoteDialogueBanner', { device: host.name }))).toBeTruthy();
  expect(getDraft()).toMatchObject({ deviceLinkDeviceId: host.deviceId, agentDeviceId: self.deviceId });
});
