// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { patchDraft, setNewMakerDraftOwner, switchVendor } from '@/state/newMakerDraft';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';

const owner = 'picker-owner';
const projectInfo = {
  aliases: [], icons: {}, directories: {}, settingsSupported: true, settingsVersion: 12, platform: 'linux',
  ownerStamp: { dataOwnerId: owner, ownerGeneration: 1 },
};
const browse = vi.fn(async () => ({ canceled: true }));
const snapshot = vi.fn();

vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: owner, dataOwnerGeneration: 1 }),
}));
vi.mock('@/components/new-chat/ChatInput', () => ({ ChatInput: () => null }));

beforeEach(async () => {
  const subscribe = () => () => {};
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    platform: 'linux', showOpenDirectoryDialog: browse,
    deviceLink: {
      getState: async () => ({ linkStatus: 'offline' }), listDevices: async () => ({ devices: [] }),
      onPresenceChanged: subscribe, onStatusChanged: subscribe, onRemotePush: subscribe,
    },
    maker: {
      listProviders: async () => ({ providers: [] }), onProvidersChanged: subscribe,
      listAvailableAgents: async () => ['codex'], getCapabilities: async () => null,
      plugins: { getState: async () => ({ effectiveEnabled: true }) },
      crossAgent: { onStep: subscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: subscribe, onPiPackagesChanged: subscribe,
    },
    ghosts: { listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [], onChanged: subscribe },
    localDb: {
      sessions: { list: async () => [] },
      projectAliases: { list: async () => [], snapshot, onChanged: subscribe },
      recentWorkdirs: { list: async () => [], onChanged: subscribe },
    },
    onNewMakerWorktreeBranchChanged: subscribe,
    getNewMakerWorktreeBranchPreference: async () => null,
    worktreeListAll: async () => [],
    gitContext: { listAllPrRefs: async () => [], onPrRefsChanged: subscribe },
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: subscribe },
    modelGroups: { get: async () => ({ routes: [] }) },
  });
  setDataOwnerGeneration(owner, 1);
  setNewMakerDraftOwner(owner);
  switchVendor('codex');
  patchDraft({ workingDir: null, remoteHostId: null, deviceLinkDeviceId: null });
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  setNewMakerDraftOwner(null);
  setDataOwnerGeneration(null);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function openDraft() {
  const router = createMemoryRouter([{ path: '/', element: <NewMakerDraftRoute /> }]);
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><RouterProvider router={router} /></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  await screen.findByTestId('create-agent-mode-pill');
  await act(async () => {});
}

async function chooseAnotherFolder() {
  fireEvent.click(screen.getByTestId('create-agent-mode-pill'));
  fireEvent.click(await screen.findByRole('button', { name: /^(New project|Choose another project folder)$/ }));
}

it('creates a project instead of browsing raw folders, and reopening recovers from failed reads', async () => {
  snapshot.mockRejectedValue(new Error('snapshot failed'));
  await openDraft();
  await chooseAnotherFolder();
  await screen.findByText(/Project settings are unavailable/i);
  fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  snapshot.mockResolvedValue(projectInfo);
  await chooseAnotherFolder();
  expect((await screen.findByRole('dialog')).textContent).toContain('New project');
  await waitFor(() => expect(screen.queryByText(/Project settings are unavailable/i)).toBeNull());
  expect(browse).not.toHaveBeenCalled();
});

it('keeps raw folder browsing for a host without project creation', async () => {
  snapshot.mockResolvedValue({ ...projectInfo, settingsVersion: 5 });
  await openDraft();
  await chooseAnotherFolder();
  expect(browse).toHaveBeenCalledOnce();
});
