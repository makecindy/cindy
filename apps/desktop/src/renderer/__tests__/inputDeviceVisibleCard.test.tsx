// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { ConfirmDialogProvider, useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { SplitPaneFocusContext } from '@/features/cc-agent/splitPaneFocus';
import { FeatureSidebarSlotProvider } from '@/features/feature-context';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { dispatchInputDeviceAction, subscribeInputDeviceAction } from '@/lib/inputDeviceActions';
import { makerChatStore } from '@/lib/makerChatStore';
import { toast } from '@/lib/toast';
import { bindSharedTaskPushOwner, resetRemoteDataOwnerPushFence } from '@/lib/remoteDataOwnerPushFence';
import type { Session } from '@/lib/ccAgent.types';
import i18n from '@/i18n';
import type { AgentInputProjection } from '../../shared/agentInputQueue';
import type { InputDeviceRendererAction } from '../../shared/inputDevices';
import { getDefaultVoiceInputSettings } from '../../shared/voiceInputData';

const h = vi.hoisted(() => ({
  owner: 'input-device-owner',
  capabilities: { availableModels: [{ id: 'fixture-model', displayName: 'Fixture', contextWindow: 200000 }],
    permissionModes: [{ id: 'auto', displayName: 'Auto' }], effortLevels: [], hasFastMode: false },
}));
vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: h.owner, dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));
vi.mock('@/hooks/useAgentCapabilities', async original => ({
  ...await original<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: () => ({ capabilities: h.capabilities, loading: false, error: null }),
}));
vi.mock('@/hooks/useProviders', async original => ({
  ...await original<typeof import('@/hooks/useProviders')>(), useProviders: () => ({ providers: [], loading: false }),
}));
vi.mock('@/hooks/useDeviceProviders', async original => ({
  ...await original<typeof import('@/hooks/useDeviceProviders')>(),
  useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false, error: null }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async original => ({
  ...await original<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => [],
}));

type CommandId = Extract<InputDeviceRendererAction, { type: 'command' }>['commandId'];
type Decision = { behavior: string };

const SESSION_ID = 'input-device-session';
const COMMAND = {
  kind: 'permission', requestId: 'command', toolName: 'Bash', input: { command: 'pnpm build' },
};
const PLAN = { kind: 'plan_review', requestId: 'plan', plan: 'Back up first', planFilePath: '' };
const PLUGIN_UPDATE = {
  kind: 'permission', requestId: 'plugin', toolName: 'cindy.plugin.install',
  input: { ghost_id: 'weather', version: '1.1.0', operation: 'update' },
  description: 'Weather 1.1.0\nNew access: read and write files',
};

const invoke = vi.fn(async (_device: string, channel: string, args: unknown[] = []) => {
  if (channel === 'local-db:sessions:get') return session();
  if (channel === 'maker:input:get-projection') return projection();
  if (channel === 'maker:get-capabilities') return h.capabilities;
  if (channel === 'maker:provider:list') return { providers: [] };
  if (channel === 'local-db:subagent-runs:list') return { runs: [] };
  if (channel === 'local-db:messages:list' || channel === 'maker:get-pending-interactions') return [];
  if (channel === 'maker:resolve-interaction') return resolveInteraction(args[0] as string, args[1] as Decision);
  return null;
});
const resolveInteraction = vi.fn<(requestId: string, decision: Decision) => Promise<{ accepted: boolean }>>();
const appCommand = vi.fn<(commandId: CommandId) => void>();
const remotePushListeners = new Set<(push: unknown) => void>();
const requestListeners = new Set<(data: unknown) => void>();
const projectionListeners = new Set<(projection: AgentInputProjection) => void>();
let pendingRequests: object[] = [];
let history: object[] = [];
const retryLastError = vi.fn<() => Promise<AgentInputProjection>>();
let openConfirm: () => void = () => undefined;
let stopAppCommands: () => void = () => undefined;

function session(): Session {
  return { id: SESSION_ID, userId: h.owner, title: 'Input device task', source: 'desktop', status: 'active',
    agentKind: 'codex', model: 'fixture-model', effort: 'medium', permissionMode: 'auto',
    workingDir: '/fixture', workspaceKind: 'project', sdkSessionId: null, totalTokenUsage: 0,
    totalCostUsd: 0, contextTokens: 0, contextWindow: 200000, fastMode: false, clearedAt: null,
    pinnedAt: null, userSendAt: null, extraDirs: [], createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z' };
}

function projection(): AgentInputProjection {
  return { sessionId: SESSION_ID, turnInProgress: false,
    pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null,
    recovery: null, errorRetryText: null, credentialSwitchWait: null };
}

function bridge<T extends object>(target: T): T {
  return new Proxy(target, {
    get: (known, key) => {
      if (key in known) return known[key as keyof T];
      return typeof key === 'string' && /^on[A-Z]/.test(key) ? () => () => undefined : undefined;
    },
  });
}

function installBridge() {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
  vi.stubGlobal('electronAPI', bridge({
    platform: 'linux',
    remoteSsh: bridge({ list: async () => ({ hosts: [] }) }),
    worktreeListAll: async () => [],
    worktreeDetectCwd: async () => ({ isGitRepo: false, isInsideWorktree: false }),
    modelGroups: bridge({ get: async () => ({ routes: [] }) }),
    binding: bridge({ resolveSession: async () => ({ attached: false }) }),
    learn: bridge({}),
    voiceInput: bridge({ getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('linux') }),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }) }),
    ghosts: bridge({ listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [] }),
    gitContext: bridge({ listAllPrRefs: async () => [], listPrRefs: async () => [] }),
    sidebarSettings: bridge({ loadSnapshot: () => ({ dataOwnerId: h.owner,
      ownerGeneration: getDataOwnerGeneration().generation, hiddenProjectKeys: [], pinnedOrder: [],
      pinnedOrderIsAuthoritative: false, hiddenMainViewGhostIds: [] }) }),
    deviceLink: bridge({ invoke,
      onRemotePush: (listener: (push: unknown) => void) => {
        remotePushListeners.add(listener);
        return () => { remotePushListeners.delete(listener); };
      },
      getState: async () => ({ linkStatus: 'online', directDataDeviceIds: [], connectionIssue: null }),
      subscribe: async () => undefined, unsubscribe: async () => undefined }),
    maker: bridge({
      listAvailableAgents: async () => ['codex'], getCapabilities: async () => h.capabilities,
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }), getGoalStatus: async () => null,
      getPendingInteractions: async () => pendingRequests, resolveInteraction,
      onInteractionRequest: (listener: (data: unknown) => void) => {
        requestListeners.add(listener);
        return () => { requestListeners.delete(listener); };
      },
      listTurnChangeSets: async () => [],
      listDesktopCommands: async () => ({ success: true, commands: [] }),
      listAgentCommands: async () => ({ success: true, commands: [] }),
      listAgentSkills: async () => ({ success: true, skills: [] }), getSessionAgentSwitchIntent: async () => null,
      codexRuntimeRouteGet: async () => ({ authInjection: 'provider-oauth' }), auth: bridge({}),
      input: bridge({ getProjection: async () => projection(), retryLastError }),
      onInputProjection: (listener: (projection: AgentInputProjection) => void) => {
        projectionListeners.add(listener);
        return () => { projectionListeners.delete(listener); };
      },
      plugins: bridge({ getState: async () => ({ effectiveEnabled: false }) }),
      silentEncryptedRetryGet: async () => ({ enabled: false }), crossAgent: bridge({ detect: async () => ({ items: [] }) }),
    }),
    localDb: bridge({
      sessions: bridge({ list: async () => [session()], get: async () => session(), errorTailPending: async () => [] }),
      sessionsPush: bridge({}), subagentRuns: bridge({ list: async () => ({ runs: [] }) }),
      messages: bridge({ list: async () => history }), recentWorkdirs: bridge({ list: async () => [] }),
      projectAliases: bridge({ list: async () => [] }),
      orcaWorkflows: bridge({ listWorkersByLead: async () => [], getByLeadSession: async () => null }),
    }),
  }));
}

function ConfirmOpener() {
  const { confirm } = useConfirmDialog();
  openConfirm = () => { void confirm({ title: 'Delete task?', confirmText: 'Delete' }); };
  return null;
}

async function show(...requests: object[]) {
  await act(async () => {
    for (const request of requests) {
      for (const listener of requestListeners) listener({ sessionId: SESSION_ID, request });
    }
  });
}

async function press(commandId: CommandId) {
  await act(async () => { dispatchInputDeviceAction({ type: 'command', commandId }); });
}

function page(focused = true) {
  return <ConfirmDialogProvider><ConfirmOpener /><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><MemoryRouter initialEntries={[`/cc-agent/${SESSION_ID}`]}>
      <SplitPaneFocusContext.Provider value={focused}>
        <CCAgentSessionView sessionIdProp={SESSION_ID} sessionSnapshotProp={session()} navigationMode="route-owner" />
      </SplitPaneFocusContext.Provider>
    </MemoryRouter></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>;
}

async function openTask() {
  const view = render(page());
  await waitFor(() => {
    if (!document.querySelector('[contenteditable="true"]')) throw new Error('Waiting for the composer');
  });
  return view;
}

const decisions = () => resolveInteraction.mock.calls.map(([requestId, { behavior }]) => [requestId, behavior]);

beforeEach(async () => {
  resolveInteraction.mockReset().mockResolvedValue({ accepted: true });
  pendingRequests = [];
  history = [];
  appCommand.mockReset();
  setDataOwnerGeneration(h.owner);
  remoteProjectsStore.clear();
  installBridge();
  await i18n.changeLanguage('en');
  makerChatStore.initGlobalListeners();
  stopAppCommands = subscribeInputDeviceAction((action) => {
    if (action.type === 'command') appCommand(action.commandId);
    return true;
  });
});

afterEach(() => {
  cleanup();
  stopAppCommands();
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.purgeSession(SESSION_ID);
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  resetRemoteDataOwnerPushFence();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('手柄和小键盘只操作当前显示的卡片', () => {
  beforeEach(async () => { await openTask(); });

  it.each([
    ['composer.submit', 'allow'],
    ['approval.approve', 'allow'],
    ['approval.decline', 'deny'],
    ['navigateBack', 'deny'],
  ] as const)('只有一张授权卡时 %s 照常处理', async (commandId, behavior) => {
    await show(COMMAND);
    await press(commandId);
    expect(decisions()).toEqual([['command', behavior]]);
    expect(appCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['composer.submit', 'allow'],
    ['approval.approve', 'allow'],
    ['approval.decline', 'deny'],
    ['navigateBack', 'deny'],
  ] as const)('授权和计划同时在等时 %s 只处理显示的计划卡', async (commandId, behavior) => {
    await show(COMMAND, PLAN);
    expect(screen.getByText('Back up first')).toBeTruthy();
    expect(screen.queryByText('pnpm build')).toBeNull();
    await press(commandId);
    expect(decisions()).toEqual([['plan', behavior]]);
    expect(appCommand).not.toHaveBeenCalled();
  });

  it.each(['composer.submit', 'approval.approve', 'approval.decline', 'navigateBack'] as const)(
    '弹窗打开时 %s 不处理后面的授权卡',
    async (commandId) => {
      await show(COMMAND);
      await act(async () => { openConfirm(); });
      expect(screen.getByRole('alertdialog')).toBeTruthy();
      await press(commandId);
      expect(resolveInteraction).not.toHaveBeenCalled();
      expect(appCommand).not.toHaveBeenCalled();
      expect(screen.getByRole('alertdialog')).toBeTruthy();
    },
  );

  it('弹窗关闭后恢复处理授权卡', async () => {
    await show(COMMAND);
    await act(async () => { openConfirm(); });
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await press('composer.submit');
    expect(decisions()).toEqual([['command', 'allow']]);
  });

  it.each(['composer.submit', 'approval.approve'] as const)(
    '插件更新用 %s 先展开新增权限，再按一次才同意',
    async (commandId) => {
      await show(PLUGIN_UPDATE);
      expect(screen.queryByText(/New access/)).toBeNull();
      await press(commandId);
      expect(screen.getByText(/New access/)).toBeTruthy();
      expect(resolveInteraction).not.toHaveBeenCalled();
      await press(commandId);
      expect(decisions()).toEqual([['plugin', 'allow']]);
    },
  );

  it.each(['composer.submit', 'approval.approve', 'approval.decline', 'navigateBack'] as const)(
    '正在写计划修改意见时 %s 不处理计划，也不丢掉文字',
    async (commandId) => {
      await show(PLAN);
      fireEvent.click(screen.getByRole('button', { name: 'Tell the agent what to do instead' }));
      fireEvent.change(screen.getByPlaceholderText('Tell the agent what to do instead'), { target: { value: 'Skip step 2' } });
      await press(commandId);
      expect(resolveInteraction).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue('Skip step 2')).toBeTruthy();
    },
  );

  it('没有卡片时后退和批准不受影响', async () => {
    await press('navigateBack');
    await press('approval.approve');
    expect(appCommand.mock.calls).toEqual([['navigateBack'], ['approval.approve']]);
    expect(resolveInteraction).not.toHaveBeenCalled();
  });
});

describe('按下后立刻响应', () => {
  const visible = (text: string) => {
    const node = screen.queryByText(text);
    return node !== null && node.closest('.hidden') === null;
  };
  const stopButton = () => screen.queryByRole('button', { name: i18n.t('newChat.sendButton.stop') });

  beforeEach(async () => {
    vi.spyOn(toast, 'error').mockReturnValue('error');
    history = [{ id: 'm1', clientId: 'm1', sessionId: SESSION_ID, role: 'user', content: 'Build it', createdAt: '2026-12-11T00:00:01Z' }];
    await openTask();
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('批准后卡片立刻收起，没送到时重新出现', async () => {
    const answer = Promise.withResolvers<{ accepted: boolean }>();
    resolveInteraction.mockReturnValueOnce(answer.promise);
    pendingRequests = [{ sessionId: SESSION_ID, request: COMMAND }];
    await show(COMMAND);
    expect(visible('pnpm build')).toBe(true);
    await press('approval.approve');
    expect(visible('pnpm build')).toBe(false);
    await act(async () => { answer.reject(new Error('offline')); });
    await waitFor(() => expect(visible('pnpm build')).toBe(true));
  });

  it('计划修改意见没送到时，计划和写好的文字都还在', async () => {
    const answer = Promise.withResolvers<{ accepted: boolean }>();
    resolveInteraction.mockReturnValueOnce(answer.promise);
    pendingRequests = [{ sessionId: SESSION_ID, request: PLAN }];
    await show(PLAN);
    fireEvent.click(screen.getByRole('button', { name: 'Tell the agent what to do instead' }));
    const feedback = screen.getByPlaceholderText('Tell the agent what to do instead');
    fireEvent.change(feedback, { target: { value: 'Skip step 2' } });
    await act(async () => { fireEvent.keyDown(feedback, { key: 'Enter' }); });
    expect(resolveInteraction).toHaveBeenCalledOnce();
    expect(visible('Back up first')).toBe(false);
    await act(async () => { answer.reject(new Error('offline')); });
    await waitFor(() => expect(visible('Back up first')).toBe(true));
    expect(screen.getByDisplayValue('Skip step 2')).toBeTruthy();
  });

  it('点重试后出错提示立刻收起并可停止，没送到时提示重新出现', async () => {
    const answer = Promise.withResolvers<AgentInputProjection>();
    retryLastError.mockReturnValueOnce(answer.promise);
    await act(async () => {
      for (const listener of projectionListeners) listener({ ...projection(), error: 'Upstream broke', errorRetryText: 'again' });
    });
    const retry = () => screen.queryByRole('button', { name: i18n.t('chat.errorBanner.retry') });
    await waitFor(() => expect(retry()).not.toBeNull());
    expect(stopButton()).toBeNull();
    await act(async () => { fireEvent.click(retry()!); });
    expect(retryLastError).toHaveBeenCalledOnce();
    expect(retry()).toBeNull();
    expect(stopButton()).not.toBeNull();
    await act(async () => { answer.reject(new Error('offline')); });
    await waitFor(() => expect(retry()).not.toBeNull());
    expect(stopButton()).toBeNull();
  });
});

it.each([
  ['授权卡', COMMAND, 'command', 'pnpm build'],
  ['计划卡', PLAN, 'plan', 'Back up first'],
] as const)('共享任务里输入框和%s同时显示，焦点切回后发送键仍处理卡片', async (_name, request, requestId, text) => {
  const peer = sharedTaskHostPeer('shared-task', 'host-device');
  remoteProjectsStore.setDeviceSessions(peer, 'Shared task', [session()]);
  remoteProjectsStore.pinSessionOrigin(peer, SESSION_ID);
  bindSharedTaskPushOwner(peer, 'host-owner');
  const view = await openTask();
  await act(async () => {
    for (const listener of remotePushListeners) {
      listener({
        deviceId: peer, channel: 'maker:interaction-request', payload: { sessionId: SESSION_ID, request },
        ownerStamp: { dataOwnerId: 'host-owner', ownerGeneration: 1 },
      });
    }
  });
  await act(async () => { view.rerender(page(false)); });
  await act(async () => { view.rerender(page(true)); });
  expect(document.querySelector('[contenteditable="true"]')).toBeTruthy();
  expect(screen.getByText(text)).toBeTruthy();
  await press('composer.submit');
  expect(decisions()).toEqual([[requestId, 'allow']]);
});
