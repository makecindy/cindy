// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { patchDraft, setNewMakerDraftOwner } from '@/state/newMakerDraft';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';
import { NEW_MAKER_DRAFT_KEY } from '../newMakerDraftKeys';
import {
  composerDraftKeyForRightSidebarSession,
  makeProjectDraftRightSidebarSessionId,
  setDraftRightSidebarComposerKey,
} from '../newMakerDraftRightSidebar';

const owner = 'sidebar-composer-owner';
const recoveryId = 'f34d8b9e-74d4-46fc-8ee0-cade6cc07135';
const composer = vi.hoisted(() => ({ draftKey: '' }));

vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: owner, dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));
vi.mock('@/components/new-chat/ChatInput', () => ({
  ChatInput: ({ draftKey }: { draftKey: string }) => {
    composer.draftKey = draftKey;
    return null;
  },
}));

afterEach(() => {
  cleanup();
  composer.draftKey = '';
  setDraftRightSidebarComposerKey(null);
  setNewMakerDraftOwner(null);
  setDataOwnerGeneration(null);
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

it('points the project sidebar at the composer draft on screen, also after switching to a recovered draft and back', async () => {
  const subscribe = () => () => {};
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    deviceLink: {
      getState: async () => ({ linkStatus: 'online' }), listDevices: async () => ({ devices: [] }),
      onPresenceChanged: subscribe, onStatusChanged: subscribe, onRemotePush: subscribe,
      invoke: async () => null, subscribe, unsubscribe: subscribe,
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
    worktreeDetectCwd: async () => ({ isGitRepo: false, isInsideWorktree: false }),
    fsBrowse: { statPath: async (directory: string) => ({ kind: 'dir', resolvedPath: directory }) },
    gitContext: { listAllPrRefs: async () => [], onPrRefsChanged: subscribe },
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: subscribe },
    modelGroups: { get: async () => ({ routes: [] }) },
  });
  setDataOwnerGeneration(owner);
  setNewMakerDraftOwner(owner);
  patchDraft({ workingDir: '/fixture/project' });
  const sidebarSessionId = makeProjectDraftRightSidebarSessionId('/fixture/project');
  const setRightSidebarSessionId = vi.fn<(sessionId: string | null) => void>();
  const router = createMemoryRouter([{
    element: <Outlet context={{ setRightSidebarSessionId }} />,
    children: [{ path: '/cc-agent/new', element: <NewMakerDraftRoute /> }],
  }], { initialEntries: ['/cc-agent/new'] });
  const expectSidebarFor = async (draftKey: string) => {
    await waitFor(() => expect(composer.draftKey).toBe(draftKey));
    expect(setRightSidebarSessionId).toHaveBeenLastCalledWith(sidebarSessionId);
    expect(composerDraftKeyForRightSidebarSession(sidebarSessionId)).toBe(draftKey);
  };
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><RouterProvider router={router} /></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  await expectSidebarFor(NEW_MAKER_DRAFT_KEY);
  await act(() => router.navigate('/cc-agent/new', { state: { remoteCreationRecoveryId: recoveryId } }));
  await expectSidebarFor(`remote-create-draft-${recoveryId}`);
  const pluginQuestionKey = `__plugin_question__:${crypto.randomUUID()}`;
  await act(() => router.navigate('/cc-agent/new', { state: { pluginQuestionKey } }));
  await expectSidebarFor(pluginQuestionKey);
  await act(() => router.navigate('/cc-agent/new', { state: { pluginQuestionKey: 'existing-session' } }));
  await expectSidebarFor(NEW_MAKER_DRAFT_KEY);
  await act(() => router.navigate('/cc-agent/new'));
  await expectSidebarFor(NEW_MAKER_DRAFT_KEY);
});
