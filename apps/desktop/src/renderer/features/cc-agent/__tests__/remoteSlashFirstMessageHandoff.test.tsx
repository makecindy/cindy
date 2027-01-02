// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { COMPOSER_DRAFT_NEW_SESSION_KEY } from '@cindy/device-link';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import i18n from '@/i18n';
import type { Session } from '@/lib/ccAgent.types';
import { clearDraft, saveDraft } from '@/lib/composerDraftStore';
import { registerDesktopRemoteOutboxHandlers } from '@/lib/desktopRemoteOutbox';
import type { AttachedFile } from '@/lib/fileTypes';
import { makerChatStore } from '@/lib/makerChatStore';
import { patchDraft, setNewMakerDraftOwner, switchVendor } from '@/state/newMakerDraft';
import {
  __clearAllForTest,
  hasPending,
  setPendingHandoffOwner,
} from '@/state/pendingFirstMessage';
import type { AgentInputProjection, AgentInputQueuedMessage } from '../../../../shared/agentInputQueue';
import { getDefaultVoiceInputSettings } from '../../../../shared/voiceInputData';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { CCAgentSessionView } from '../CCAgentSessionView';
import { setDeferredUiAssignmentOwner } from '../deferredUiAssignment';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '../newMakerDraftKeys';
import { resetProvisionalDraftTaskForTest } from '../provisionalDraftTask';

const deviceId = 'fixture-remote-host';
const projectDir = '/fixture/remote-project';
const modelId = 'codex/gpt-5.5';
const initialOwnerId = 'fixture-owner-a';

const fixture = vi.hoisted(() => {
  const models = [{ id: 'codex/gpt-5.5', name: 'GPT 5.5', contextWindow: 200000, efforts: [], defaultEffort: null }];
  return {
    ownerId: 'fixture-owner-a',
    providers: [{
      id: 'fixture-provider',
      name: 'Fixture provider',
      source: 'user',
      connected: true,
      auth: { method: 'none' },
      agents: ['codex'],
      remoteInvocationEnabled: true,
      routing: { codex: {} },
      models: { codex: models },
    }],
    capabilities: {
      supportOrca: true,
      supportsOrcaWorkerPermissionMode: true,
      supportsOrcaWorkerProject: true,
      supportsDeferredOrcaUiAssignment: true,
      availableModels: models.map((model) => ({ ...model, displayName: model.name })),
      effortLevels: [],
      permissionModes: [{ id: 'auto', displayName: 'Auto' }],
      hasFastMode: false,
    },
    devices: [
      {
        deviceId: 'fixture-remote-host',
        name: 'Remote Host',
        online: true,
        remoteControlEnabled: true,
        controlEnabled: true,
        platform: 'linux',
      },
    ],
  };
});

vi.mock('@/contexts/AuthContext', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: fixture.ownerId, dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));

vi.mock('@/hooks/useVendorAuthGate', () => ({
  useVendorAuthGate: () => ({ checkAndConfirm: async () => ({ proceed: true }) }),
}));

vi.mock('@/hooks/useAgentCapabilities', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: () => ({ capabilities: fixture.capabilities, loading: false, error: null }),
}));

vi.mock('@/hooks/useProviders', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useProviders')>(),
  useProviders: () => ({ providers: fixture.providers, loading: false }),
}));

vi.mock('@/hooks/useDeviceProviders', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useDeviceProviders')>(),
  useDeviceProviders: () => ({ providers: fixture.providers, loading: false, unsupported: false, error: null }),
}));

vi.mock('@/hooks/useControllableDevices', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useControllableDevices')>(),
  useSelectableDevices: () => ({ devices: fixture.devices, loaded: true }),
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => fixture.devices,
}));

vi.mock('../hooks/useCollabProjectPolicy', () => ({
  useCollabProjectPolicy: () => ({ enabled: true, loading: false, unavailable: false }),
}));

const imageAttachment: AttachedFile = {
  id: 'img-1',
  name: 'design.png',
  path: '/fixture/design.png',
  ext: 'png',
  size: 3,
  category: 'image',
  mimeType: 'image/png',
  base64: 'AAAA',
};

function makeDraftDoc(text: string) {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

function attachmentCount(message: AgentInputQueuedMessage): number {
  return message.files?.length ?? message.chatMessage.files?.length ?? 0;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  fixture.ownerId = initialOwnerId;
  resetProvisionalDraftTaskForTest();
  remoteProjectsStore.clear();
  __clearAllForTest();
  clearDraft(COMPOSER_DRAFT_NEW_SESSION_KEY);
  clearDraft(NEW_MAKER_DRAFT_KEY);
  clearDraft(remoteNewMakerDraftKey(deviceId));
  registerDesktopRemoteOutboxHandlers({ onCreationCompleted: undefined });
  setNewMakerDraftOwner(null);
  setPendingHandoffOwner(null);
  setDeferredUiAssignmentOwner(null);
  setDataOwnerGeneration(null);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function setupRemoteDraftScene(text: string) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubEnv('DEV', false);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => document.body });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
  fixture.ownerId = initialOwnerId;
  const session: Session = {
    id: '',
    userId: initialOwnerId,
    title: 'Remote fixture task',
    status: 'active',
    agentKind: 'codex',
    model: modelId,
    effort: 'medium',
    permissionMode: 'auto',
    workingDir: projectDir,
    workspaceKind: 'project',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 200000,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    extraDirs: [],
    orcaRole: null,
    deviceLinkDeviceId: deviceId,
    createdAt: '2026-12-10T19:00:00.000Z',
    updatedAt: '2026-12-10T19:00:00.000Z',
  };
  const createdGate = Promise.withResolvers<void>();
  const sent: AgentInputQueuedMessage[] = [];
  const inputProjection = (): AgentInputProjection => ({
    sessionId: session.id,
    turnInProgress: false,
    pendingQueue: [],
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  });
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[] = []): Promise<unknown> => {
    switch (channel) {
      case 'maker:get-new-maker-defaults':
        return { model: modelId, providerId: 'fixture-provider', selectedAgentKind: 'codex', permissionMode: 'auto' };
      case 'maker:get-capabilities':
        return fixture.capabilities;
      case 'maker:list-available-agents':
        return ['codex'];
      case 'maker:worker-roles:get':
        return { roles: [] };
      case 'maker:worker-permission-preference':
        return { defaultMode: 'auto', override: null };
      case 'maker:provider:list':
        return { providers: fixture.providers };
      case 'maker:create-session': {
        session.id = (args[0] as { id: string }).id;
        await createdGate.promise;
        return { sessionId: session.id, workDir: projectDir };
      }
      case 'local-db:sessions:get':
        return session;
      case 'local-db:sessions:list':
      case 'local-db:messages:list':
      case 'local-db:orca-workflows:list-workers-by-lead':
        return [];
      case 'local-db:orca-workflows:get-by-lead':
        return null;
      case 'maker:collaboration-settings:get':
        return { workerHardLimit: 6, workerSoftLimit: 4 };
      case 'maker:input:enqueue':
        sent.push(args[1] as AgentInputQueuedMessage);
        return inputProjection();
      case 'maker:input:get-projection':
        return inputProjection();
      case 'maker:orca:execution-devices':
        return { devices: [] };
      case 'maker:list-agent-skills':
        return { success: true, skills: [{ kind: 'agent-skill', name: 'fixture-skill', source: 'user' }] };
      case 'maker:list-agent-commands':
        return { success: true, commands: [] };
      default:
        return null;
    }
  });
  const unsubscribe = () => () => {};
  vi.stubGlobal('electronAPI', {
    remoteOutbox: {
      list: vi.fn(async () => []),
      upsert: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      removeSession: vi.fn(async () => {}),
    },
    platform: 'linux',
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: unsubscribe },
    worktreeListAll: async () => [],
    fsBrowse: { statPath: async (directory: string) => ({ kind: 'dir', resolvedPath: directory }) },
    worktreeDetectCwd: async () => ({ isGitRepo: false, isInsideWorktree: false }),
    worktreeListBranches: async () => ({ branches: ['main'], current: 'main' }),
    getNewMakerWorktreeBranchPreference: async () => null,
    modelGroups: { get: async () => ({ routes: [] }) },
    binding: { resolveSession: async () => ({ attached: false }), onChanged: unsubscribe },
    learn: { onEvent: unsubscribe },
    voiceInput: {
      getDataSnapshot: () => ({ settings: getDefaultVoiceInputSettings('linux') }),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      onDataChanged: unsubscribe,
      onEvent: unsubscribe,
      onGlobalShortcutTrigger: unsubscribe,
    },
    ghosts: { listSync: () => ({ ghosts: [] }), listPickerModels: async () => [], uiPrompts: async () => [], onChanged: unsubscribe },
    onNewMakerWorktreeBranchChanged: unsubscribe,
    onSelectionContextMenuAddToChat: unsubscribe,
    onUsageSessionSpendChanged: unsubscribe,
    gitContext: { listAllPrRefs: async () => [], listPrRefs: async () => [], onPrRefsChanged: unsubscribe },
    sidebarSettings: {
      loadSnapshot: () => ({
        dataOwnerId: fixture.ownerId,
        ownerGeneration: getDataOwnerGeneration().generation,
        hiddenProjectKeys: [],
        pinnedOrder: [],
        pinnedOrderIsAuthoritative: false,
        hiddenMainViewGhostIds: [],
      }),
      onHiddenProjectKeysChanged: unsubscribe,
    },
    deviceLink: {
      invoke,
      getState: async () => ({ linkStatus: 'online', directDataDeviceIds: [deviceId], connectionIssue: null }),
      subscribe: async () => undefined,
      unsubscribe: async () => undefined,
      onRemotePush: unsubscribe,
      onStatusChanged: unsubscribe,
      onPresenceChanged: unsubscribe,
      onControlTargetChanged: unsubscribe,
      onPeerLinkReset: unsubscribe,
      onResponsivenessChanged: unsubscribe,
    },
    maker: {
      plugins: { getState: async () => ({ effectiveEnabled: true }) },
      listAvailableAgents: async () => ['codex'],
      getCapabilities: async () => fixture.capabilities,
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      getGoalStatus: async () => null,
      listDesktopCommands: async () => ({ success: true, commands: [] }),
      listAgentCommands: async () => ({ success: true, commands: [] }),
      listAgentSkills: async () => ({ success: true, skills: [] }),
      onGoalStatusChanged: unsubscribe,
      getPendingInteractions: async () => [],
      onInteractionRequest: unsubscribe,
      onInteractionDismissed: unsubscribe,
      onTurnChangeSetUpdated: unsubscribe,
      listTurnChangeSets: async () => [],
      autoTitle: async () => ({ title: 'Remote task' }),
      getSessionAgentSwitchIntent: async () => null,
      codexRuntimeRouteGet: async () => ({ authInjection: 'provider-oauth' }),
      onCodexRuntimeRouteChanged: unsubscribe,
      auth: { onStateChanged: unsubscribe },
      workerPermissionPreference: async () => ({ defaultMode: 'auto', override: null }),
      input: {
        enqueue: (...args: unknown[]) => invoke(deviceId, 'maker:input:enqueue', args),
        getProjection: async () => inputProjection(),
        onProjectionChanged: unsubscribe,
      },
      silentEncryptedRetryGet: async () => ({ enabled: false }),
      crossAgent: { onStep: unsubscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: unsubscribe,
      onPiPackagesChanged: unsubscribe,
      onSessionCredentialSwitchApplied: unsubscribe,
      onSessionCredentialSwitchFailed: unsubscribe,
    },
    localDb: {
      sessions: {
        list: async () => [],
        get: async () => session,
        errorTailPending: async () => [],
      },
      sessionsPush: { onCreated: unsubscribe, onPatched: unsubscribe },
      subagentRuns: { list: async () => ({ runs: [] }), onChanged: unsubscribe },
      messages: { list: async () => [] },
      recentWorkdirs: { list: async () => [], onChanged: unsubscribe },
      projectAliases: { list: async () => [], onChanged: unsubscribe },
      orcaWorkflows: {
        getCollaborationSettings: () => invoke(deviceId, 'maker:collaboration-settings:get'),
        listWorkersByLead: () => invoke(deviceId, 'local-db:orca-workflows:list-workers-by-lead'),
        getByLeadSession: () => invoke(deviceId, 'local-db:orca-workflows:get-by-lead'),
        listExecutionDevices: async () => [],
      },
    },
  });

  setDataOwnerGeneration(initialOwnerId);
  setNewMakerDraftOwner(initialOwnerId);
  setPendingHandoffOwner(initialOwnerId);
  setDeferredUiAssignmentOwner(initialOwnerId);
  registerDesktopRemoteOutboxHandlers({ onCreationCompleted: makerChatStore.resumeRemoteOptimisticSends });
  switchVendor('codex');
  patchDraft({
    workingDir: projectDir,
    deviceLinkDeviceId: deviceId,
    deviceLinkDeviceName: 'Remote Host',
  });
  saveDraft(remoteNewMakerDraftKey(deviceId), {
    text: makeDraftDoc(text),
    attachments: [imageAttachment],
  });
  await i18n.changeLanguage('zh-CN');

  const router = createMemoryRouter(
    [
      { path: '/cc-agent/new', element: <NewMakerDraftRoute /> },
      { path: '/cc-agent/:sessionId', element: <CCAgentSessionView navigationMode="route-owner" /> },
      { path: '/other', element: <p>Other route</p> },
    ],
    { initialEntries: ['/cc-agent/new'] },
  );
  render(
    <ConfirmDialogProvider>
      <WorktreeProvider>
        <PrRefsProvider>
          <Tooltip.Provider>
            <FeatureSidebarSlotProvider isCollapsed={false}>
              <RouterProvider router={router} />
            </FeatureSidebarSlotProvider>
          </Tooltip.Provider>
        </PrRefsProvider>
      </WorktreeProvider>
    </ConfirmDialogProvider>,
  );

  await waitFor(() => {
    const editor = document.querySelector<HTMLElement>('[contenteditable="true"]');
    expect(editor?.textContent).toBe(text);
  });
  const sendButton = await waitFor(() => {
    const button = screen
      .queryAllByRole<HTMLButtonElement>('button', { name: i18n.t('newChat.sendButton.send') })
      .find((candidate) => !candidate.disabled);
    if (!button) throw new Error('Waiting for enabled send button');
    return button;
  });

  await act(async () => {
    fireEvent.click(sendButton);
  });
  await waitFor(() => {
    expect(router.state.location.pathname).not.toBe('/cc-agent/new');
    expect(session.id).not.toBe('');
  });
  await act(async () => {
    await router.navigate('/other');
  });
  await act(async () => {
    createdGate.resolve();
  });

  return { router, session, sent };
}

it('sends a remote slash first message with its attachment when returning after more than 60 seconds', async () => {
  const { router, session, sent } = await setupRemoteDraftScene('/fixture-skill 按图改');

  await waitFor(() => {
    expect(hasPending(session.id)).toBe(true);
  });
  expect(sent).toHaveLength(0);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(65_000);
  });
  expect(hasPending(session.id)).toBe(true);

  await act(async () => {
    await router.navigate(`/cc-agent/${session.id}`);
  });
  await waitFor(() => {
    expect(sent).toHaveLength(1);
  });
  expect(sent[0].text).toBe('/fixture-skill 按图改');
  expect(attachmentCount(sent[0])).toBe(1);
});

it('clears a pending remote slash first message when switching accounts and does not send it', async () => {
  const { router, session, sent } = await setupRemoteDraftScene('/fixture-skill 按图改');

  await waitFor(() => {
    expect(hasPending(session.id)).toBe(true);
  });

  await act(async () => {
    fixture.ownerId = 'fixture-owner-b';
    setDataOwnerGeneration('fixture-owner-b');
    setPendingHandoffOwner('fixture-owner-b');
  });
  expect(hasPending(session.id)).toBe(false);

  await act(async () => {
    await router.navigate(`/cc-agent/${session.id}`);
  });
  await waitFor(() => {
    expect(document.querySelector('[contenteditable="true"]')).not.toBeNull();
  });
  expect(sent).toHaveLength(0);
});

it('sends a remote slash first message with its attachment when returning within 60 seconds', async () => {
  const { router, session, sent } = await setupRemoteDraftScene('/fixture-skill 按图改');

  await waitFor(() => {
    expect(hasPending(session.id)).toBe(true);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  await act(async () => {
    await router.navigate(`/cc-agent/${session.id}`);
  });

  await waitFor(() => {
    expect(sent).toHaveLength(1);
  });
  expect(sent[0].text).toBe('/fixture-skill 按图改');
  expect(attachmentCount(sent[0])).toBe(1);
});

it('sends an ordinary remote first message with its attachment while away past 60 seconds', async () => {
  const { session, sent } = await setupRemoteDraftScene('按图改');

  await waitFor(() => {
    expect(sent).toHaveLength(1);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(65_000);
  });
  expect(hasPending(session.id)).toBe(false);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toBe('按图改');
  expect(attachmentCount(sent[0])).toBe(1);
});
