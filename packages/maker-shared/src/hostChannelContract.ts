export { SKILLHUB_IPC } from './hostIpcEntries/skillhub.js';
export const SKILLHUB_PUBLISH_PROGRESS = 'skillhub:publish-progress';
export const SKILLHUB_LOCAL_STATE_CHANGED = 'skillhub:local-state-changed';

function tailRecoveryGuardBody(opts: unknown): { expectedTailRecoveryId?: unknown } {
  if (!opts || typeof opts !== 'object' || !Object.hasOwn(opts, 'expectedTailRecoveryId')) return {};
  const expectedTailRecoveryId = (opts as { expectedTailRecoveryId?: unknown }).expectedTailRecoveryId;
  return expectedTailRecoveryId === undefined ? {} : { expectedTailRecoveryId };
}

function sessionUpdateBody(sessionId: unknown, patch: unknown) {
  if (!patch || typeof patch !== 'object' || !Object.hasOwn(patch, 'deleteTarget')) return { sessionId, patch: patch ?? {} };
  const { deleteTarget, ...fields } = patch as { deleteTarget?: unknown };
  return { sessionId, patch: fields, ...(deleteTarget === undefined ? {} : { deleteTarget }) };
}

export interface HostChannelDef {
  readonly desktopChannel: string;
  readonly webPath: string;
  readonly hostPath: string;
  readonly method?: 'POST' | 'GET';
  readonly body?: (args: unknown[]) => unknown;
  readonly map?: (response: unknown) => unknown;
  readonly trustedRenderer?: boolean;
  readonly ownerBound?: boolean;
}

export const HOST_IM_STATUS_ROUTES = {
  telegram: { desktopChannel: 'telegramBot:get-status' },
  feishu: { desktopChannel: 'feishuBot:get-state' },
  discord: { desktopChannel: 'discordBot:get-status' },
} as const;

export const HOST_BROWSER_SETTINGS_ACTIONS = {
  'get-state': 'getState', 'set-kind': 'setKind', 'set-use-real-profile': 'setUseRealProfile',
  reset: 'reset', 'get-health': 'getHealth', recover: 'recover',
  'probe-source-read': 'probeSourceRead', 'open-extension-store': 'openExtensionStore',
} as const;

export const HOST_CONTRACT_CHANNELS: readonly HostChannelDef[] = [
  ...Object.entries(HOST_BROWSER_SETTINGS_ACTIONS).map(([action, handler]) => ({
    desktopChannel: `browser-backend:${action}`,
    webPath: `browserBackend.${handler}`,
    hostPath: `/api/browser-backend/${action}`,
    trustedRenderer: true,
    body: ([payload]: unknown[]) => payload ?? {},
  })),
  {
    desktopChannel: 'local-db:task-tags:execute',
    webPath: 'localDb.taskTags.execute',
    hostPath: '/api/task-tags/execute',
    body: ([request]) => ({ request }),
  },
  {
    desktopChannel: 'local-db:conversations:search',
    webPath: 'localDb.conversations.search',
    hostPath: '/api/conversations/search',
    body: ([request]) => ({ request }),
  },
  ...(['list', 'ensure-singleton', 'upsert', 'close', 'setActive', 'reorder'] as const).map(action => ({
    desktopChannel: `local-db:right-sidebar-tabs:${action}`,
    webPath: `localDb.rightSidebarTabs.${action === 'ensure-singleton' ? 'ensureSingleton' : action}`,
    hostPath: `/api/right-sidebar-tabs/${action}`,
    body: ([payload]: unknown[]) => payload ?? {},
  })),
  { desktopChannel: 'maker:runtime-plugins', webPath: 'maker.runtimePlugins', hostPath: '/api/runtime-plugins',
    trustedRenderer: true, body: ([sessionId, value]) => ({ sessionId, value }) },
  {
    desktopChannel: 'local-db:sessions:list',
    webPath: 'localDb.sessions.list',
    hostPath: '/api/sessions/list',
    body: ([limit, status, options] = []) =>
      limit !== undefined || status !== undefined || options !== undefined
        ? { limit, status, options }
        : null,
  },
  {
    desktopChannel: 'local-db:sessions:get',
    webPath: 'localDb.sessions.get',
    hostPath: '/api/sessions/get',
    body: ([sessionId]) => ({ sessionId }),
  },
  {
    desktopChannel: 'local-db:sessions:update',
    webPath: 'localDb.sessions.update',
    hostPath: '/api/sessions/update',
    body: ([sessionId, patch]) => sessionUpdateBody(sessionId, patch),
  },
  {
    desktopChannel: 'local-db:sessions:create',
    webPath: 'localDb.sessions.create',
    hostPath: '/api/sessions/create',
    body: ([body]) => body ?? {},
  },
  {
    desktopChannel: 'local-db:sessions:interrupted-pending',
    webPath: 'localDb.sessions.interruptedPending',
    hostPath: '/api/sessions/interrupted-pending',
    body: () => null,
  },
  {
    desktopChannel: 'local-db:sessions:error-tail-pending',
    webPath: 'localDb.sessions.errorTailPending',
    hostPath: '/api/sessions/error-tail-pending',
    body: () => null,
  },
  {
    desktopChannel: 'local-db:sessions:interrupted-resume-candidates',
    webPath: 'localDb.sessions.interruptedResumeCandidates',
    hostPath: '/api/sessions/interrupted-candidates',
    body: () => null,
  },
  {
    desktopChannel: 'local-db:sessions:ack-interrupted',
    webPath: 'localDb.sessions.ackInterrupted',
    hostPath: '/api/sessions/ack-interrupted',
    body: ([id]) => ({ sessionId: id }),
  },
  {
    desktopChannel: 'notification:clear-session-attention',
    webPath: 'notification.clearSessionAttention',
    hostPath: '/api/notifications/clear-session-attention',
    body: ([sessionId, intent, expectedCompletionToken]) => ({
      sessionId,
      intent,
      ...(typeof expectedCompletionToken === 'string' && expectedCompletionToken
        ? { expectedCompletionToken }
        : {}),
    }),
  },
  {
    desktopChannel: 'notification:mark-session-unread',
    webPath: 'notification.markSessionUnread',
    hostPath: '/api/notifications/mark-session-unread',
    body: ([sessionId]) => ({ sessionId }),
  },
  {
    desktopChannel: 'notification:list-manual-unread',
    webPath: 'notification.listManualUnread',
    hostPath: '/api/notifications/list-manual-unread',
    body: () => null,
  },
  {
    desktopChannel: 'agent-island:restored-awaiting-questions',
    webPath: 'agentIsland.listRestoredAwaitingQuestions',
    hostPath: '/api/agent-island/restored-awaiting-questions',
    trustedRenderer: true,
    body: () => null,
  },
  {
    desktopChannel: 'agent-island:restored-question-cards',
    webPath: 'agentIsland.listRestoredQuestionCards',
    hostPath: '/api/agent-island/restored-question-cards',
    trustedRenderer: true,
    body: ([sessionId, options]) => ({
      sessionId,
      ...(options === undefined ? {} : { options }),
    }),
  },
  {
    desktopChannel: 'agent-island:completion-action',
    webPath: 'agentIsland.completionAction',
    hostPath: '/api/agent-island/completion-action',
    trustedRenderer: true,
    body: ([sessionId, action, token]) => ({ sessionId, action, token }),
  },
  {
    desktopChannel: 'maker:discard-provisional-session',
    webPath: 'maker.discardProvisionalSession',
    hostPath: '/api/sessions/discard',
    body: ([sessionId]) => ({ sessionId }),
  },
  {
    desktopChannel: 'maker:commit-provisional-session',
    webPath: 'maker.commitProvisionalSession',
    hostPath: '/api/sessions/commit',
    body: ([sessionId]) => ({ sessionId }),
  },
  {
    desktopChannel: 'maker:get-session-agent-switch-intent',
    webPath: 'maker.getSessionAgentSwitchIntent',
    hostPath: '/api/sessions/agent-switch-intent',
    trustedRenderer: true,
    body: ([sessionId]) => ({ sessionId }),
  },
  {
    desktopChannel: 'maker:switch-session-agent',
    webPath: 'maker.switchSessionAgent',
    hostPath: '/api/sessions/switch-agent',
    trustedRenderer: true,
    body: ([sessionId, targetAgentKind, model, providerId, effort, fastMode, options, thinking]) => ({
      sessionId,
      targetAgentKind,
      model,
      providerId,
      ...(effort !== undefined ? { effort } : {}),
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
    }),
  },
  {
    desktopChannel: 'maker:set-model',
    webPath: 'maker.setModel',
    hostPath: '/api/sessions/set-model',
    trustedRenderer: true,
    body: ([sessionId, model, providerId, revision, selection]) => ({
      sessionId,
      model,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(revision !== undefined ? { revision } : {}),
      ...(selection !== undefined ? { selection } : {}),
    }),
  },
  {
    desktopChannel: 'maker:set-effort',
    webPath: 'maker.setEffort',
    hostPath: '/api/sessions/set-effort',
    trustedRenderer: true,
    body: ([sessionId, effort, options]) => ({
      sessionId,
      effort,
      ...(options !== undefined ? { options } : {}),
    }),
    map: (response) => response ?? undefined,
  },
  {
    desktopChannel: 'maker:set-fast-mode',
    webPath: 'maker.setFastMode',
    hostPath: '/api/sessions/set-fast-mode',
    trustedRenderer: true,
    body: ([sessionId, fastMode]) => ({ sessionId, fastMode }),
    map: (response) => response ?? undefined,
  },
  {
    desktopChannel: 'maker:set-thinking-enabled',
    webPath: 'maker.setThinkingEnabled',
    hostPath: '/api/sessions/set-thinking-enabled',
    trustedRenderer: true,
    body: ([sessionId, enabled]) => ({ sessionId, enabled }),
    map: (response) => response ?? undefined,
  },
  {
    desktopChannel: 'maker:set-permission-mode',
    webPath: 'maker.setPermissionMode',
    hostPath: '/api/sessions/set-permission-mode',
    trustedRenderer: true,
    body: ([sessionId, mode]) => ({ sessionId, mode }),
    map: (response) => response ?? undefined,
  },
  {
    desktopChannel: 'maker:set-plan-mode',
    webPath: 'maker.setPlanMode',
    hostPath: '/api/sessions/set-plan-mode',
    trustedRenderer: true,
    body: ([sessionId, enabled]) => ({ sessionId, enabled }),
    map: (response) => response ?? undefined,
  },

  {
    desktopChannel: 'local-db:messages:around-client-id',
    webPath: 'localDb.messages.aroundClientId',
    hostPath: '/api/messages/around-client-id',
    trustedRenderer: true,
    body: ([sessionId, clientId, opts]) => ({
      sessionId,
      clientId,
      ...(opts !== undefined ? { opts } : {}),
    }),
  },
  {
    desktopChannel: 'local-db:messages:list',
    webPath: 'localDb.messages.list',
    hostPath: '/api/messages/list',
    body: ([sessionId, opts]) => ({
      sessionId,
      limit: (opts as { limit?: number } | undefined)?.limit,
      before: (opts as { before?: string | null } | undefined)?.before ?? null,
    }),
  },
  {
    desktopChannel: 'local-db:messages:view',
    webPath: 'localDb.messages.historyView',
    hostPath: '/api/messages/history-view',
    body: ([sessionId, opts]) => ({
      sessionId,
      before: (opts as { before?: string | null } | undefined)?.before ?? null,
      ...(opts && typeof opts === 'object' ? { opts } : {}),
    }),
  },
  {
    desktopChannel: 'local-db:messages:work-details',
    webPath: 'localDb.messages.workDetails',
    hostPath: '/api/messages/work-details',
    body: ([sessionId, ref, opts]) => ({
      sessionId,
      ref,
      after: (opts as { after?: string | null } | undefined)?.after ?? null,
    }),
  },
  {
    desktopChannel: 'local-db:messages:dismiss-error',
    webPath: 'localDb.messages.dismissError',
    hostPath: '/api/messages/dismiss-error',
    body: ([sessionId, clientId]) => ({ sessionId, clientId }),
  },
  {
    desktopChannel: 'local-db:messages:create',
    webPath: 'localDb.messages.create',
    hostPath: '/api/messages/create',
    body: ([sessionId, message]) => ({ sessionId, message }),
  },
  {
    desktopChannel: 'local-db:messages:estimatedSessionValue',
    webPath: 'localDb.messages.estimatedSessionValue',
    hostPath: '/api/messages/estimated-value',
    body: ([sessionId]) => ({ sessionId }),
  },

  ...(['list', 'detail', 'transcript'] as const).map(action => ({
    desktopChannel: `local-db:subagent-runs:${action}`,
    webPath: `localDb.subagentRuns.${action}`,
    hostPath: `/api/subagent-runs/${action}`,
    body: ([input]: unknown[]) => input ?? {},
  })),

  {
    desktopChannel: 'maker:list-active',
    webPath: 'maker.listActive',
    hostPath: '/api/runtime/sessions',
    body: ([options]) => ({ options }),
  },
  {
    desktopChannel: 'maker:list-available-agents',
    webPath: 'maker.listAvailableAgents',
    hostPath: '/api/agents',
    body: () => null,
  },
  {
    desktopChannel: 'maker:list-plugin-engines',
    webPath: 'maker.listPluginEngines',
    hostPath: '/api/plugin-engines/list',
    body: () => null,
  },
  {
    desktopChannel: 'maker:refresh-plugin-engines',
    webPath: 'maker.refreshPluginEngines',
    hostPath: '/api/plugin-engines/refresh',
    body: ([targetGhostId]) => (targetGhostId !== undefined ? { targetGhostId } : {}),
  },
  {
    desktopChannel: 'maker:get-plugin-engine-usage',
    webPath: 'maker.getPluginEngineUsage',
    hostPath: '/api/plugin-engines/usage',
    body: ([key, task]) => ({ key, ...(task !== undefined ? { task } : {}) }),
  },
  {
    desktopChannel: 'maker:set-plugin-engine-remote-use',
    webPath: 'maker.setPluginEngineRemoteUse',
    hostPath: '/api/plugin-engines/set-remote-use',
    trustedRenderer: true,
    body: ([input]) => ({ input }),
  },
  {
    desktopChannel: 'maker:set-plugin-engine-prefs',
    webPath: 'maker.setPluginEnginePrefs',
    hostPath: '/api/plugin-engines/set-prefs',
    trustedRenderer: true,
    body: ([input]) => ({ input }),
  },
  {
    desktopChannel: 'maker:provider:list',
    webPath: 'maker.listProviders',
    hostPath: '/api/providers',
    body: () => null,
  },
  {
    desktopChannel: 'maker:auth:get-state',
    webPath: 'maker.auth.getState',
    hostPath: '/api/agents/auth-state',
    body: ([agentKind]) => ({ agentKind }),
  },
  {
    desktopChannel: 'maker:agent:status',
    webPath: 'maker.agent.getStatus',
    hostPath: '/api/agents/status',
    body: ([agentKind, options]) => (options && typeof options === 'object' && (options as { binaryOnly?: unknown }).binaryOnly === true
      ? { agentKind, binaryOnly: true } : { agentKind }),
  },
  {
    desktopChannel: 'maker:auth:trigger-login',
    webPath: 'maker.auth.triggerLogin',
    hostPath: '/api/agents/login',
    body: ([agentKind, options]) => ({ agentKind, options }),
  },
  {
    desktopChannel: 'maker:auth:cancel-login',
    webPath: 'maker.auth.cancelLogin',
    hostPath: '/api/agents/cancel-login',
    body: ([agentKind, options]) => ({ agentKind, options }),
  },
  {
    desktopChannel: 'maker:auth:logout',
    webPath: 'maker.auth.logout',
    hostPath: '/api/agents/logout',
    body: ([agentKind, ownerScope]) => ({ agentKind, ownerScope }),
  },
  {
    desktopChannel: 'maker:get-capabilities',
    webPath: 'maker.getCapabilities',
    hostPath: '/api/capabilities',
    body: ([agentKind]) => ({ agentKind }),
    map: (response) => {
      const result = response as { capabilities?: Record<string, unknown> } | null;
      return result?.capabilities ? { ...result.capabilities, ...result } : response;
    },
  },
  {
    desktopChannel: 'maker:list-agent-commands',
    webPath: 'maker.listAgentCommands',
    hostPath: '/api/agent-commands',
    body: ([agentKind, params]) => ({
      agentKind,
      sessionId: (params as { sessionId?: string } | undefined)?.sessionId,
    }),
  },
  {
    desktopChannel: 'maker:list-agent-skills',
    webPath: 'maker.listAgentSkills',
    hostPath: '/api/agent-skills',
    body: ([agentKind, params]) => ({
      agentKind,
      workingDir: (params as { workingDir?: string } | undefined)?.workingDir,
      sessionId: (params as { sessionId?: string } | undefined)?.sessionId,
      forceReload: (params as { forceReload?: boolean } | undefined)?.forceReload === true,
    }),
  },
  {
    desktopChannel: 'maker:turn-change-sets:list',
    webPath: 'maker.listTurnChangeSets',
    hostPath: '/api/turn-change-sets/list',
    body: ([sessionId]) => ({ sessionId }),
  },

  {
    desktopChannel: 'maker:input:get-projection',
    webPath: 'maker.input.getProjection',
    hostPath: '/api/input/projection',
    body: ([sessionId]) => ({ sessionId }),
  },
  {
    desktopChannel: 'maker:input:enqueue',
    webPath: 'maker.input.enqueue',
    hostPath: '/api/input/enqueue',
    body: ([sessionId, item, options]) => ({ sessionId, item, ...(options === undefined ? {} : { options }) }),
  },
  {
    desktopChannel: 'maker:input:stop',
    webPath: 'maker.input.stop',
    hostPath: '/api/input/stop',
    body: ([sessionId]) => ({ sessionId }),
  },
  {
    desktopChannel: 'maker:input:steer',
    webPath: 'maker.input.steer',
    hostPath: '/api/input/steer',
    body: ([sessionId, item, options]) => ({ sessionId, item, ...(options === undefined ? {} : { options }) }),
    map: (response) => {
      const result = response as { ok?: boolean; projection?: unknown } | null;
      return result?.projection ?? (result?.ok === true);
    },
  },
  {
    desktopChannel: 'maker:input:resume',
    webPath: 'maker.input.resume',
    hostPath: '/api/input/resume',
    body: ([sessionId, options]) => ({ sessionId, ...(options === undefined ? {} : { options }) }),
  },
  {
    desktopChannel: 'maker:input:remove',
    webPath: 'maker.input.remove',
    hostPath: '/api/input/remove',
    body: ([sessionId, clientId, options]) => ({ sessionId, clientId, ...(options === undefined ? {} : { options }) }),
  },
  {
    desktopChannel: 'maker:input:set-hold',
    webPath: 'maker.input.setHold',
    hostPath: '/api/input/set-hold',
    body: ([sessionId, clientId, options]) => ({ sessionId, clientId, ...(options === undefined ? {} : { options }) }),
  },
  {
    desktopChannel: 'maker:input:retry-last-error',
    webPath: 'maker.input.retryLastError',
    hostPath: '/api/input/retry-last-error',
    body: ([sessionId, opts]) => {
      const confirmedRecoveryClientId =
        opts && typeof opts === 'object' && 'confirmedRecoveryClientId' in opts
        && typeof opts.confirmedRecoveryClientId === 'string' && opts.confirmedRecoveryClientId.trim().length > 0
          ? opts.confirmedRecoveryClientId.trim()
          : undefined;
      const ownerConfirmed = Boolean(
        opts && typeof opts === 'object' && 'ownerConfirmed' in opts && opts.ownerConfirmed === true
        && confirmedRecoveryClientId,
      );
      return {
        sessionId,
        ...(ownerConfirmed ? { ownerConfirmed: true, confirmedRecoveryClientId } : {}),
        ...tailRecoveryGuardBody(opts),
      };
    },
  },
  {
    desktopChannel: 'maker:input:clear-error',
    webPath: 'maker.input.clearError',
    hostPath: '/api/input/clear-error',
    body: ([sessionId, opts]) => ({ sessionId, ...tailRecoveryGuardBody(opts) }),
  },

  {
    desktopChannel: 'maker:get-pending-interactions',
    webPath: 'maker.getPendingInteractions',
    hostPath: '/api/interactions/pending',
    body: ([sessionId]) => ({ sessionId }),
  },
  {
    desktopChannel: 'maker:resolve-interaction',
    webPath: 'maker.resolveInteraction',
    hostPath: '/api/interactions/respond',
    body: ([requestId, decision]) => ({ requestId, decision }),
    map: (response) => ({ accepted: (response as { accepted?: boolean } | null)?.accepted === true }),
  },

  {
    desktopChannel: 'maker:usage:model-pricing',
    webPath: 'maker.usage.getModelPricing',
    hostPath: '/api/usage/model-pricing',
    body: () => null,
  },
  {
    desktopChannel: 'maker:usage:model-pricing-v2',
    webPath: 'maker.usage.getModelPricingV2',
    hostPath: '/api/usage/model-pricing',
    body: () => null,
  },
  {
    desktopChannel: 'maker:usage:reference-model-pricing',
    webPath: 'maker.usage.getReferenceModelPricing',
    hostPath: '/api/usage/reference-model-pricing',
    body: () => null,
  },
  {
    desktopChannel: 'model-access:get-status',
    webPath: 'modelAccess.getStatus',
    hostPath: '/api/model-access',
    body: () => null,
  },
  {
    desktopChannel: 'model-access:retry',
    webPath: 'modelAccess.retry',
    hostPath: '/api/model-access/retry',
    body: () => null,
  },
  {
    desktopChannel: 'maker:codex-runtime-route:get',
    webPath: 'maker.codexRuntimeRouteGet',
    hostPath: '/api/agents/codex-runtime-route',
    body: () => null,
  },

  { desktopChannel: 'sidebar-settings:get-project-auto-icon', webPath: 'localDb.projectAliases.autoIcon', hostPath: '/api/project-info/auto-icon', body: ([input]) => input ?? {} },
  { desktopChannel: 'sidebar-settings:get-project-icon-image', webPath: 'localDb.projectAliases.iconImage', hostPath: '/api/project-info/image', body: ([input]) => input ?? {} },
  { desktopChannel: 'sidebar-settings:get-project-aliases', webPath: 'localDb.projectAliases.snapshot', hostPath: '/api/project-info/get', body: ([input]) => input ?? null },
  { desktopChannel: 'sidebar-settings:set-project-info', webPath: 'localDb.projectAliases.updateInfo', hostPath: '/api/project-info/set', body: ([input]) => input ?? {}, trustedRenderer: true },
  {
    desktopChannel: 'local-db:project-aliases:list',
    webPath: 'localDb.projectAliases.list',
    hostPath: '/api/project-aliases/list',
    body: () => null,
  },
  {
    desktopChannel: 'local-db:project-aliases:set',
    webPath: 'localDb.projectAliases.set',
    hostPath: '/api/project-aliases/set',
    body: ([input]) => input ?? {},
  },
  {
    desktopChannel: 'local-db:project-aliases:delete',
    webPath: 'localDb.projectAliases.delete',
    hostPath: '/api/project-aliases/delete',
    body: ([projectKey]) => (typeof projectKey === 'string' ? { projectKey } : projectKey ?? {}),
  },
  {
    desktopChannel: 'local-db:recent-workdirs:list',
    webPath: 'localDb.recentWorkdirs.list',
    hostPath: '/api/recent-workdirs/list',
    body: () => null,
  },

  {
    desktopChannel: 'appearance-settings:set-patch',
    webPath: 'appearanceSettings.setPatch',
    hostPath: '/api/settings/appearance/set',
    body: ([patch]) => ({ patch: patch ?? {} }),
  },
  {
    desktopChannel: 'appearance-settings:reset',
    webPath: 'appearanceSettings.reset',
    hostPath: '/api/settings/appearance/reset',
    body: () => ({}),
  },
  {
    desktopChannel: 'layout:set',
    webPath: 'layout.set',
    hostPath: '/api/settings/layout/set',
    body: ([layout]) => ({ layout: layout ?? {} }),
    map: (response) => ({ layout: response, persisted: true }),
  },
  {
    desktopChannel: 'layout:reset',
    webPath: 'layout.reset',
    hostPath: '/api/settings/layout/reset',
    body: () => ({}),
    map: (response) => ({ layout: response, persisted: true }),
  },

  {
    desktopChannel: 'auth:logout',
    webPath: 'auth.logout',
    hostPath: '/api/auth/logout',
    body: () => ({}),
  },
  {
    desktopChannel: 'auth:refresh',
    webPath: 'auth.refresh',
    hostPath: '/api/auth/refresh',
    body: () => ({}),
    map: (response) => {
      const state = response as { isAuthenticated?: boolean; authenticated?: boolean } | null;
      return (state?.isAuthenticated ?? state?.authenticated) === true;
    },
  },
  {
    desktopChannel: 'auth:get-state',
    webPath: 'auth.getState',
    hostPath: '/api/auth/state',
    body: () => ({}),
  },
  {
    desktopChannel: 'auth:accounts:list',
    webPath: 'auth.accounts.list',
    hostPath: '/api/auth/accounts/list',
    body: () => ({}),
    trustedRenderer: true,
  },
  {
    desktopChannel: 'auth:accounts:sync',
    webPath: 'auth.accounts.sync',
    hostPath: '/api/auth/accounts/sync',
    body: () => ({}),
    trustedRenderer: true,
  },
  {
    desktopChannel: 'auth:accounts:switch',
    webPath: 'auth.accounts.switch',
    hostPath: '/api/auth/accounts/switch',
    body: ([accountKey, options]) => ({
      accountKey,
      ...((options as { interruptConfirmed?: unknown } | null | undefined)?.interruptConfirmed === true
        ? { interruptConfirmed: true }
        : {}),
    }),
    map: () => undefined,
    trustedRenderer: true,
  },
  {
    desktopChannel: 'auth:accounts:begin-add',
    webPath: 'auth.accounts.beginAdd',
    hostPath: '/api/auth/accounts/add/begin',
    body: () => ({}),
    trustedRenderer: true,
  },
  {
    desktopChannel: 'auth:accounts:cancel-add',
    webPath: 'auth.accounts.cancelAdd',
    hostPath: '/api/auth/accounts/add/cancel',
    body: () => ({}),
    map: () => undefined,
    trustedRenderer: true,
  },
  {
    desktopChannel: 'auth:dispatch-login-action',
    webPath: 'auth.dispatchLoginAction',
    hostPath: '/api/auth/accounts/add/action',
    body: ([action]) => ({ action }),
    trustedRenderer: true,
  },
  {
    desktopChannel: 'auth:get-login-state',
    webPath: 'auth.getLoginState',
    hostPath: '/api/auth/accounts/add/state',
    body: () => ({}),
    trustedRenderer: true,
  },
  {
    desktopChannel: 'auth:get-captcha-challenge-url',
    webPath: 'auth.getCaptchaChallengeUrl',
    hostPath: '/api/auth/accounts/add/captcha-url',
    body: () => ({}),
    trustedRenderer: true,
  },

  {
    desktopChannel: 'model-groups:get',
    webPath: 'modelGroups.get',
    hostPath: '/api/model-groups/get',
    body: ([options]) => options ?? {},
  },
  {
    desktopChannel: 'model-groups:set',
    webPath: 'modelGroups.set',
    hostPath: '/api/model-groups/set',
    body: ([config]) => ({ config }),
  },
  {
    desktopChannel: 'model-groups:resolve',
    webPath: 'modelGroups.resolve',
    hostPath: '/api/model-groups/resolve',
    body: ([request]) => request ?? {},
  },
  {
    desktopChannel: 'model-groups:commit',
    webPath: 'modelGroups.commit',
    hostPath: '/api/model-groups/commit',
    body: ([decisionId]) => ({ decisionId }),
  },
  {
    desktopChannel: 'model-groups:bind-session',
    webPath: 'modelGroups.bindSession',
    hostPath: '/api/model-groups/bind-session',
    body: ([request]) => request ?? {},
  },
  {
    desktopChannel: 'model-groups:unbind-session',
    webPath: 'modelGroups.unbindSession',
    hostPath: '/api/model-groups/unbind-session',
    body: ([request]) => request ?? {},
  },
  {
    desktopChannel: 'model-groups:get-session-binding',
    webPath: 'modelGroups.getSessionBinding',
    hostPath: '/api/model-groups/get-session-binding',
    body: ([request]) => request ?? {},
  },
  {
    desktopChannel: 'model-groups:switch-offer',
    webPath: 'modelGroups.switchOffer',
    hostPath: '/api/model-groups/switch-offer',
    body: ([request]) => (typeof request === 'string' ? { sessionId: request } : request ?? {}),
  },
  {
    desktopChannel: 'model-groups:decisions',
    webPath: 'modelGroups.decisions',
    hostPath: '/api/model-groups/decisions',
    body: () => ({}),
  },

  {
    desktopChannel: 'model-groups:alignment-plan',
    webPath: 'modelGroups.alignmentPlan',
    hostPath: '/api/model-groups/alignment-plan',
    body: ([request]) => request ?? {},
    trustedRenderer: true,
    ownerBound: true,
  },
  {
    desktopChannel: 'model-groups:alignment-apply',
    webPath: 'modelGroups.alignmentApply',
    hostPath: '/api/model-groups/alignment-apply',
    body: ([request]) => request ?? {},
    trustedRenderer: true,
    ownerBound: true,
  },
  {
    desktopChannel: 'model-groups:alignment-undo',
    webPath: 'modelGroups.alignmentUndo',
    hostPath: '/api/model-groups/alignment-undo',
    body: ([request]) => request ?? {},
    trustedRenderer: true,
    ownerBound: true,
  },
  {
    desktopChannel: 'model-groups:alignment-pending',
    webPath: 'modelGroups.alignmentPending',
    hostPath: '/api/model-groups/alignment-pending',
    body: ([request]) => request ?? {},
    trustedRenderer: true,
    ownerBound: true,
  },

  {
    desktopChannel: 'plugin-market:list-installed',
    webPath: 'pluginMarket.listInstalled',
    hostPath: '/api/plugins/list',
    body: () => null,
  },
  {
    desktopChannel: 'ghosts:list',
    webPath: 'ghosts.listSync',
    hostPath: '/api/ghosts',
    body: () => null,
  },
  {
    desktopChannel: 'ghosts:composer-list',
    webPath: 'ghosts.composerList',
    hostPath: '/api/ghosts/composer-list',
    body: ([workingDir]) => ({ workingDir }),
    trustedRenderer: true,
    ownerBound: true,
  },
  {
    desktopChannel: 'ghosts:runtime-states',
    webPath: 'ghosts.runtimeStates',
    hostPath: '/api/ghosts/runtime-states',
    body: () => null,
  },
  {
    desktopChannel: 'ghosts:card:get',
    webPath: 'ghosts.getCard',
    hostPath: '/api/ghosts/card',
    body: ([callId]) => ({ callId }),
  },
  {
    desktopChannel: 'ghosts:card:list-by-session',
    webPath: 'ghosts.listCardsBySession',
    hostPath: '/api/ghosts/cards',
    body: ([sessionId]) => ({ sessionId }),
  },
  {
    desktopChannel: 'ghosts:set-enabled',
    webPath: 'ghosts.setEnabled',
    hostPath: '/api/ghosts/set-enabled',
    body: ([id, enabled, expectedInstalledApproval]) => ({ id, enabled, expectedInstalledApproval }),
  },
  {
    desktopChannel: 'ghosts:confirm:resolve',
    webPath: 'ghosts.resolveConfirm',
    hostPath: '/api/ghosts/confirm/resolve',
    body: ([requestId, confirmed]) => requestId && typeof requestId === 'object' ? requestId : ({ requestId, confirmed }),
  },
  {
    desktopChannel: 'ghosts:install-consent:resolve',
    webPath: 'ghosts.resolveInstallConsent',
    hostPath: '/api/ghosts/install-consent/resolve',
    body: ([requestId, confirmed]) => requestId && typeof requestId === 'object' ? requestId : ({ requestId, confirmed }),
  },
  {
    desktopChannel: 'update-relaunch:blocking-activity',
    webPath: 'updateRelaunch.blockingActivity',
    hostPath: '/api/relaunch/blocking-activity',
    body: ([opts]) => (
      opts && typeof opts === 'object' && !Array.isArray(opts) && (opts as { silent?: unknown }).silent === true
        ? { silent: true }
        : {}
    ),
    map: (response) => (response as { busy?: unknown } | null)?.busy !== false,
    trustedRenderer: true,
  },
  {
    desktopChannel: 'update-relaunch:blocking-summary',
    webPath: 'updateRelaunch.blockingSummary',
    hostPath: '/api/relaunch/blocking-summary',
    body: () => ({}),
    trustedRenderer: true,
  },
];

export const HOST_PROJECT_SEARCH = {
  start: { desktopChannel: 'maker:search:start', path: '/api/project-search/start' },
  cancel: { desktopChannel: 'maker:search:cancel', path: '/api/project-search/cancel' },
} as const;

export const HOST_TERMINAL_SHELL_READS = {
  list: { desktopChannel: 'terminal:list-available-shells', hostPath: '/api/terminal/list-available-shells' },
  preference: { desktopChannel: 'terminal:get-default-shell-pref', hostPath: '/api/terminal/get-default-shell-pref' },
} as const;

export function createHostChannelHandlers(
  request: (path: string, body: unknown, method: 'POST' | 'GET') => Promise<unknown>,
): Record<string, (args?: unknown[]) => Promise<unknown>> {
  return Object.fromEntries(HOST_CONTRACT_CHANNELS.filter(def => !def.trustedRenderer).map(def => [
    def.webPath,
    async (args: unknown[] = []) => {
      const response = await request(def.hostPath, def.body?.(args) ?? null, def.method ?? 'POST');
      return def.map ? def.map(response) : response;
    },
  ]));
}

export function unsupportedHostChannel(path: string): Error & { code: string } {
  return Object.assign(new Error(`HOST_CHANNEL_UNSUPPORTED: ${path}`), {
    code: 'HOST_CHANNEL_UNSUPPORTED',
  });
}

export const HOST_MIGRATION_PROGRESS = {
  desktopChannel: 'local-db:migration:startup-progress',
  path: '/control/startup/migration',
  bind: '/control/startup/migration/bind',
  header: 'x-cindy-migration-binding',
  challenge: 'x-cindy-migration-document',
} as const;

export const HOST_WORKSPACE_MIGRATION_PROGRESS = {
  desktopChannel: 'local-db:bots:workspace-migration:startup-progress',
  path: '/control/startup/workspace-migration',
  bind: '/control/startup/workspace-migration/bind',
  header: 'x-cindy-workspace-migration-binding',
  challenge: 'x-cindy-workspace-migration-document',
} as const;

export const HOST_DB_SLIMMING_STARTUP_PROGRESS = {
  desktopChannel: 'local-db:maintenance:startup-progress',
  path: '/control/startup/db-slimming',
  bind: '/control/startup/db-slimming/bind',
  cancel: '/control/startup/db-slimming/cancel',
  header: 'x-cindy-db-slimming-binding',
  challenge: 'x-cindy-db-slimming-document',
} as const;
