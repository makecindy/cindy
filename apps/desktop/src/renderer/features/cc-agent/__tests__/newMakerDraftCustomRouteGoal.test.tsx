// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { applyAppDefaultModelSelection, getDraft, readAppDefaultModelRoute, setNewMakerDraftOwner } from '@/state/newMakerDraft';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';

const owner = 'custom-route-goal-owner';
const composer = vi.hoisted(() => ({ props: null as null | {
  onNewGoal?: (text: string) => void;
  modelGroups?: { active?: { type: string; id: string } | null };
  pluginEngines?: { engines?: Array<{ providerId: string }> };
} }));

vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: owner, dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));
vi.mock('@/components/new-chat/ChatInput', () => ({
  ChatInput: (props: typeof composer.props) => {
    composer.props = props;
    return null;
  },
}));

afterEach(() => {
  cleanup();
  composer.props = null;
  setNewMakerDraftOwner(null);
  setDataOwnerGeneration(null);
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

it('keeps New Goal available when an ACP-first custom route is the app default', async () => {
  const subscribe = () => () => {};
  const acpProviderId = 'acp-plugin:agy:agy';
  const acpEngine = {
    key: 'agy:agy',
    providerId: acpProviderId,
    ghostId: 'agy',
    harnessId: 'agy',
    name: 'Antigravity',
    availability: { state: 'available' as const },
    models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }],
    defaultModelAllowed: true,
    permissionModes: [{ id: 'default' as const, displayName: 'Default' }],
    defaultPermissionMode: 'default' as const,
    remoteUse: { supported: true, enabled: true },
  };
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
      listPluginEngines: async () => [acpEngine], onPluginEnginesChanged: subscribe, onProvidersChanged: subscribe,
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
    modelGroups: {
      get: async () => ({ routes: [{
        id: 'acp-first',
        name: 'Gemini 优先',
        strategy: 'order',
        effort: 'high',
        candidates: [
          { agentKind: 'acp', providerId: acpProviderId, model: 'gemini-3-pro' },
          { agentKind: 'codex', providerId: 'openai', model: 'luna' },
        ],
      }] }),
    },
  });
  setDataOwnerGeneration(owner);
  setNewMakerDraftOwner(owner);
  const currentOwner = getDataOwnerGeneration();
  const ownerStamp = { dataOwnerId: currentOwner.dataOwnerId, ownerGeneration: currentOwner.generation };
  expect(applyAppDefaultModelSelection({
    requestId: 'custom-route-default',
    expectedRoute: readAppDefaultModelRoute(getDraft()),
    route: { harness: 'acp', providerId: acpProviderId, model: 'gemini-3-pro', effort: 'high', fastMode: false, modelGroup: 'acp-first' },
    ownerStamp,
    expiresAt: Date.now() + 5000,
  })).toBe(true);

  const router = createMemoryRouter([{ path: '/cc-agent/new', element: <NewMakerDraftRoute /> }], {
    initialEntries: ['/cc-agent/new'],
  });
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><RouterProvider router={router} /></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  await waitFor(() => {
    expect(composer.props?.modelGroups?.active).toEqual({ type: 'route', id: 'acp-first' });
    expect(composer.props?.pluginEngines?.engines?.some((engine) => engine.providerId === acpProviderId)).toBe(true);
  });
  expect(composer.props?.onNewGoal).toEqual(expect.any(Function));
});
