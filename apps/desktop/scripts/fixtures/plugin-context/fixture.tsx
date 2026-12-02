import { AppFrame, ctx, mountPage, subscription } from '../../ui-page/harness';
import { CCAgentSessionView } from '../../../src/renderer/features/cc-agent/CCAgentSessionView';
import { makerChatStore } from '../../../src/renderer/lib/makerChatStore';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';

// The isolated HTTP fixture lacks secure-context UUIDs; these identify local fixture cards only.
if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

const id = 'fixture-plugin-context';
const session = {
  id, userId: 'fixture', title: 'Plugin context fixture', workingDir: '/fixture',
  workspaceKind: 'dialogue', agentKind: 'acp', providerId: 'acp-plugin:fixture:engine',
  source: 'desktop', model: 'fixture-model', effort: 'medium', permissionMode: 'default',
  sdkSessionId: null, totalTokenUsage: 0, totalCostUsd: 0, contextTokens: 0, contextWindow: 0,
  fastMode: false, clearedAt: null, pinnedAt: null, userSendAt: null, status: 'idle',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
} as Session;

setDataOwnerGeneration('fixture', 1);
makerChatStore.getSnapshot(id);
if (typeof ctx.data.snapshot === 'number') {
  makerChatStore.__applyStatusUpdateForTest(id, {
    status: 'running', isRunning: true, contextSnapshotAuthoritative: true,
    contextTokens: Number(ctx.data.snapshot), contextWindow: 8000,
  });
}

let settleQuery: ((value: unknown) => void) | undefined;
let settleDetail: ((value: unknown) => void) | undefined;
const calls: string[] = [];
const usage = {
  totalTokens: 1200, maxTokens: 8000, rawMaxTokens: 8000, percentage: 15,
  categories: [], gridRows: [], model: 'fixture-model', memoryFiles: [], mcpTools: [], agents: [],
  isAutoCompactEnabled: true,
  apiUsage: { input_tokens: 900, output_tokens: 123, cache_creation_input_tokens: 0, cache_read_input_tokens: 400 },
};
(window as unknown as { __pluginContextFixture: unknown }).__pluginContextFixture = {
  calls,
  update: (tokens: number, windowSize = 8000) => makerChatStore.__applyStatusUpdateForTest(id, {
    status: 'running', isRunning: true, contextSnapshotAuthoritative: true,
    contextTokens: tokens, contextWindow: windowSize,
  }),
  settle: () => settleQuery?.(usage),
  detailReady: () => !!settleDetail,
  settleDetail: () => settleDetail?.({ ...session, pluginContextUsage: { contextTokens: 4000, contextWindow: 8000 } }),
  currentTokens: () => makerChatStore.getSnapshot(id).agentStatus.contextTokens,
  isRunning: () => makerChatStore.getSnapshot(id).agentStatus.isRunning,
};

void mountPage({
  route: '/fixture',
  host: {
    logToMain: (level: string, scope: string, message: string) => { if (level === 'warn' || level === 'error') calls.push(`${level}:${scope}:${message}`); },
    onSelectionContextMenuAddToChat: subscription('selection-to-chat'),
    localDb: {
      sessions: {
        get: async () => ctx.data.detail === 'pending'
          ? new Promise(resolve => { settleDetail = resolve; }) : session,
      },
      messages: { list: async () => [], onCreated: subscription('message-created') },
      sessionsPush: { onCreated: subscription('session-created'), onPatched: subscription('session-patched') },
      subagentRuns: { onChanged: subscription('subagent-changed') },
      projectAliases: { onChanged: subscription('aliases-changed'), snapshot: async () => ({ aliases: [] }) },
    },
    maker: {
      input: { stop: async () => new Promise(() => {}) },
      getGoalStatus: async () => null,
      onGoalStatusChanged: subscription('goal-status'),
      onDesktopCommandTriggered: subscription('desktop-command'),
      onSessionCredentialSwitchApplied: subscription('credential-switch-applied'),
      onSessionCredentialSwitchFailed: subscription('credential-switch-failed'),
      silentEncryptedRetryGet: async () => ({ enabled: false }),
      getSessionAgentSwitchIntent: async () => null,
      onPiPackagesChanged: subscription('pi-packages'),
      onTurnChangeSetUpdated: subscription('change-set-updated'),
      listTurnChangeSets: async () => [],
      getPendingInteractions: async () => [],
      getContextUsage: async (_id: string, createOpts: unknown) => {
        calls.push('getContextUsage');
        if (createOpts !== undefined) throw new Error('context lookup must not start an engine');
        if (ctx.data.query === 'fail') throw new Error('fixture has no live context');
        if (ctx.data.query === 'pending') return new Promise(resolve => { settleQuery = resolve; });
        return usage;
      },
      onEvent: subscription('maker-event'),
      onStatusChanged: subscription('maker-status'), onInputProjection: subscription('input-projection'),
      onInteractionRequest: subscription('interaction-request'), onInteractionDismissed: subscription('interaction-dismissed'),
    },
    ghosts: {
      uiPrompts: async () => [], onChanged: subscription('ghosts-changed'),
      onSetupNavigate: subscription('plugin-setup'),
    },
    deviceLink: {
      onRemotePush: subscription('remote-push'), onControlledState: subscription('controlled-state'),
      onPresenceChanged: subscription('presence'), onStatusChanged: subscription('device-status'),
      onOwnershipChanged: subscription('device-ownership'), onConnectionIssue: subscription('device-issue'),
      onControlTargetChanged: subscription('device-target'),
      getState: async () => ({ remoteControlEnabled: false, linkStatus: 'offline', controlledBy: [] }),
    },
    binding: { resolveSession: async () => ({ attached: false }), onChanged: subscription('binding-changed') },
    voiceInput: { onGlobalShortcutTrigger: subscription('voice-shortcut'), onEvent: subscription('voice-event') },
    learn: { onEvent: subscription('learn-event') },
  },
  render: () => <WorktreeProvider><AppFrame><CCAgentSessionView sessionIdProp={id} sessionSnapshotProp={session}
    routeOwner={false} disableAutofocus /></AppFrame></WorktreeProvider>,
});
