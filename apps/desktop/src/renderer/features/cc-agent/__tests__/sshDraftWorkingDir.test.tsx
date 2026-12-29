// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { transferableAbortController } from 'node:util';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { getDraft, patchDraft, setNewMakerDraftOwner, setWorktreePreference, switchVendor } from '@/state/newMakerDraft';
import { getLastDeviceTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { openNewTaskInProject } from '../lib/newTaskEntry';
import { registerSidebarProjectRestoreHandler } from '../lib/sidebarProjectRestore';
import { projectIdentityKeyForSession } from '../lib/projectGrouping';
import i18n from '@/i18n';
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
  modelId: 'fixture-model', effort: null, fastMode: false, permissionMode: 'default',
};
const providers = [sshNativeCodexProvider([sshModel('gpt-5.5')])];
const createRow = vi.fn(async (body: Record<string, unknown>) => ({ ...body, status: 'active' }));
const composer = () => state.composer as ComponentProps<typeof ChatInput>;
let unregisterRestore: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal('AbortController', transferableAbortController().constructor);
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
  unregisterRestore?.();
  unregisterRestore = undefined;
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
  return router;
}

const hiddenDir = 'C:\\Work\\Demo One';
const storedDir = 'C:/Work/Demo One';
const otherDir = 'C:/Work/Other';

async function openHiddenFolder() {
  let keys = ['local:c:/work/DEMO ONE/'];
  const stamp = { dataOwnerId: owner, ownerGeneration: getDataOwnerGeneration().generation };
  const listeners = new Set<(keys: string[], ownerStamp: typeof stamp) => void>();
  Object.assign(window.electronAPI, {
    platform: 'win32',
    sidebarSettings: {
      loadSnapshot: () => ({ ...stamp, hiddenProjectKeys: keys }),
      onHiddenProjectKeysChanged: (listener: (keys: string[], ownerStamp: typeof stamp) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  const publishRestore = () => {
    keys = [];
    for (const listener of listeners) listener(keys, stamp);
  };
  const restore = vi.fn(async (_key: string) => {
    publishRestore();
    return true;
  });
  unregisterRestore = registerSidebarProjectRestoreHandler(restore);
  const router = await openDraft(otherDir, null);
  const open = async (workingDir: string) => {
    await act(async () => { openNewTaskInProject(router.navigate, { workingDir, deviceId: null }); });
  };
  await open(hiddenDir);
  expect(getDraft().workingDir).toBe(otherDir);
  expect(restore).not.toHaveBeenCalled();
  const dialog = within(await screen.findByRole('alertdialog'));
  expect(dialog.getByText(hiddenDir)).toBeTruthy();
  const confirm = async () => {
    await act(async () => {
      fireEvent.click(dialog.getByRole('button', { name: i18n.t('ccAgent.sidebar.projectAction.newInDirectory') }));
    });
  };
  return { open, restore, confirm, dialog, publishRestore, router };
}

it('restores an explicitly opened Windows folder before remembering or sending a project task', async () => {
  state.engine = engine;
  const send = vi.spyOn(makerChatStore, 'sendMessage').mockResolvedValue(true);
  const { restore, confirm } = await openHiddenFolder();
  await confirm();
  expect(restore).toHaveBeenCalledExactlyOnceWith('local:C:/Work/Demo One');
  await waitFor(() => expect(composer().initialWorkingDir).toBe(storedDir));
  expect(getLastDeviceTaskWorkspace(owner, null)?.workingDir).toBe(storedDir);
  await act(async () => { await composer().onSend('hello', 'gpt-5.5', 'high', 'default', [], []); });
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(createRow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    workspaceKind: 'project', workingDir: storedDir,
  }));
  expect(projectIdentityKeyForSession({ workingDir: send.mock.calls[0][5] })).toBe('local:C:/Work/Demo One');
});

it.each(['cancel', 'failed', 'still-hidden'] as const)('keeps the previous workspace on %s', async outcome => {
  const { restore, confirm, dialog } = await openHiddenFolder();
  const remembered = getLastDeviceTaskWorkspace(owner, null);
  if (outcome === 'cancel') {
    fireEvent.click(dialog.getByRole('button', { name: i18n.t('commonUi.confirmDialog.cancel') }));
    expect(restore).not.toHaveBeenCalled();
  } else {
    if (outcome === 'failed') restore.mockRejectedValueOnce(new Error('write failed'));
    else restore.mockResolvedValueOnce(false);
    await confirm();
    expect(restore).toHaveBeenCalledOnce();
  }
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(getDraft().workingDir).toBe(otherDir);
  expect(getLastDeviceTaskWorkspace(owner, null)).toEqual(remembered);
  expect(createRow).not.toHaveBeenCalled();
});

it.each(['owner', 'folder'] as const)('ignores a late restore after a newer %s selection', async change => {
  const { restore, confirm, open, publishRestore, router } = await openHiddenFolder();
  const pending = Promise.withResolvers<boolean>();
  restore.mockImplementationOnce(() => pending.promise);
  await confirm();
  expect(restore).toHaveBeenCalledOnce();
  await act(async () => { await composer().onSend('early', 'gpt-5.5', 'high', 'default', [], []); });
  expect(createRow).not.toHaveBeenCalled();
  const next = 'C:/Work/Newest';
  if (change === 'folder') await open(next);
  else act(() => setDataOwnerGeneration(owner));
  await act(async () => {
    publishRestore();
    pending.resolve(true);
  });
  expect(getDraft().workingDir).toBe(change === 'folder' ? next : otherDir);
  expect(router.state.location.state).toEqual({ workspacePrompt: 'project' });
  expect(restore).toHaveBeenCalledOnce();
});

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
