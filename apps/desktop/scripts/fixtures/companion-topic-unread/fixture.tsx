import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Outlet, Route, Routes } from 'react-router-dom';
import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { ContentHeaderSlot } from '../../../src/renderer/components/layout/ContentHeader';
import { RightSidebar, type RightSidebarHandle } from '../../../src/renderer/components/layout/RightSidebar';
import { RightSidebarToggle } from '../../../src/renderer/components/layout/RightSidebarToggle';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { PrRefsProvider } from '../../../src/renderer/contexts/PrRefsContext';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { startBotReadStateSync } from '../../../src/renderer/features/bots/botReadState';
import { BotSessionView } from '../../../src/renderer/features/bots/BotSessionView';
import { BotsHomeView } from '../../../src/renderer/features/bots/BotsHomeView';
import { TeammatesSection } from '../../../src/renderer/features/bots/TeammatesSection';
import { useBotUnreadSync } from '../../../src/renderer/features/bots/useBotUnreadSync';
import { FeatureSidebarSlotProvider } from '../../../src/renderer/features/feature-context';
import { RightSidebarHostProvider, type RightSidebarHostBridge } from '../../../src/renderer/features/right-sidebar/lib/rightSidebarHostContext';
import { onRequestRightSidebarVisibility } from '../../../src/renderer/features/right-sidebar/lib/sidebarCommands';
import { makerChatStore } from '../../../src/renderer/lib/makerChatStore';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import { ownerId } from './data';

type Invoke = (name: string, args: unknown[]) => Promise<unknown>;
const page = window as unknown as { __companionHost?: Invoke; __companionHostReady?: () => void };
const connected = new Promise<void>(resolve => { page.__companionHostReady = resolve; });
const ask = (name: string) => async (...args: unknown[]): Promise<any> => {
  await connected;
  return page.__companionHost!(name, args);
};

const nothing = async () => null;
const none = async () => [];
const projection = (sessionId: string) => ({ sessionId, turnInProgress: false, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
  queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null, credentialSwitchWait: null });
const capabilities = { availableModels: [], permissionModes: [], effortLevels: [], hasFastMode: false };
const sidebarWidth = Number(ctx.data.sidebarWidth) || 260;

function UnreadSync() {
  useEffect(() => startBotReadStateSync(), []);
  useBotUnreadSync();
  return null;
}

function Window() {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [available, setAvailable] = useState(false);
  const [workdir, setWorkdir] = useState('');
  const [collapsed, setCollapsed] = useState(true);
  const collapsedRef = useRef(collapsed);
  const collapsedListeners = useRef(new Set<() => void>());
  const activeTab = useRef<string | null>(null);
  const activeTabListeners = useRef(new Set<() => void>());
  const sidebarRef = useRef<RightSidebarHandle>(null);
  collapsedRef.current = collapsed;
  useLayoutEffect(() => { collapsedListeners.current.forEach(listener => listener()); }, [collapsed]);
  const change = useCallback((next: boolean) => {
    sidebarRef.current?.requestAnimateNextChange();
    setCollapsed(next);
  }, []);
  useEffect(() => onRequestRightSidebarVisibility(visibility => change(visibility === 'close')), [change]);
  const declareSession = useCallback((id: string | null) => {
    setSessionId(previous => {
      if (previous !== id) setCollapsed(true);
      return id;
    });
  }, []);
  const outlet = useMemo(() => ({
    rightSidebarCollapsed: collapsed, onToggleRightSidebar: () => change(!collapsedRef.current),
    setRightSidebarAvailable: setAvailable, setRightSidebarSessionId: declareSession, setRightSidebarWorkdir: setWorkdir,
  }), [change, collapsed, declareSession]);
  const bridge = useMemo<RightSidebarHostBridge>(() => ({
    isCollapsed: () => collapsedRef.current,
    subscribeCollapsed: listener => { collapsedListeners.current.add(listener); return () => { collapsedListeners.current.delete(listener); }; },
    getVisibleTabId: () => activeTab.current,
    subscribeVisibleTab: listener => { activeTabListeners.current.add(listener); return () => { activeTabListeners.current.delete(listener); }; },
    setAvailable, setSessionId: declareSession, setWorkdir,
  }), [declareSession]);
  return (
    <FeatureSidebarSlotProvider isCollapsed={false}>
      <UnreadSync />
      <div data-ui-frame="window" className="relative flex h-screen bg-content-area text-foreground">
        <aside data-ui-frame="sidebar" style={{ width: sidebarWidth }}
          className="relative flex shrink-0 flex-col overflow-hidden border-r border-sidebar-border bg-sidebar pt-[46px]">
          <TeammatesSection />
        </aside>
        <main data-ui-frame="content" className="relative flex min-w-[400px] flex-1 flex-col overflow-hidden bg-content-area">
          <ContentHeaderSlot sidebarVisible showCollapsedActions={false} isSidebarRail={false} rightSidebarAvailable={available}>
            <RightSidebarHostProvider value={bridge}><Outlet context={outlet} /></RightSidebarHostProvider>
          </ContentHeaderSlot>
          {available && collapsed && (
            <div className="absolute right-0 top-0 z-float flex h-[46px] items-center pr-2">
              <RightSidebarToggle collapsed={collapsed} onToggle={() => change(false)} />
            </div>
          )}
        </main>
        {available && sessionId && (
          <RightSidebar ref={sidebarRef} isCollapsed={collapsed} width={440} isMac sessionId={sessionId} workdir={workdir} remoteHostId={null}
            onCloseSidebar={() => change(true)} onAllTabsClosed={() => change(true)}
            onActiveTabChange={tabId => { activeTab.current = tabId; activeTabListeners.current.forEach(listener => listener()); }} />
        )}
      </div>
    </FeatureSidebarSlotProvider>
  );
}

setDataOwnerGeneration(ownerId, 1);
void mountPage({
  route: String(ctx.data.route ?? '/bots/planner/session/planner-main'),
  host: {
    agentIsland: { onSessionActivity: subscription('session-activity') },
    sidebarSettings: {
      claimLegacyRendererOwner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1, claimed: true, canInitialize: true, pinnedLegacyConsumed: true }),
    },
    maker: {
      botReadState: ask('botReadState'), onBotReadStateChanged: subscription('bot-read-state'),
      onBotProfileChanged: subscription('bot-profile'), onBotLifecycleChanged: subscription('bot-lifecycle'),
      onDesktopCommandTriggered: subscription('desktop-command'),
      onSessionCredentialSwitchApplied: subscription('credential-applied'),
      onSessionCredentialSwitchFailed: subscription('credential-failed'),
      onPiPackagesChanged: subscription('pi-packages'),
      onGoalStatusChanged: subscription('goal'),
      onInteractionRequest: subscription('interaction-request'),
      onInteractionDismissed: subscription('interaction-dismissed'),
      onTurnChangeSetUpdated: subscription('turn-changes'),
      onCodexRuntimeRouteChanged: subscription('codex-route'),
      listAgentSkills: async () => ({ success: true, skills: [] }),
      listAgentCommands: async () => ({ success: true, commands: [] }),
      listDesktopCommands: async () => ({ success: true, commands: [] }),
      listAvailableAgents: async () => ['codex'],
      listSideChats: none, listTurnChangeSets: none, getPendingInteractions: none,
      getSessionAgentSwitchIntent: nothing, getGoalStatus: nothing,
      getCapabilities: async () => capabilities,
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      codexRuntimeRouteGet: async () => ({ authInjection: 'provider-oauth' }),
      silentEncryptedRetryGet: async () => ({ enabled: false }),
      plugins: { getState: async () => ({ effectiveEnabled: false }) },
      auth: { onStateChanged: subscription('agent-auth') },
      crossAgent: { onStep: subscription('cross-agent'), detect: async () => ({ items: [] }) },
      input: { getProjection: async (id: string) => projection(id), enqueue: async (id: string) => projection(id), onProjectionChanged: subscription('projection') },
    },
    localDb: {
      bots: {
        list: ask('bots.list'), get: ask('bots.get'),
        dmThread: { list: ask('bots.dmThread.list'), ensure: ask('bots.dmThread.ensure') },
        readState: { get: ask('readState.get'), update: ask('readState.update'), onChanged: subscription('host-read-state') },
      },
      sessions: { list: none, get: ask('sessions.get'), errorTailPending: none },
      sessionsPush: { onCreated: subscription('session-created'), onPatched: subscription('session-patched') },
      messages: { list: ask('messages.list'), onCreated: subscription('messages-created'), onDeleted: subscription('messages-deleted') },
      subagentRuns: { list: async () => ({ runs: [] }), onChanged: subscription('subagent-runs') },
      recentWorkdirs: { list: none, onChanged: subscription('workdirs') },
      projectAliases: { list: none, onChanged: subscription('aliases') },
      orcaWorkflows: { listWorkersByLead: none, getByLeadSession: nothing },
    },
    remoteOutbox: { list: none, upsert: nothing, remove: nothing, removeSession: nothing },
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: subscription('ssh') },
    worktreeListAll: none,
    worktreeDetectCwd: async () => ({ isGitRepo: false, isInsideWorktree: false }),
    modelGroups: { get: async () => ({ routes: [] }) },
    binding: { resolveSession: async () => ({ attached: false }), onChanged: subscription('binding') },
    learn: { onEvent: subscription('learn') },
    gitContext: { getForSession: async () => ({ source: 'none' }), listAllPrRefs: none, listPrRefs: none,
      onChanged: subscription('git-context'), onPrRefsChanged: subscription('pr-refs') },
    onNewMakerWorktreeBranchChanged: subscription('worktree-branch'),
    onSelectionContextMenuAddToChat: subscription('selection-menu'),
    onUsageSessionSpendChanged: subscription('session-spend'),
    onRsbBrowserCommand: subscription('browser-command'),
    voiceInput: {
      getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('darwin'), playInteractionSound: false } }),
      onDataChanged: subscription('voice-data'),
      onGlobalShortcutTrigger: subscription('voice-shortcut'),
    },
    ghosts: { listSync: () => ({ ghosts: [] }), onChanged: subscription('ghosts'), noteSessionFocused: () => {}, uiPrompts: none },
    deviceLink: {
      getState: async () => ({ linkStatus: 'offline', directDataDeviceIds: [], connectionIssue: null }),
      listDevices: async () => ({ devices: [] }),
      subscribe: nothing, unsubscribe: nothing,
      onStatusChanged: subscription('device-status'), onConnectionIssue: subscription('device-issue'),
      onResponsivenessChanged: subscription('device-responsiveness'), onPresenceChanged: subscription('device-presence'),
      onControlTargetChanged: subscription('device-control'), onDeviceDirectoryInvalidated: subscription('device-directory'),
      onRemotePush: subscription('remote-push'), onPeerLinkReset: subscription('peer-reset'), onPeerLinkReopened: subscription('peer-reopened'),
    },
  },
  render: () => {
    makerChatStore.initGlobalListeners();
    return (
      <WorktreeProvider><PrRefsProvider>
        <Routes>
          <Route element={<Window />}>
            <Route path="/bots/:botId" element={<BotsHomeView />} />
            <Route path="/bots/:botId/session/:sessionId" element={<BotSessionView />} />
          </Route>
        </Routes>
      </PrRefsProvider></WorktreeProvider>
    );
  },
});
