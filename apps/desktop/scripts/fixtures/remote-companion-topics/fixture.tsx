import { useSyncExternalStore } from 'react';
import { Route, Routes } from 'react-router-dom';
import { AppFrame, ctx, mountPage, subscription } from '../../ui-page/harness';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { PrRefsProvider } from '../../../src/renderer/contexts/PrRefsContext';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { RemoteBotSessionView } from '../../../src/renderer/features/bots/RemoteBotSessionView';
import { setRemoteBotsSnapshot } from '../../../src/renderer/features/bots/remoteBotsSnapshot';
import { remoteProjectsStore } from '../../../src/renderer/features/device-link/remoteProjectsStore';
import { makerChatStore } from '../../../src/renderer/lib/makerChatStore';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';

if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

const DAY = 24 * 60 * 60_000;
const yesterday = (minutesEarlier: number) => new Date(Date.now() - DAY - minutesEarlier * 60_000).toISOString();
interface Row { id: string; role: 'user' | 'assistant'; content: string; createdAt: string }
const chat: Row[] = [
  { id: 'ask', role: 'user', content: '把发布清单整理一下，周五前要用。', createdAt: yesterday(9) },
  { id: 'plan', role: 'assistant', content: '清单已整理好：安装包、更新说明和回滚步骤各一项，负责人都写在后面。', createdAt: yesterday(8) },
  { id: 'ask-notes', role: 'user', content: '更新说明也写一版。', createdAt: yesterday(7) },
  { id: 'notes', role: 'assistant', content: '初稿写完了，需要的话可以单独讨论措辞。', createdAt: yesterday(6) },
];
interface Topic { id: string; client: string; title: string; updatedAt: string; rows: Row[] }
const topics: Topic[] = [
  { id: 'topic-notes', client: 'notes', title: '更新说明的初稿', updatedAt: yesterday(1), rows: [
    { id: 'r1', role: 'user', content: '第二段再短一点。', createdAt: yesterday(2) },
    { id: 'r2', role: 'assistant', content: '已改短，只保留改了什么和怎么升级。', createdAt: yesterday(1) },
  ] },
  ...Array.from({ length: 59 }, (_, index) => ({ id: `topic-${index}`, client: `earlier-${index}`,
    title: index % 5 === 0 ? `第 ${index + 1} 次周会：把安装包、更新说明和回滚步骤的负责人、截止时间和验证方法逐条核对一遍` : `第 ${index + 1} 次周会`,
    updatedAt: yesterday((index + 1) * 24 * 60), rows: [] })),
];
const startedLater: Topic[] = ctx.data.empty ? topics.splice(0)
  : [{ id: 'topic-rollback', client: 'ask', title: '回滚步骤补充', updatedAt: yesterday(0), rows: [] }];
const rowsOf = (id: string) => id === 'chat' ? chat : topics.find(topic => topic.id === id)?.rows ?? [];

const unread = new Map([['topic-2', 2]]);
const state = { online: true, snapshot: [] as Parameters<typeof setRemoteBotsSnapshot>[0] };
const listeners = new Set<() => void>();
const publish = () => {
  state.snapshot = [{ id: 'writer', deviceId: 'office', deviceName: 'Office PC', name: 'Aster', avatar: '🧪', avatarColor: 'gray',
    description: '', preview: '', sessionId: 'chat', online: state.online, activityAt: 0, lastReplyAt: 0,
    ...(ctx.data.unread ? { topicUnreadCount: [...unread.values()].reduce((total, count) => total + count, 0) } : {}) }];
  setRemoteBotsSnapshot(state.snapshot);
  for (const listener of listeners) listener();
};
const directDevices = () => state.online ? ['office'] : [];
const emit = (name: string, payload: unknown) => (window as unknown as { __uiPage: { emit(name: string, payload: unknown): void } }).__uiPage.emit(name, payload);

const session = (id: string) => {
  const topic = topics.find(row => row.id === id);
  return { id, title: topic?.title ?? 'Aster', updatedAt: topic?.updatedAt ?? yesterday(6), createdAt: yesterday(10), userId: 'fixture-user', source: 'bot', status: 'active',
    agentKind: 'codex', model: 'fixture-chat', effort: 'medium', permissionMode: 'auto', workingDir: '/fixture', workspaceKind: 'project', sdkSessionId: null,
    totalTokenUsage: 0, totalCostUsd: 0, contextTokens: 0, contextWindow: 200000, fastMode: false, clearedAt: null, pinnedAt: null, userSendAt: null, extraDirs: [] };
};
const message = (sessionId: string, row: Row) => ({ ...row, clientId: row.id, sessionId });
const projection = (sessionId: string) => ({ sessionId, turnInProgress: false, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
  queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null, credentialSwitchWait: null });
const capabilities = { availableModels: [], permissionModes: [], effortLevels: [], hasFastMode: false };

async function invoke(_deviceId: string, channel: string, args: any[]): Promise<unknown> {
  if (!state.online) throw new Error('[DEVICE_OFFLINE] The other computer is offline');
  if (channel === 'maker:remote-resources:get') return {
    ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' }, display: { title: 'Aster' },
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'chat' } }],
  };
  if (channel === 'local-db:bots:get') return { id: 'writer', dmThreadsSupported: true, canonicalSessionId: 'chat',
    sessions: topics.map(topic => ({ id: topic.id, role: 'thread', status: 'active', threadRoot: { rootSessionId: 'chat', rootClientId: topic.client },
      unreadCount: unread.get(topic.id) ?? 0, lastMessagePreview: topic.rows.at(-1)?.content ?? '已逐条核对，没有遗漏。',
      lastMessageAt: Date.parse(topic.updatedAt) })) };
  if (channel === 'local-db:bots:dm-thread:list') return topics.filter(topic => topic.rows.length).map(topic => ({ sessionId: topic.id,
    rootSessionId: 'chat', rootClientId: topic.client, replyCount: topic.rows.length, lastReplyAt: Date.parse(topic.updatedAt),
    lastAssistantAt: Date.parse(topic.updatedAt), createdAt: 1 }));
  if (channel === 'local-db:sessions:patch-meta') {
    topics.find(topic => topic.id === args[0])!.title = args[1].title;
    emit('remote-push', { deviceId: 'office', channel: 'local-db:sessions:patched', payload: { sessionId: args[0], patch: args[1] } });
    return session(args[0]);
  }
  if (channel === 'local-db:sessions:get') return session(args[0]);
  if (channel === 'local-db:sessions:get-many') return args[0].map(session);
  if (channel === 'local-db:messages:around-client-id') return chat.filter(row => row.id === args[1]).map(row => message('chat', row));
  if (channel === 'local-db:messages:list') return rowsOf(args[0]).map(row => message(args[0], row));
  if (channel === 'maker:input:get-projection') return projection(args[0]);
  if (channel === 'maker:get-capabilities') return capabilities;
  if (channel === 'maker:list-agent-skills' || channel === 'maker:list-agent-commands') return { success: true, skills: [], commands: [] };
  if (channel === 'maker:provider:list') return { providers: [] };
  if (channel === 'local-db:subagent-runs:list') return { runs: [] };
  if (channel === 'local-db:sessions:list') return [];
  return null;
}

Object.assign(window, {
  __useRemoteBots: () => useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => state.snapshot),
  __startTopic: () => {
    topics.push(startedLater[0]!);
    emit('remote-push', { deviceId: 'office', channel: 'local-db:sessions:created', payload: { sessionId: startedLater[0]!.id } });
  },
  __renameTopic: (id: string, title: string) => { topics.find(topic => topic.id === id)!.title = title; },
  __setTopicUnread: (id: string, count: number) => { unread.set(id, count); publish(); },
  __setCompanionOnline: (online: boolean) => {
    state.online = online;
    emit('device-status', { status: 'online', directDataDeviceIds: directDevices() });
    if (online) remoteProjectsStore.setDeviceSessions('office', 'Office PC', remoteProjectsStore.getDeviceSessions('office'));
    else remoteProjectsStore.markDeviceDisconnected('office');
    publish();
  },
});

const nothing = async () => null;
const none = async () => [];
setDataOwnerGeneration('fixture-user');
publish();
void mountPage({
  route: '/bots/remote/office/writer',
  host: {
    maker: {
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
      sessions: { list: none, get: nothing, errorTailPending: none },
      sessionsPush: { onCreated: subscription('session-created'), onPatched: subscription('session-patched') },
      messages: { list: none },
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
    voiceInput: {
      getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('darwin'), playInteractionSound: false } }),
      onDataChanged: subscription('voice-data'),
      onGlobalShortcutTrigger: subscription('voice-shortcut'),
    },
    ghosts: { listSync: () => ({ ghosts: [] }), onChanged: subscription('ghosts'), noteSessionFocused: () => {} },
    deviceLink: {
      invoke,
      getState: async () => ({ linkStatus: 'online', directDataDeviceIds: directDevices(), connectionIssue: null }),
      listDevices: async () => ({ devices: [] }),
      subscribe: nothing,
      unsubscribe: nothing,
      onStatusChanged: subscription('device-status'),
      onConnectionIssue: subscription('device-issue'),
      onResponsivenessChanged: subscription('device-responsiveness'),
      onPresenceChanged: subscription('device-presence'),
      onControlTargetChanged: subscription('device-control'),
      onDeviceDirectoryInvalidated: subscription('device-directory'),
      onRemotePush: subscription('remote-push'),
      onPeerLinkReset: subscription('peer-reset'),
      onPeerLinkReopened: subscription('peer-reopened'),
    },
  },
  render: () => {
    makerChatStore.initGlobalListeners();
    return (
      <WorktreeProvider><PrRefsProvider>
        <AppFrame>
          <Routes>
            <Route path="/bots/remote/:deviceId/:botId" element={<RemoteBotSessionView />} />
          </Routes>
        </AppFrame>
      </PrRefsProvider></WorktreeProvider>
    );
  },
});
