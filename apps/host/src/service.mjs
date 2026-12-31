import { routeHostTerminal } from './ipc-bindings/terminal.ts';
import { holdError, runHostRequest } from './agent/profile-hold.ts';
import { clientErrorMessage } from './client-error.mjs';
import { HOST_BROWSER_SETTINGS_ACTIONS } from '@cindy/maker-shared/host-channel-contract';
import { readScopedHostSession } from './session-read-scope.ts';
import { webRoster } from './plugins/web-roster.ts';
import { getDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.ts';
import { isDeviceInputSource, stampLocalRendererInput } from '../../desktop/src/main/maker-ipc/mobileClientPromptNote.ts';
import { assertPluginInstallAlwaysAllowDecisionOrigin } from '../../desktop/src/main/maker-ipc/interactionResolveOrigin.ts';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.ts';

export const HOST_PATHS_ALLOWED_WHILE_HELD = Object.freeze({
  read: Object.freeze([
    '/api/me', '/api/auth/state', '/api/profile', '/api/runtime/sessions', '/api/conversations/search',
    '/api/sessions/list', '/api/sessions/get', '/api/sessions/messages', '/api/sessions/agent-switch-intent',
    '/api/sessions/interrupted-pending', '/api/sessions/error-tail-pending', '/api/sessions/interrupted-candidates',
    '/api/messages/list', '/api/messages/around-client-id', '/api/messages/history-view', '/api/messages/work-details', '/api/messages/estimated-value',
    '/api/turn-change-sets/list', '/api/project-info/get', '/api/project-info/image', '/api/project-aliases/list',
    '/api/recent-workdirs/list', '/api/ghosts', '/api/ghosts/runtime-states', '/api/ghosts/card', '/api/ghosts/cards',
    '/api/plugins/list', '/api/providers', '/api/agents', '/api/agents/auth-state', '/api/agents/status',
    '/api/plugin-engines/list', '/api/plugin-engines/usage',
    '/api/agents/codex-runtime-route', '/api/model-access', '/api/usage/model-pricing', '/api/usage/reference-model-pricing',
    '/api/interactions/pending', '/api/input/projection', '/api/agent-commands', '/api/agent-skills', '/api/capabilities',
    '/api/right-sidebar-tabs/list', '/api/bots/list', '/api/bots/get',
    '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
    '/api/model-groups/get', '/api/model-groups/resolve', '/api/model-groups/get-session-binding',
    '/api/model-groups/switch-offer', '/api/model-groups/decisions', '/api/model-groups/settings-read',
  ]),
  trustedRead: Object.freeze([
    '/api/relaunch/blocking-activity', '/api/relaunch/blocking-summary', '/api/relaunch/status',
    '/api/browser-backend/get-state',
    '/api/ghosts/mirrors', '/api/ghosts/composer-list',
    '/api/terminal/list', '/api/terminal/read',
    '/api/agent-island/restored-awaiting-questions',
    '/api/agent-island/restored-question-cards',
  ]),
  desktopControl: Object.freeze([
    '/api/plugin-engines/refresh',
    '/api/notifications/clear-session-attention',
    '/api/notifications/mark-session-unread',
    '/api/notifications/list-manual-unread',
  ]),
  trustedStop: Object.freeze(['/api/terminal/stop', '/api/terminal/dispose', '/api/terminal/shutdown']),
  stop: Object.freeze(['/api/input/stop']),
  answer: Object.freeze(['/api/interactions/respond', '/api/ghosts/confirm/resolve', '/api/ghosts/install-consent/resolve']),
  renew: Object.freeze(['/api/auth/refresh']),
});
const READ_DURING_OWNER_DRAIN = new Set([...HOST_PATHS_ALLOWED_WHILE_HELD.read, ...HOST_PATHS_ALLOWED_WHILE_HELD.trustedRead]);
const ALLOWED_WHILE_HELD = new Set(Object.values(HOST_PATHS_ALLOWED_WHILE_HELD).flat());

function inputOptions({ item, options }, context) {
  if (context.trustedNativeClient !== true || getDeviceLinkInvokeContext() || !isDeviceInputSource(item)
    || item?.fromMobileClient || item?.silent || item?.directSessionRecovery || item?.originalSyntheticTrigger !== undefined) {
    return options;
  }
  return stampLocalRendererInput(options);
}

export function createHostService(deps) {
  const invoke = createServiceInvoke(deps);
  return (...request) => runHostRequest(() => invoke(...request));
}

function createServiceInvoke(deps) {
  return async function invoke(pathname, body = {}, context = {}) {
    const url = { pathname };
    const held = deps.profileHold?.();

    if (pathname.startsWith('/api/auth/accounts/')) {
      if (!context.trustedNativeClient) {
        return { status: 403, body: { error: 'PERMISSION_DENIED' } };
      }
      if (!deps.authAccounts) {
        return { status: 404, body: { error: 'not_found' } };
      }
      const isReadOrCancel = pathname === '/api/auth/accounts/list'
        || pathname === '/api/auth/accounts/add/state'
        || pathname === '/api/auth/accounts/add/captcha-url'
        || pathname === '/api/auth/accounts/add/cancel';
      if (held && !isReadOrCancel) {
        return { status: 409, body: { error: held?.reason === 'HOST_OWNER_WRITE_DRAINING' ? held.reason : 'HOST_PROFILE_IN_USE_BY_DESKTOP' } };
      }
      try {
        if (pathname === '/api/auth/accounts/list') {
          return { status: 200, body: await deps.authAccounts.list() };
        }
        if (pathname === '/api/auth/accounts/sync') {
          return { status: 200, body: await deps.authAccounts.sync() };
        }
        if (pathname === '/api/auth/accounts/switch') {
          return { status: 200, body: await deps.authAccounts.switchAccount({
            accountKey: body?.accountKey,
            interruptConfirmed: body?.interruptConfirmed === true,
          }) };
        }
        if (pathname === '/api/auth/accounts/add/begin') {
          return { status: 200, body: await deps.authAccounts.beginAdd() };
        }
        if (pathname === '/api/auth/accounts/add/action') {
          return { status: 200, body: await deps.authAccounts.dispatchLoginAction(body?.action) };
        }
        if (pathname === '/api/auth/accounts/add/state') {
          return { status: 200, body: await deps.authAccounts.getLoginState() };
        }
        if (pathname === '/api/auth/accounts/add/captcha-url') {
          return { status: 200, body: await deps.authAccounts.getCaptchaChallengeUrl() };
        }
        if (pathname === '/api/auth/accounts/add/cancel') {
          return { status: 200, body: await deps.authAccounts.cancelAdd() };
        }
        return { status: 404, body: { error: 'not_found' } };
      } catch (error) {
        const rawCode = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : null;
        const code = rawCode && /^[A-Z0-9_]{2,64}$/.test(rawCode) ? rawCode : 'AUTH_REQUEST_FAILED';
        const status = error && typeof error === 'object' && typeof error.statusCode === 'number'
          && error.statusCode >= 400 && error.statusCode < 600
          ? error.statusCode
          : 409;
        return { status, body: { error: code } };
      }
    }

    const allowed = held?.reason === 'HOST_OWNER_WRITE_DRAINING' ? READ_DURING_OWNER_DRAIN : ALLOWED_WHILE_HELD;
    if (held && !allowed.has(pathname)) throw holdError(held);
    const cancellingConfirmation = body?.cancel === true && body?.confirmed === undefined;
    if (held && pathname === '/api/ghosts/install-consent/resolve' && body?.confirmed !== false && !cancellingConfirmation)
      throw holdError(held);

    if (
      pathname === '/api/relaunch/blocking-activity'
      || pathname === '/api/relaunch/blocking-summary'
      || pathname === '/api/relaunch/status'
    ) {
      if (!context.trustedNativeClient) {
        throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
      }
      if (!deps.relaunchActivity) {
        throwIpcError('PRECONDITION_FAILED', 'Relaunch activity service is unavailable');
      }
      if (pathname === '/api/relaunch/blocking-activity') {
        return {
          status: 200,
          body: await deps.relaunchActivity.blockingActivity({
            silent: body?.silent === true,
            excludeTurns: body?.excludeTurns === true,
          }),
        };
      }
      if (pathname === '/api/relaunch/blocking-summary') {
        return { status: 200, body: await deps.relaunchActivity.blockingSummary() };
      }
      return { status: 200, body: await deps.relaunchActivity.status() };
    }

    for (const [action, handler] of Object.entries(HOST_BROWSER_SETTINGS_ACTIONS)) {
      if (pathname === `/api/browser-backend/${action}`) {
        if (!context || context.trustedNativeClient !== true) {
          throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
        }
        return { status: 200, body: await deps.browserBackend(handler, body) };
      }
    }

    for (const action of ['list', 'ensure-singleton', 'upsert', 'close', 'setActive', 'reorder']) {
      if (url.pathname === `/api/right-sidebar-tabs/${action}`)
        return { status: 200, body: action === 'close'
          ? await deps.rightSidebarTabs[action](body, context)
          : await deps.rightSidebarTabs[action](body) };
    }
    if (pathname === '/api/project-search/start' || pathname === '/api/project-search/cancel') {
      if (!context.trustedNativeClient) return { status: 403, body: { error: 'PERMISSION_DENIED' } };
      return { status: 200, body: await deps.projectSearch.invoke(pathname.slice('/api/project-search/'.length), body) };
    }
    if (pathname.startsWith('/api/terminal/')) {
      return routeHostTerminal({ pathname, body, trustedNativeClient: context.trustedNativeClient === true,
        held: Boolean(held), service: deps.windowTerminal });
    }
    if (url.pathname === '/api/task-tags/execute') {
        return { status: 200, body: await deps.executeTaskTags(body.request) };
    }
    if (url.pathname === '/api/conversations/search') {
        return { status: 200, body: await deps.searchConversations(body.request) };
    }

    if (url.pathname === '/api/runtime/sessions') {
        return { status: 200, body: await deps.listRunningSessions(body.options) };
    }
    if (url.pathname === '/api/profile') {
        return { status: 200, body: await deps.profile() };
    }
    if (url.pathname === '/api/settings/appearance/set') {
        return { status: 200, body: await deps.settings.setAppearance(body.patch ?? body) };
    }
    if (url.pathname === '/api/settings/appearance/reset') {
        return { status: 200, body: await deps.settings.resetAppearance() };
    }
    if (url.pathname === '/api/settings/layout/set') {
        return { status: 200, body: await deps.settings.setLayout(body.layout ?? body) };
    }
    if (url.pathname === '/api/settings/layout/reset') {
        return { status: 200, body: await deps.settings.resetLayout() };
    }
    if (url.pathname === '/api/settings/sidebar/set') {
        return { status: 200, body: await deps.settings.setSidebar(body.value ?? body) };
    }
    if (url.pathname === '/api/settings/shortcuts/set') {
        return { status: 200, body: await deps.settings.setShortcuts(body.overrides ?? body ?? {}) };
    }
    if (url.pathname === '/api/me') {
        return { status: 200, body: await deps.me() };
    }
    if (url.pathname === '/api/auth/state') {
        return { status: 200, body: await (deps.getAuthState ? deps.getAuthState() : deps.me()) };
    }
    if (url.pathname === '/api/auth/refresh') {
        return { status: 200, body: await (deps.refreshAuth ? deps.refreshAuth() : { ok: true }) };
    }
    if (url.pathname === '/api/sessions/list') {
        return { status: 200, body: await deps.listSessions(body) };
    }
    if (pathname === '/api/runtime-plugins') {
      if (!context.trustedNativeClient) throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
      return { status: 200, body: await deps.runtimePluginSettings(body.sessionId, body.value) };
    }
    if (url.pathname === '/api/project-info/auto-icon') return { status: 200, body: await deps.resolveAutomaticProjectIcon(body) };
    if (url.pathname === '/api/project-info/image') return { status: 200, body: await deps.readProjectIconImage(body) };
    if (url.pathname === '/api/project-info/get') return { status: 200, body: await deps.readProjectInfo(body?.previewName) };
    if (pathname === '/api/project-info/desktop-set') {
      if (!context.caller?.startsWith('local-api:') || typeof body?.requestId !== 'string' || !body.requestId)
        return { status: 403, body: { error: 'desktop_project_request_required' } };
      return { status: 200, body: await deps.updateProjectInfo(body.input, { desktopRequest: body.requestId }) };
    }
    if (pathname === '/api/project-info/set') {
      return { status: 200, body: await deps.updateProjectInfo(body, { legacyDesktop: context.caller?.startsWith('local-api:') }) };
    }
    if (url.pathname === '/api/project-aliases/list') {
        return { status: 200, body: await deps.listProjectAliases() };
    }
    if (url.pathname === '/api/project-aliases/set') {
        return { status: 200, body: await deps.setProjectAlias(body) };
    }
    if (url.pathname === '/api/project-aliases/delete') {
        return { status: 200, body: await deps.deleteProjectAlias(body) };
    }
    if (url.pathname === '/api/recent-workdirs/list') {
        return { status: 200, body: await deps.listRecentWorkdirs() };
    }
    if (url.pathname === '/api/sessions/create') {
        if (deps.sshTaskPort && context.runSshTask && body?.remoteHostId) {
          return context.runSshTask(201, check => deps.sshTaskPort.create(body, check));
        }
        return { status: 201, body: await deps.createSession(body) };
    }
    if (url.pathname === '/api/sessions/update') {
        const { deleteTarget, remoteTitle } = body;
        const options = deleteTarget === undefined && remoteTitle === undefined ? undefined
          : { ...(deleteTarget !== undefined && { deleteTarget }), ...(remoteTitle !== undefined && { remoteTitle }) };
        return { status: 200, body: await deps.updateSession(String(body.sessionId ?? ''), body.patch ?? {}, options) };
    }
    if (url.pathname === '/api/sessions/set-effort') {
      const result = body.options !== undefined
        ? await deps.setSessionEffort(body.sessionId, body.effort, body.options)
        : await deps.setSessionEffort(body.sessionId, body.effort);
      return { status: 200, body: result ?? null };
    }
    if (url.pathname === '/api/sessions/set-fast-mode') {
      return { status: 200, body: (await deps.setSessionFastMode(body.sessionId, body.fastMode)) ?? null };
    }
    if (url.pathname === '/api/sessions/set-thinking-enabled') {
      return { status: 200, body: (await deps.setSessionThinkingEnabled(body.sessionId, body.enabled)) ?? null };
    }
    if (url.pathname === '/api/sessions/set-permission-mode') {
      return { status: 200, body: (await deps.setSessionPermissionMode(body.sessionId, body.mode)) ?? null };
    }
    if (url.pathname === '/api/sessions/set-plan-mode') {
      return { status: 200, body: (await deps.setSessionPlanMode(body.sessionId, body.enabled)) ?? null };
    }
    if (url.pathname === '/api/sessions/set-model') {
      return { status: 200, body: await deps.setSessionModel(String(body.sessionId ?? ''), body.model, body.providerId, body.revision, body.selection) };
    }
    if (url.pathname === '/api/sessions/switch-agent') {
        return { status: 200, body: await deps.switchSessionAgent(String(body.sessionId ?? ''), String(body.targetAgentKind ?? ''), String(body.model ?? ''), body.providerId ?? null, body.effort, body.fastMode, body.options, body.thinking) };
    }
    if (url.pathname === '/api/sessions/agent-switch-intent') {
        return { status: 200, body: await deps.getSessionAgentSwitchIntent(String(body.sessionId ?? '')) };
    }
    if (url.pathname === '/api/sessions/auto-title') {
        return { status: 200, body: await deps.autoTitle(body) };
    }
    if (url.pathname === '/api/sessions/delete') {
        return { status: 200, body: await deps.deleteSession(String(body.sessionId ?? '')) };
    }
    if (url.pathname === '/api/bots/list') {
        return { status: 200, body: await deps.bots.list(body) };
    }
    if (url.pathname === '/api/bots/get') {
        return { status: 200, body: await deps.bots.get(body?.botId) };
    }
    if (url.pathname === '/api/sessions/get') {
        return readScopedHostSession(deps, body, context.trustedNativeClient);
    }
    if (url.pathname === '/api/sessions/discard') {
        return { status: 200, body: await deps.discardProvisionalSession(String(body.sessionId ?? '')) };
    }
    if (url.pathname === '/api/sessions/interrupted-pending') {
        return { status: 200, body: await deps.interruptedPending() };
    }
    if (url.pathname === '/api/sessions/error-tail-pending') {
        return { status: 200, body: await deps.errorTailPending() };
    }
    if (url.pathname === '/api/sessions/interrupted-candidates') {
        return { status: 200, body: await deps.interruptedCandidates() };
    }
    if (url.pathname === '/api/sessions/commit') {
        return { status: 200, body: await deps.commitProvisionalSession(String(body.sessionId ?? '')) };
    }
    if (url.pathname === '/api/sessions/messages') {
        return { status: 200, body: { messages: await deps.history(String(body.sessionId ?? ''), Number(body.limit ?? 200)) } };
    }
    if (url.pathname === '/api/messages/estimated-value') {
        return { status: 200, body: await deps.estimatedSessionValue(String(body.sessionId ?? '')) };
    }
    if (url.pathname === '/api/messages/history-view') {
        return { status: 200, body: await deps.historyView(String(body.sessionId ?? ''), body.before ?? null, body.opts) };
    }
    if (url.pathname === '/api/messages/work-details') {
        return { status: 200, body: await deps.workDetails(String(body.sessionId ?? ''), body.ref, body.after ?? null) };
    }
    if (url.pathname === '/api/sessions/ack-interrupted') {
        return { status: 200, body: await deps.ackInterrupted(body.sessionId) };
    }
    if (url.pathname === '/api/notifications/clear-session-attention') {
        return {
          status: 200,
          body: await deps.clearSessionAttention(body.sessionId, body.intent, body.expectedCompletionToken),
        };
    }
    if (url.pathname === '/api/notifications/mark-session-unread') {
        return { status: 200, body: await deps.markSessionUnread(body.sessionId) };
    }
    if (url.pathname === '/api/notifications/list-manual-unread') {
        return { status: 200, body: await deps.listManualUnread() };
    }
    if (url.pathname === '/api/agent-island/restored-awaiting-questions') {
        if (!context.trustedNativeClient) throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
        return { status: 200, body: await (deps.restoredQuestions?.listAwaiting() ?? []) };
    }
    if (url.pathname === '/api/agent-island/restored-question-cards') {
        if (!context.trustedNativeClient) throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
        if (typeof body.sessionId !== 'string' || !body.sessionId) throwIpcError('INVALID_PARAMS', 'Invalid session');
        return { status: 200, body: await (deps.restoredQuestions?.listCards(body.sessionId, body.options) ?? null) };
    }
    if (url.pathname === '/api/agent-island/completion-action') {
        if (!context.trustedNativeClient && !getDeviceLinkInvokeContext()) {
          throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
        }
        const sessionId = body.sessionId;
        const action = body.action;
        const token = body.token;
        if (typeof sessionId !== 'string' || !sessionId
          || (action !== 'archive' && action !== 'mark-read' && action !== 'dismiss-restored-questions')
          || typeof token !== 'string' || !token || token.length > 128) {
          throwIpcError('INVALID_PARAMS', 'Invalid completion action');
        }
        if (action === 'dismiss-restored-questions') {
          return { status: 200, body: Boolean(await deps.restoredQuestions?.dismiss(sessionId, token)) };
        }
        return { status: 200, body: false };
    }
    if (url.pathname === '/api/messages/dismiss-error') {
        return { status: 200, body: await deps.dismissError(body.sessionId, body.clientId) };
    }
    if (url.pathname === '/api/messages/create') {
        const message = { ...(body.message ?? {}) };
        let agentMeta = message.agentMeta;
        if (typeof agentMeta === 'string') {
            try {
                agentMeta = JSON.parse(agentMeta);
            } catch {
                agentMeta = null;
            }
        }
        if (agentMeta && typeof agentMeta === 'object' && !Array.isArray(agentMeta)) {
            message.agentMeta = { ...agentMeta };
            delete message.agentMeta.botOpening;
        }
        return { status: 201, body: await deps.createMessage(String(body.sessionId ?? ''), message) };
    }
    if (url.pathname === '/api/messages/list') {
        return { status: 200, body: await (deps.messagesList ? deps.messagesList(String(body.sessionId ?? ''), Number(body.limit ?? 200), body.before ?? null) : deps.history(String(body.sessionId ?? ''), Number(body.limit ?? 200))) };
    }
    if (url.pathname === '/api/messages/around-client-id') {
        return { status: 200, body: await deps.messagesAroundClientId(body.sessionId, body.clientId, body.opts) };
    }
    if (url.pathname === '/api/turn-change-sets/list') {
        return { status: 200, body: await deps.turnChangeSets(String(body.sessionId ?? '')) };
    }
    for (const action of ['list', 'detail', 'transcript']) {
        if (url.pathname === `/api/subagent-runs/${action}`) {
            return { status: 200, body: await deps.subagentRuns[action](body) };
        }
    }
    if (url.pathname === '/api/ghosts') {
        const ghosts = await deps.ghosts();
        return { status: 200, body: context.trustedNativeClient === true ? ghosts : webRoster(ghosts) };
    }
    if (url.pathname === '/api/ghosts/roster-changed') {
        if (!context.trustedNativeClient) throwIpcError('PERMISSION_DENIED', 'A trusted desktop client is required');
        return deps.ghostRosterChanged(body);
    }
    if (url.pathname === '/api/ghosts/mirrors') {
        if (!context.trustedNativeClient) {
            throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
        }
        return { status: 200, body: await deps.ghostMirrors() };
    }
    if (url.pathname === '/api/ghosts/composer-list') {
        if (!context.trustedNativeClient) {
            throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
        }
        return { status: 200, body: await deps.ghostComposerList(body?.workingDir, { ownerId: body?.ownerId, ownerGeneration: body?.ownerGeneration }) };
    }
    if (url.pathname === '/api/ghosts/runtime-states') {
        return { status: 200, body: await deps.pluginRuntimeStates() };
    }
    if (url.pathname === '/api/ghosts/card') {
        return { status: 200, body: await deps.getPluginCard(String(body.callId ?? '')) };
    }
    if (url.pathname === '/api/ghosts/cards') {
        if (body.sessionId && typeof body.sessionId === 'object') {
            if (!context.trustedNativeClient) throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
            return { status: 200, body: await deps.listPluginCards(body.sessionId) };
        }
        return { status: 200, body: await deps.listPluginCards(String(body.sessionId ?? '')) };
    }
    if (url.pathname === '/api/ghosts/set-enabled') {
        if (typeof body.id !== 'string' || !body.id || typeof body.enabled !== 'boolean'
          || (body.expectedInstalledApproval !== undefined && typeof body.expectedInstalledApproval !== 'string'))
            return { status: 400, body: { error: 'invalid_plugin_enable_request' } };
        return { status: 200, body: await deps.setPluginEnabled(body.id, body.enabled, body.expectedInstalledApproval) };
    }
    if (url.pathname === '/api/ghosts/confirm/resolve' || url.pathname === '/api/ghosts/install-consent/resolve') {
        if (!context.caller) return { status: 403, body: { error: 'authenticated_controller_required' } };
        if (
            body?.alwaysAllowForge !== undefined
            || body?.grantForgeAlwaysAllow !== undefined
            || body?.permissionUpdates !== undefined
        ) {
            return { status: 400, body: { error: 'invalid_confirmation' } };
        }
        const kind = url.pathname === '/api/ghosts/confirm/resolve' ? 'confirm' : 'install';
        const rawDefer = body?.deferAfterEngineTurns;
        if (rawDefer !== undefined && (typeof rawDefer !== 'boolean' || kind !== 'install' || !context.resolveDocumentConfirmation)) {
            return { status: 400, body: { error: 'invalid_confirmation' } };
        }
        const defer = rawDefer === true;
        if (defer && (cancellingConfirmation || body?.confirmed !== true)) {
            return { status: 400, body: { error: 'invalid_confirmation' } };
        }
        if (context.resolveDocumentConfirmation) {
            if (context.trustedNativeClient !== true) {
                throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
            }
            const answering = body?.cancel === undefined && typeof body?.confirmed === 'boolean';
            if (typeof body?.requestId !== 'string' || !body.requestId || (!cancellingConfirmation && !answering)
                || (cancellingConfirmation && rawDefer !== undefined))
                return { status: 400, body: { error: 'invalid_confirmation' } };
            return { status: 200, body: { handled: defer
                ? context.resolveDocumentConfirmation(kind, body.requestId, body.confirmed, false, true)
                : context.resolveDocumentConfirmation(kind, body.requestId, body.confirmed, cancellingConfirmation) } };
        }
        if (typeof body.requestId !== 'string' || typeof body.confirmed !== 'boolean' || body?.cancel !== undefined || rawDefer !== undefined)
            return { status: 400, body: { error: 'invalid_confirmation' } };
        return { status: 200, body: { handled: deps.resolvePluginConfirmation(context.caller,
            kind, body.requestId, body.confirmed) } };
    }
    if (url.pathname === '/api/plugins/list') {
        return { status: 200, body: await deps.listPlugins() };
    }
    if (url.pathname === '/api/providers') {
        return { status: 200, body: await deps.providers() };
    }
    if (url.pathname === '/api/agents/auth-state') {
        return { status: 200, body: await deps.agentAuthState(body.agentKind) };
    }
    if (url.pathname === '/api/agents/status') {
        return { status: 200, body: await deps.agentStatus(body.agentKind, body.binaryOnly === true) };
    }
    const authChannel = {
      '/api/agents/login': 'maker:auth:trigger-login',
      '/api/agents/cancel-login': 'maker:auth:cancel-login',
      '/api/agents/logout': 'maker:auth:logout',
    }[pathname];
    if (authChannel) {
        if (!context.caller) return { status: 403, body: { error: 'authenticated_controller_required' } };
        return { status: 200, body: await deps.agentAuthInvoke(authChannel,
          [body.agentKind, pathname === '/api/agents/logout' ? body.ownerScope : body.options], context.caller) };
    }
    if (url.pathname === '/api/model-visibility/claim') {
        return { status: 200, body: await deps.modelVisibilityClaim() };
    }
    if (url.pathname === '/api/model-access') {
        return { status: 200, body: await deps.modelAccess() };
    }
    if (url.pathname === '/api/model-access/retry') {
        return { status: 200, body: await deps.retryModelAccess() };
    }
    if (url.pathname === '/api/agents/codex-runtime-route') {
        return { status: 200, body: await deps.codexRuntimeRoute() };
    }
    if (url.pathname === '/api/usage/model-pricing') {
        return { status: 200, body: await deps.modelPricing() };
    }
    if (url.pathname === '/api/usage/reference-model-pricing') {
        return { status: 200, body: await deps.referenceModelPricing() };
    }
    if (url.pathname === '/api/model-groups/get') {
        return { status: 200, body: await deps.modelGroups.get(body) };
    }
    if (url.pathname === '/api/model-groups/set') {
        const saved = await deps.modelGroups.set(body.config ?? body);
        return { status: 200, body: saved };
    }
    if (url.pathname === '/api/model-groups/settings-read') {
        return { status: 200, body: await deps.modelGroups.readForSettings() };
    }
    if (url.pathname === '/api/model-groups/settings-save') {
        if (typeof body?.revision !== 'string' || !body.revision) return { status: 400, body: { error: 'invalid_model_groups_revision' } };
        const ingressOwner = deps.readOwnerStamp?.() ?? null;
        const ingressHoldGeneration = deps.profileHoldGeneration?.();
        const assertCurrent = () => {
          const currentHold = deps.profileHold?.();
          if (currentHold) throw holdError(currentHold);
          if (ingressHoldGeneration !== undefined && deps.profileHoldGeneration?.() !== ingressHoldGeneration) {
            throwIpcError('PRECONDITION_FAILED', 'Host profile hold changed during smart routing save');
          }
          if (ingressOwner) {
            const currentOwner = deps.readOwnerStamp?.() ?? null;
            if (
              !currentOwner
              || currentOwner.dataOwnerId !== ingressOwner.dataOwnerId
              || currentOwner.ownerGeneration !== ingressOwner.ownerGeneration
            ) {
              throwIpcError('OWNER_CHANGED', 'the instance account changed');
            }
          }
          if (deps.isOwnerReady && !deps.isOwnerReady()) {
            throwIpcError('OWNER_CHANGED', 'the instance account is changing');
          }
          context.assertCurrent?.();
        };
        assertCurrent();
        return { status: 200, body: await deps.modelGroups.saveForSettings(body.update, {
          expectedRevision: body.revision,
          assertCurrent,
        }) };
    }
    if (url.pathname === '/api/model-groups/resolve') {
        return { status: 200, body: await deps.modelGroups.resolve(body) };
    }
    if (url.pathname === '/api/model-groups/commit') {
        return { status: 200, body: await deps.modelGroups.commit(body.decisionId) };
    }
    if (url.pathname === '/api/model-groups/bind-session') {
        return { status: 200, body: (await deps.modelGroups.bindSession(body)) ?? null };
    }
    if (url.pathname === '/api/model-groups/unbind-session') {
        return { status: 200, body: await deps.modelGroups.unbindSession(body) };
    }
    if (url.pathname === '/api/model-groups/get-session-binding') {
        return { status: 200, body: await deps.modelGroups.getSessionBinding(body) };
    }
    if (url.pathname === '/api/model-groups/switch-offer') {
        return { status: 200, body: await deps.modelGroups.switchOffer(body) };
    }
    if (url.pathname === '/api/model-groups/route-note') {
        return { status: 200, body: (await deps.modelGroups.routeNote(body)) ?? null };
    }
    if (url.pathname === '/api/model-groups/decisions') {
        return { status: 200, body: await deps.modelGroups.decisions() };
    }
    if (url.pathname === '/api/model-groups/alignment-plan') {
        return { status: 200, body: await deps.modelGroups.alignmentPlan(body) };
    }
    if (url.pathname === '/api/model-groups/alignment-apply') {
        return { status: 200, body: await deps.modelGroups.alignmentApply(body) };
    }
    if (url.pathname === '/api/model-groups/alignment-undo') {
        return { status: 200, body: await deps.modelGroups.alignmentUndo(body) };
    }
    if (url.pathname === '/api/model-groups/alignment-pending') {
        return { status: 200, body: await deps.modelGroups.alignmentPending(body) };
    }
    if (url.pathname === '/api/agents') {
        return { status: 200, body: await deps.agents() };
    }
    if (url.pathname === '/api/plugin-engines/list') {
        return { status: 200, body: await deps.pluginEngines.list() };
    }
    if (url.pathname === '/api/plugin-engines/refresh') {
        await deps.pluginEngines.refresh(body.targetGhostId);
        return { status: 200, body: null };
    }
    if (url.pathname === '/api/plugin-engines/usage') {
        return { status: 200, body: await deps.pluginEngines.usage(body.key, body.task) };
    }
    if (url.pathname === '/api/plugin-engines/set-remote-use') {
        if (!context.trustedNativeClient) throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
        return { status: 200, body: await deps.pluginEngines.setRemoteUse(body.input) };
    }
    if (url.pathname === '/api/plugin-engines/set-prefs') {
        if (!context.trustedNativeClient) throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
        return { status: 200, body: await deps.pluginEngines.setPrefs(body.input) };
    }
    if (url.pathname === '/api/interactions/pending') {
        return { status: 200, body: await deps.interactions.pending(String(body.sessionId ?? '')) };
    }
    if (url.pathname === '/api/interactions/respond') {
        const requestId = String(body.requestId ?? '');
        const rawDecision = body.decision;
        const normalizedDecision = rawDecision && typeof rawDecision === 'object' && !Array.isArray(rawDecision)
            && rawDecision.kind === undefined && rawDecision.behavior === 'allow'
            ? { ...rawDecision, kind: 'permission' }
            : rawDecision;
        assertPluginInstallAlwaysAllowDecisionOrigin({
            decision: normalizedDecision,
            sharedTask: Boolean(getDeviceLinkInvokeContext()?.sharedTask),
            assertTrustedLocalRenderer: () => {
                if (context.trustedNativeClient !== true) {
                    throwIpcError('PERMISSION_DENIED', 'A trusted desktop renderer is required');
                }
            },
            getPending: () => deps.interactions.getPending?.(requestId),
        });
        const accepted = await deps.interactions.respond(body.sessionId ? String(body.sessionId) : null, requestId, rawDecision, {
            trustedLocalRenderer: context.trustedNativeClient === true,
            remote: Boolean(getDeviceLinkInvokeContext()),
        });
        return { status: accepted ? 200 : 404, body: { ok: accepted, accepted } };
    }
    if (url.pathname === '/api/input/projection') {
        const opts = body.summary === true || body.refreshed === true
          ? { ...(body.summary === true ? { summary: true } : {}), ...(body.refreshed === true ? { refreshed: true } : {}) }
          : undefined;
        return { status: 200, body: await deps.input.projection(String(body.sessionId ?? ''), opts) };
    }
    if (url.pathname === '/api/input/enqueue') {
        const id = String(body.sessionId ?? '');
        const options = inputOptions(body, context);
        if (deps.sshTaskPort && context.runSshTask) {
          return context.runSshTask(200, check => deps.sshTaskPort.enqueue(id, body.item ?? {}, options, check));
        }
        return { status: 200, body: await deps.input.enqueue(id, body.item ?? {}, options) };
    }
    if (url.pathname === '/api/input/stop') {
        return { status: 200, body: await deps.input.stop(String(body.sessionId ?? '')) };
    }
    if (url.pathname === '/api/input/steer') {
        const result = await deps.input.steer(String(body.sessionId ?? ''), body.item ?? {}, undefined, inputOptions(body, context));
        return { status: 200, body: await (typeof result === 'boolean' ? { ok: result } : { ok: true, projection: result }) };
    }
    if (url.pathname === '/api/input/remove') {
        return { status: 200, body: await deps.input.remove(String(body.sessionId ?? ''),
          body.options?.unsentInput !== undefined ? body.clientId : String(body.clientId ?? ''), body.options) };
    }
    if (url.pathname === '/api/input/update-content') {
        return { status: 200, body: await deps.input.updateContent(String(body.sessionId ?? ''), String(body.clientId ?? ''), body.item ?? {}) };
    }
    if (url.pathname === '/api/input/update-text') {
        return { status: 200, body: await deps.input.updateText(String(body.sessionId ?? ''), String(body.clientId ?? ''), body.newText, body.opts) };
    }
    if (url.pathname === '/api/input/move') {
        return { status: 200, body: await deps.input.move(String(body.sessionId ?? ''), String(body.clientId ?? ''), Number(body.targetIndex ?? 0), body.opts) };
    }
    if (url.pathname === '/api/input/set-hold') {
        return { status: 200, body: await deps.input.setHold(String(body.sessionId ?? ''),
          body.clientId === null || body.clientId === undefined ? null : String(body.clientId), body.options) };
    }
    if (url.pathname === '/api/input/set-expanded') {
        return { status: 200, body: await deps.input.setExpanded(String(body.sessionId ?? ''), Boolean(body.expanded)) };
    }
    if (url.pathname === '/api/input/set-interaction-lock') {
        const lockId = String(body.lockId ?? '');
        if (lockId === 'worktree-provisioning') {
            throwIpcError('PERMISSION_DENIED', 'Worktree provisioning lock is host-managed');
        }
        return { status: 200, body: await deps.input.setInteractionLock(String(body.sessionId ?? ''), lockId, Boolean(body.locked)) };
    }
    if (url.pathname === '/api/input/set-edit-lock') {
        return { status: 200, body: await deps.input.setEditLock(String(body.sessionId ?? ''), String(body.clientId ?? ''), Boolean(body.locked), body.opts) };
    }
    if (url.pathname === '/api/input/clear-session') {
        return { status: 200, body: await deps.input.clearSession(String(body.sessionId ?? '')) };
    }
    if (url.pathname === '/api/input/resume') {
        return { status: 200, body: await deps.input.resume(String(body.sessionId ?? ''), body.options) };
    }
    if (url.pathname === '/api/input/retry-last-error') {
        const confirmedRecoveryClientId = typeof body.confirmedRecoveryClientId === 'string' && body.confirmedRecoveryClientId.trim().length > 0
          ? body.confirmedRecoveryClientId.trim() : undefined;
        const tailGuard = Object.hasOwn(body, 'expectedTailRecoveryId') ? { expectedTailRecoveryId: body.expectedTailRecoveryId } : undefined;
        const retryOpts = body.ownerConfirmed === true && confirmedRecoveryClientId
          ? { ownerConfirmed: true, confirmedRecoveryClientId, ...tailGuard } : tailGuard;
        return { status: 200, body: await deps.input.retryLastError(String(body.sessionId ?? ''), retryOpts) };
    }
    if (url.pathname === '/api/input/clear-error') {
        const tailGuard = Object.hasOwn(body, 'expectedTailRecoveryId') ? { expectedTailRecoveryId: body.expectedTailRecoveryId } : undefined;
        return { status: 200, body: await (tailGuard ? deps.input.clearError(String(body.sessionId ?? ''), tailGuard) : deps.input.clearError(String(body.sessionId ?? ''))) };
    }
    if (url.pathname === '/api/agent-commands') {
        return { status: 200, body: await deps.agentCommands(body) };
    }
    if (url.pathname === '/api/agent-skills') {
        return { status: 200, body: await deps.agentSkills(body) };
    }
    if (url.pathname === '/api/capabilities') {
        try {
            return { status: 200, body: await deps.capabilities(String(body.agentKind ?? '')) };
        }
        catch (error) {
            const agentKind = String(body.agentKind ?? '');
            const message = clientErrorMessage(error);
            return { status: 404, body: { error: 'agent_not_registered', message: agentKind === 'pi' ? "Agent 'pi' is not registered" : message } };
        }
    }
    return { status: 404, body: { error: 'not_found' } };

  };
}
