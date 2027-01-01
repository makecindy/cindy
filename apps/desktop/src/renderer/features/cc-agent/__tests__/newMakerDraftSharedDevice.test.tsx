// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import type { ChatInput } from '@/components/new-chat/ChatInput';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { makerChatStore } from '@/lib/makerChatStore';
import { setNewMakerDraftOwner, setWorktreePreference, switchVendor } from '@/state/newMakerDraft';
import type { DeviceShareList, DeviceShareView } from '../../../../shared/deviceShare';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';
import { resetProvisionalDraftTaskForTest } from '../provisionalDraftTask';
import { sshModel, sshNativeCodexProvider } from './sshModelFixtures';

const owner = 'shared-draft-owner';
const state = vi.hoisted(() => ({ composer: null as unknown }));
vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: owner, dataOwnerGeneration: getDataOwnerGeneration().generation,
    isAuthenticated: true, ownerBoundaryPending: false }),
}));
vi.mock('@/hooks/useVendorAuthGate', () => ({
  useVendorAuthGate: () => ({ checkAndConfirm: async () => ({ proceed: true }) }),
}));
vi.mock('@/components/new-chat/ChatInput', () => ({
  ChatInput: (props: unknown) => { state.composer = props; return null; },
}));

const share: DeviceShareView = {
  shareId: 'grant', hostDeviceId: 'remote', deviceName: 'Shared Mac', online: true, platform: 'darwin',
  policy: { directories: ['/shared/repo'], worktree: 'disabled', maxPermissionMode: 'ask' },
};
const received = vi.fn<() => Promise<DeviceShareList>>();
const prepare = vi.fn(async ({ clientId }: { clientId: string }) => ({
  workspaceId: 'workspace', workingDir: '/shared/repo', platform: 'darwin', localDir: '/local/device-share-workspaces/' + clientId,
}));
const createRow = vi.fn(async (body: Record<string, unknown>) => ({ ...body, status: 'active' }));
const composer = () => state.composer as ComponentProps<typeof ChatInput>;
const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); });
const send = () => act(async () => { void composer().onSend('hello', 'gpt-5.5', 'high', 'ask', [], []); });

beforeEach(async () => {
  state.composer = null;
  received.mockReset().mockResolvedValue({ shares: [share] });
  prepare.mockClear();
  createRow.mockClear();
  const subscribe = () => () => {};
  const providers = [sshNativeCodexProvider([sshModel('gpt-5.5')])];
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    deviceShare: { received, prepare },
    deviceLink: {
      getState: async () => ({ linkStatus: 'offline' }), listDevices: async () => ({ devices: [] }),
      onPresenceChanged: subscribe, onStatusChanged: subscribe, onRemotePush: subscribe,
    },
    maker: {
      listProviders: async () => ({ providers }), onProvidersChanged: subscribe,
      listAvailableAgents: async () => ['codex'], getCapabilities: async () => null,
      plugins: { getState: async () => ({ effectiveEnabled: true }) },
      crossAgent: { onStep: subscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: subscribe, onPiPackagesChanged: subscribe,
      discardProvisionalSession: async () => ({ discarded: true }),
    },
    ghosts: { listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [], onChanged: subscribe },
    localDb: {
      sessions: { create: createRow, list: async () => [] },
      projectAliases: { list: async () => [], set: async () => undefined, onChanged: subscribe },
      recentWorkdirs: { list: async () => [], onChanged: subscribe },
    },
    fsBrowse: { statPath: async (directory: string) => ({ kind: 'dir', resolvedPath: directory }) },
    worktreeDetectCwd: async () => ({ gitInstalled: true, isGitRepo: false, isInsideWorktree: false }),
    onNewMakerWorktreeBranchChanged: subscribe,
    getNewMakerWorktreeBranchPreference: async () => null,
    worktreeListAll: async () => [],
    gitContext: { listAllPrRefs: async () => [], onPrRefsChanged: subscribe },
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: subscribe },
    modelGroups: { get: async () => ({ routes: [] }) },
  });
  setDataOwnerGeneration(owner);
  setNewMakerDraftOwner(owner);
  switchVendor('codex');
  setWorktreePreference(false);
  await i18n.changeLanguage('zh-CN');
  const router = createMemoryRouter([
    { path: '/cc-agent/new', element: <NewMakerDraftRoute /> },
    { path: '/cc-agent/:sessionId', element: null },
  ], { initialEntries: ['/cc-agent/new'] });
  await act(async () => {
    render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><RouterProvider router={router} /></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  });
  fireEvent.click(await screen.findByTestId('create-agent-device-pill'));
  fireEvent.click(await screen.findByRole('button', { name: /Shared Mac/ }));
});

afterEach(() => {
  cleanup();
  resetProvisionalDraftTaskForTest();
  setNewMakerDraftOwner(null);
  setDataOwnerGeneration(null);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['every source', 'only its source'])('still sends to the selected shared device after a refresh could not read %s', async outage => {
  const sendMessage = vi.spyOn(makerChatStore, 'sendMessage').mockResolvedValue(true);
  if (outage === 'every source') received.mockRejectedValueOnce(new Error('offline'));
  else received.mockResolvedValueOnce({ shares: [], unread: ['grant'] });
  await focus();
  expect(received).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(i18n.t('deviceShare.unavailable'))).toBeNull();
  await send();
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('deviceShare.send') }));
  await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
  expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ shareId: 'grant', workingDir: '/shared/repo' }));
  expect(createRow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    workingDir: expect.stringContaining('/device-share-workspaces/'),
  }));
});

it('stops sending to a shared device as soon as a successful refresh no longer lists it', async () => {
  received.mockResolvedValueOnce({ shares: [] });
  await focus();
  expect(screen.getByText(i18n.t('deviceShare.unavailable'))).toBeTruthy();
  await send();
  expect(screen.queryByRole('button', { name: i18n.t('deviceShare.send') })).toBeNull();
  expect(prepare).not.toHaveBeenCalled();
});
