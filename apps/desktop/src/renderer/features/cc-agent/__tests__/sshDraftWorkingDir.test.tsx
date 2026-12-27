// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import type { ChatInput } from '@/components/new-chat/ChatInput';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { makerChatStore } from '@/lib/makerChatStore';
import type { ActivePluginEngine } from '@/lib/pluginEngineSelection';
import { patchDraft, setNewMakerDraftOwner, setWorktreePreference, switchVendor } from '@/state/newMakerDraft';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';
import { sshModel, sshNativeCodexProvider } from './sshModelFixtures';
import { resetProvisionalDraftTaskForTest, type ProvisionalDraftCreateArgs } from '../provisionalDraftTask';

const owner = 'ssh-draft-owner';
const PLAIN = '/srv/work/project';
const SPACED = '/srv/work/project ';
const state = vi.hoisted(() => ({
  composer: null as unknown,
  engine: null as unknown,
  provisional: [] as unknown[],
}));

vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: owner, dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));
vi.mock('@/components/new-chat/ChatInput', () => ({
  ChatInput: (props: unknown) => { state.composer = props; return null; },
}));
vi.mock('@/lib/pluginEngineSelection', async original => ({
  ...await original<typeof import('@/lib/pluginEngineSelection')>(),
  resolveActivePluginEngine: () => state.engine,
}));
vi.mock('../provisionalDraftTask', async original => {
  const actual = await original<typeof import('../provisionalDraftTask')>();
  return {
    ...actual,
    canOpenProvisionalDraftTask: (args: ProvisionalDraftCreateArgs) => {
      state.provisional.push(args);
      return actual.canOpenProvisionalDraftTask(args);
    },
  };
});

const engine: ActivePluginEngine = {
  engine: {
    key: 'fixture:engine', providerId: 'acp-plugin:fixture:engine', ghostId: 'fixture', harnessId: 'engine',
    name: 'Fixture engine', availability: { state: 'available' },
    models: [{ id: 'fixture-model', displayName: 'Fixture model' }],
    permissionModes: [{ id: 'default', displayName: 'Default' }], defaultPermissionMode: 'default',
  },
  modelId: 'fixture-model', effort: null, permissionMode: 'default',
};
const providers = [sshNativeCodexProvider([sshModel('gpt-5.5')])];
const createRow = vi.fn(async (body: Record<string, unknown>) => ({ ...body, status: 'active' }));
const composer = () => state.composer as ComponentProps<typeof ChatInput>;

beforeEach(() => {
  state.composer = null;
  state.engine = null;
  state.provisional = [];
  createRow.mockClear();
  const subscribe = () => () => {};
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    platform: 'linux',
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
      projectAliases: { list: async () => [], onChanged: subscribe },
      recentWorkdirs: { list: async () => [], onChanged: subscribe },
    },
    fsBrowse: { statPath: async (directory: string) => ({ kind: 'dir', resolvedPath: directory }) },
    worktreeDetectCwd: async () => ({ gitInstalled: true, isGitRepo: false, isInsideWorktree: false }),
    onNewMakerWorktreeBranchChanged: subscribe,
    getNewMakerWorktreeBranchPreference: async () => null,
    worktreeListAll: async () => [],
    gitContext: { listAllPrRefs: async () => [], onPrRefsChanged: subscribe },
    remoteSsh: { list: async () => ({ hosts: [] }), listCodexModels: async () => providers, onStatusChanged: subscribe },
    modelGroups: { get: async () => ({ routes: [] }) },
  });
  setDataOwnerGeneration(owner);
  setNewMakerDraftOwner(owner);
  switchVendor('codex');
  setWorktreePreference(false);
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

async function openDraft(workingDir: string, remoteHostId: string | null) {
  patchDraft({ workingDir, remoteHostId, deviceLinkDeviceId: null });
  const router = createMemoryRouter([
    { path: '/cc-agent/new', element: <NewMakerDraftRoute /> },
    { path: '/cc-agent/:sessionId', element: null },
  ], { initialEntries: ['/cc-agent/new'] });
  await act(async () => {
    render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
      <FeatureSidebarSlotProvider isCollapsed={false}><RouterProvider router={router} /></FeatureSidebarSlotProvider>
    </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  });
  await waitFor(() => expect(composer().initialWorkingDir).toBe(workingDir));
}

const directories = [
  { label: 'SSH with a trailing space', workingDir: SPACED, remoteHostId: 'host-a', expected: SPACED },
  { label: 'SSH without a trailing space', workingDir: PLAIN, remoteHostId: 'host-a', expected: PLAIN },
  { label: 'SSH with a leading space', workingDir: ` ${PLAIN} `, remoteHostId: 'host-a', expected: PLAIN },
  { label: 'local with a trailing space', workingDir: SPACED, remoteHostId: null, expected: PLAIN },
];

it.each(directories)('sends with an installed plugin engine from the selected directory: $label', async ({ workingDir, remoteHostId, expected }) => {
  state.engine = engine;
  const send = vi.spyOn(makerChatStore, 'sendMessage').mockResolvedValue(true);
  await openDraft(workingDir, remoteHostId);
  await act(async () => { await composer().onSend('hello', 'gpt-5.5', 'high', 'default', [], []); });
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(createRow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    workspaceKind: 'project', workingDir: expected,
    ...(remoteHostId ? { agentKind: 'codex', remoteHostId } : { agentKind: 'acp', providerId: engine.engine.providerId }),
  }));
  expect(send.mock.calls[0][5]).toBe(expected);
});

it.each(directories)('prepares the unsent task for the selected directory: $label', async ({ workingDir, remoteHostId, expected }) => {
  await openDraft(workingDir, remoteHostId);
  await act(async () => { composer().onComposerTyping?.(); });
  expect(state.provisional.at(-1)).toMatchObject({
    workspaceKind: 'project', workingDir: expected, ...(remoteHostId ? { remoteHostId } : {}),
  });
  if (remoteHostId) expect(createRow).not.toHaveBeenCalled();
  else expect(createRow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provisional: true, workingDir: expected }));
});
