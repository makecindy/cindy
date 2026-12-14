const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
function createLegacyReceiver(input) {
    const { id, model, providerId, effort, fastMode, models } = input;
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE task (id TEXT PRIMARY KEY, model TEXT, providerId TEXT, effort TEXT, fastMode INTEGER)');
    db.prepare('INSERT INTO task VALUES (?, ?, ?, ?, ?)').run(id, model, providerId, effort, Number(fastMode));
    const read = () => {
        const row = db.prepare('SELECT model, providerId, effort, fastMode FROM task WHERE id = ?').get(id);
        return { ...row, fastMode: Boolean(row.fastMode) };
    };
    const writes = [];
    const candidate = new Map();
    const intentPushes = [];
    const live = {
        id, model, agentKind: 'codex', codexProxyActive: false, isTurnRunning: () => true,
        setModel() { throw new Error('should not set the live model mid-turn'); },
        setEffort() { throw new Error('should not set live effort mid-turn'); },
        setFastMode() { throw new Error('should not set live Fast mid-turn'); },
    };
    const maker = {
        getSession: sessionId => sessionId === id ? live : undefined,
        listActiveSessions: () => [live],
        getCapabilities: () => ({ availableModels: models, hasFastMode: true }),
        closeSession() { throw new Error('should not close a busy session'); },
    };
    const channels = new Map();
    const ipcMain = { handle: (channel, callback) => channels.set(channel, callback) };
    const MAKER_INVOKE = {
        GET_CAPABILITIES: 'maker:get-capabilities',
        SET_MODEL: 'maker:set-model', SET_EFFORT: 'maker:set-effort', SET_FAST_MODE: 'maker:set-fast-mode',
    };
    const withSendToSessionLock = async (sessionId, action) => {
        assert.equal(sessionId, id);
        return action();
    };
    const assertModelRouteUsable = async (agent, requestedModel) => {
        assert.equal(agent, 'codex');
        assert.ok(models.some(m => m.id === requestedModel), requestedModel);
    };
    const getSessionDbAgentKind = () => 'codex';
    const requireAgentKind = agent => agent;
    const agentSwitchPending = new Map();
    const isSessionInTurn = () => true;
    const registerPendingCredentialSwitchForSession = (taskId, target) => { candidate.set(taskId, target); };
    const clearPendingCredentialSwitchForSession = taskId => { candidate.delete(taskId); };
    const getPendingCredentialSwitchTarget = taskId => candidate.get(taskId);
    const pendingCredentialSwitchHolder = candidate;
    const getCodexProxyAuthInjectionState = () => null;
    const wakeSessionInputAfterCredentialSwitch = () => { throw new Error('busy task cannot wake'); };
    const withRehydrateCloseSuppressed = () => { throw new Error('busy task cannot close'); };
    const broadcastSessionPatched = (taskId, patch) => { intentPushes.push([taskId, patch]); };
    const throwIpcError = (code, message) => { throw Object.assign(new Error(message), { code }); };
    const log = { info() { }, debug() { } };
    function resolveAgentCredentialMode(options) {
        const providerId = options.providerId?.trim() || null;
        if (providerId === 'xd')
            return 'gateway-key';
        if (options.agentKind === 'claude-code' && providerId === 'anthropic')
            return 'oauth-bearer';
        if (options.agentKind === 'codex' && providerId === 'openai')
            return 'oauth-bearer';
        if (providerId)
            return 'provider-oauth';
        const model = options.model?.trim() ?? '';
        if (model.startsWith('codex/'))
            return 'gateway-key';
        if (model.startsWith('chatgpt/') || model.startsWith('xai/'))
            return 'provider-oauth';
        return undefined;
    }
    function resolveEffectiveCredentialModeFromAuthSource(requested, authSource) {
        if (requested)
            return requested;
        if (authSource === 'oauth')
            return 'oauth-bearer';
        if (authSource === 'api-key')
            return 'gateway-key';
        return undefined;
    }
    function canReuseHostForCredentialMode(currentMode, requestedMode) {
        if (requestedMode === 'provider-oauth' && currentMode !== undefined)
            return true;
        return currentMode === requestedMode;
    }
    function canReuseCodexHostForCredentialMode(currentMode, requestedMode) {
        if (requestedMode === 'gateway-key' && currentMode === 'oauth-bearer')
            return true;
        return canReuseHostForCredentialMode(currentMode, requestedMode);
    }
    const { getSessionProvider, setSessionProvider, normalizeSessionProviderId } = (() => {
        const bySession = new Map();
        function normalizeSessionProviderId(providerId) {
            if (providerId === undefined)
                return undefined;
            if (typeof providerId !== 'string')
                return null;
            return providerId.trim() || null;
        }
        function setSessionProvider(sessionId, providerId) {
            bySession.set(sessionId, normalizeSessionProviderId(providerId) ?? null);
        }
        function getSessionProvider(sessionId) {
            return bySession.get(sessionId) ?? null;
        }
        function hydrateSessionProvider(sessionId, providerId) {
            if (!bySession.has(sessionId)) {
                bySession.set(sessionId, normalizeSessionProviderId(providerId) ?? null);
            }
        }
        function clearSessionProvider(sessionId) {
            bySession.delete(sessionId);
        }
        return { getSessionProvider, setSessionProvider, normalizeSessionProviderId };
    })();
    const { getSessionEffort, setSessionEffort, getSessionFastMode, setSessionFastMode } = (() => {
        const bySession = new Map();
        const fastBySession = new Set();
        function setSessionEffort(sessionId, effort) {
            if (effort && effort.trim())
                bySession.set(sessionId, effort.trim());
        }
        function getSessionEffort(sessionId) {
            return bySession.get(sessionId) ?? null;
        }
        function setSessionFastMode(sessionId, enabled) {
            if (enabled)
                fastBySession.add(sessionId);
            else
                fastBySession.delete(sessionId);
        }
        function getSessionFastMode(sessionId) {
            return fastBySession.has(sessionId);
        }
        return { getSessionEffort, setSessionEffort, getSessionFastMode, setSessionFastMode };
    })();
    function credentialFamilyFromAuthInjection(injection) {
        if (injection === 'oauth-bearer')
            return 'oauth-bearer';
        if (injection === 'env-key')
            return 'gateway-key';
        if (injection === 'provider-oauth')
            return 'provider-oauth';
        return undefined;
    }
    class CredentialModeSwitchBusyError extends Error {
        sessionIds;
        constructor(sessionIds, message = `Cannot switch credential mode while local session(s) are busy: ${sessionIds.join(', ')}`) {
            super(message);
            this.name = 'CredentialModeSwitchBusyError';
            this.sessionIds = sessionIds;
        }
    }
    class CodexCredentialModeSwitchBusyError extends CredentialModeSwitchBusyError {
        constructor(sessionIds, modes) {
            const fromRaw = modes?.fromMode ?? 'fallback';
            const fromDisplay = modes?.fromModeEffective && modes.fromModeEffective !== modes?.fromMode
                ? `${modes.fromModeEffective}(registered: ${fromRaw})`
                : fromRaw;
            const direction = modes?.fromMode || modes?.fromModeEffective || modes?.toMode
                ? ` (${fromDisplay} -> ${modes?.toMode ?? 'fallback'})`
                : '';
            super(sessionIds, `Cannot switch Codex credential mode${direction} while local Codex session(s) are busy: ${sessionIds.join(', ')}`);
            this.name = 'CodexCredentialModeSwitchBusyError';
        }
    }
    function isCredentialModeSwitchBusyError(err) {
        return err instanceof CredentialModeSwitchBusyError;
    }
    function normalizeProviderId(providerId) {
        const trimmed = providerId?.trim();
        return trimmed || null;
    }
    function isLocalSession(session) {
        return !session.remoteHostId;
    }
    function isLocalCodexSession(session) {
        return session.agentKind === 'codex' && !session.remoteHostId;
    }
    function isLocalSessionBusy(session, isSessionInTurn) {
        return session.isTurnRunning?.() === true || isSessionInTurn?.(session.id) === true;
    }
    const isSessionBusy = isLocalSessionBusy;
    function throwIfCredentialSwitchAborted(signal) {
        if (signal?.aborted) {
            throw new Error('credential mode switch aborted');
        }
    }
    function shouldCloseSessionForCredentialSwitch(input) {
        if (input.remoteHostId)
            return false;
        const currentProviderId = normalizeProviderId(input.currentProviderId);
        const nextProviderId = normalizeProviderId(input.nextProviderId);
        const currentMode = resolveAgentCredentialMode({
            agentKind: input.agentKind,
            providerId: currentProviderId,
            model: input.currentModel,
        });
        const nextMode = resolveAgentCredentialMode({
            agentKind: input.agentKind,
            providerId: nextProviderId,
            model: input.nextModel,
        });
        if (input.agentKind === 'codex' && input.currentCodexProxyActive === true) {
            const fallbackFamily = credentialFamilyFromAuthInjection(input.codexAuthInjection);
            const effCurrent = currentMode ?? fallbackFamily;
            const effNext = nextMode ?? fallbackFamily;
            const mayTouchRemoteCompaction = effCurrent === 'oauth-bearer' || effNext === 'oauth-bearer' ||
                effCurrent === undefined || effNext === undefined;
            if (effCurrent !== effNext && mayTouchRemoteCompaction)
                return true;
        }
        if (input.agentKind === 'codex' &&
            nextMode === 'provider-oauth' &&
            currentMode !== 'provider-oauth' &&
            input.currentCodexProxyActive !== true) {
            return true;
        }
        if (input.agentKind === 'codex' &&
            nextMode === 'provider-oauth' &&
            input.currentCodexProxyActive === true) {
            return false;
        }
        if (input.agentKind === 'codex' && input.currentCodexProxyActive === true) {
            return !canReuseCodexHostForCredentialMode(currentMode, nextMode);
        }
        return !canReuseHostForCredentialMode(currentMode, nextMode);
    }
    async function prepareLocalSessionCredentialModeSwitch(input) {
        throwIfCredentialSwitchAborted(input.signal);
        const session = input.maker
            .listActiveSessions()
            .find((candidate) => candidate.id === input.sessionId);
        if (!session || !isLocalSession(session))
            return { closedSessionIds: [] };
        if (isSessionBusy(session, input.isSessionInTurn)) {
            throw new CredentialModeSwitchBusyError([session.id]);
        }
        await withRehydrateCloseSuppressed(session.id, async () => {
            throwIfCredentialSwitchAborted(input.signal);
            await input.maker.closeSession(session.id);
        });
        return { closedSessionIds: [session.id] };
    }
    async function prepareLocalCodexCredentialModeSwitch(input) {
        throwIfCredentialSwitchAborted(input.signal);
        const localCodexSessions = input.maker
            .listActiveSessions()
            .filter(isLocalCodexSession);
        const busySessions = localCodexSessions.filter((session) => isSessionBusy(session, input.isSessionInTurn));
        if (busySessions.length > 0) {
            throw new CodexCredentialModeSwitchBusyError(busySessions.map((session) => session.id), {
                fromMode: input.fromMode,
                fromModeEffective: input.fromModeEffective,
                toMode: input.toMode,
            });
        }
        const closedSessionIds = [];
        for (const session of localCodexSessions) {
            throwIfCredentialSwitchAborted(input.signal);
            await withRehydrateCloseSuppressed(session.id, async () => {
                throwIfCredentialSwitchAborted(input.signal);
                await input.maker.closeSession(session.id);
            });
            closedSessionIds.push(session.id);
        }
        return { closedSessionIds };
    }
    async function applyRuntimeSetModelChange(input) {
        const { maker, sessionId, model, providerId, isSessionInTurn, logger } = input;
        const normalizedProviderId = normalizeSessionProviderId(providerId);
        const sess = maker.getSession(sessionId);
        const currentProviderId = getSessionProvider(sessionId);
        const pendingTarget = normalizedProviderId === undefined
            ? input.getPendingCredentialSwitch?.(sessionId)
            : undefined;
        const nextProviderId = normalizedProviderId !== undefined
            ? normalizedProviderId
            : pendingTarget !== undefined
                ? pendingTarget.providerId
                : currentProviderId;
        const shouldCloseSession = sess
            ? shouldCloseSessionForCredentialSwitch({
                agentKind: sess.agentKind,
                remoteHostId: sess.remoteHostId,
                currentProviderId,
                nextProviderId,
                currentModel: sess.model,
                nextModel: model,
                currentCodexProxyActive: sess.codexProxyActive,
                codexAuthInjection: input.codexAuthInjection,
            })
            : false;
        let selfBusyMemo;
        const isSelfBusy = () => {
            if (selfBusyMemo !== undefined)
                return selfBusyMemo;
            const active = maker
                .listActiveSessions()
                .find((candidate) => candidate.id === sessionId);
            selfBusyMemo = active
                ? isLocalSessionBusy(active, isSessionInTurn)
                : isSessionInTurn?.(sessionId) === true;
            return selfBusyMemo;
        };
        if (sess?.agentKind === 'codex' &&
            !sess.remoteHostId &&
            !shouldCloseSession &&
            currentProviderId !== nextProviderId &&
            isSelfBusy()) {
            if (input.registerPendingCredentialSwitch) {
                await input.registerPendingCredentialSwitch(sessionId, {
                    model,
                    providerId: nextProviderId,
                });
                logger?.info('set-model: Codex provider route switch deferred until turn end', {
                    sessionId,
                    currentProviderId,
                    nextProviderId,
                    fromModel: sess.model,
                    toModel: model,
                });
                return { status: 'deferred' };
            }
            throw new CredentialModeSwitchBusyError([sessionId], `Cannot switch Codex provider route while the session is busy: ${sessionId}`);
        }
        if (sess && shouldCloseSession) {
            if (isSelfBusy() && input.registerPendingCredentialSwitch) {
                await input.registerPendingCredentialSwitch(sessionId, {
                    model,
                    providerId: nextProviderId,
                });
                logger?.info('set-model: credential switch deferred until turn end', {
                    sessionId,
                    agentKind: sess.agentKind,
                    currentProviderId,
                    nextProviderId,
                    fromModel: sess.model,
                    toModel: model,
                });
                return { status: 'deferred' };
            }
            const clearedPending = input.getPendingCredentialSwitch?.(sessionId);
            input.clearPendingCredentialSwitch?.(sessionId, { wake: false });
            try {
                await prepareLocalSessionCredentialModeSwitch({
                    maker,
                    sessionId,
                    isSessionInTurn,
                });
            }
            catch (err) {
                if (isCredentialModeSwitchBusyError(err) && input.registerPendingCredentialSwitch) {
                    input.registerPendingCredentialSwitch(sessionId, {
                        model,
                        providerId: nextProviderId,
                    });
                    logger?.info('set-model: credential switch deferred after busy race', {
                        sessionId,
                        agentKind: sess.agentKind,
                    });
                    return { status: 'deferred' };
                }
                if (clearedPending && input.registerPendingCredentialSwitch) {
                    input.registerPendingCredentialSwitch(sessionId, clearedPending);
                }
                throw err;
            }
            if (providerId !== undefined)
                setSessionProvider(sessionId, nextProviderId);
            input.wakeSessionInputQueue?.(sessionId);
            logger?.info('set-model: closed live session after credential mode switch', {
                sessionId,
                agentKind: sess.agentKind,
                currentProviderId,
                nextProviderId,
                fromModel: sess.model,
                toModel: model,
            });
            return { status: 'applied' };
        }
        if (providerId !== undefined) {
            setSessionProvider(sessionId, nextProviderId);
            input.clearPendingCredentialSwitch?.(sessionId);
        }
        else if (pendingTarget !== undefined) {
            input.clearPendingCredentialSwitch?.(sessionId);
            logger?.info('set-model: cancelled stale pending credential switch after model-only change', {
                sessionId,
                pendingProviderId: pendingTarget.providerId,
                toModel: model,
            });
        }
        if (!sess) {
            logger?.debug('set-model: session not found, no-op', { sessionId });
            return { status: 'applied' };
        }
        try {
            await sess.setModel(model, { providerId: nextProviderId });
        }
        catch (err) {
            if (providerId !== undefined) {
                setSessionProvider(sessionId, currentProviderId);
            }
            if (pendingTarget && input.registerPendingCredentialSwitch) {
                input.registerPendingCredentialSwitch(sessionId, pendingTarget);
            }
            throw err;
        }
        return { status: 'applied' };
    }
    async function applySetModelThenCancelAgentSwitchIntent(pendingSwitches, sessionId, applySetModel, broadcastCanceled) {
        const result = await applySetModel();
        pendingSwitches.clear(sessionId);
        broadcastCanceled(sessionId);
        return result;
    }
    let settingsPersist = null;
    function setRemoteSettingsPersist(fn) {
        settingsPersist = fn;
    }
    const SET_CHANNEL_FIELD = {
        'maker:set-model': 'model',
        'maker:set-effort': 'effort',
        'maker:set-permission-mode': 'permissionMode',
        'maker:set-fast-mode': 'fastMode',
        'maker:set-plan-mode': 'planModeEnabled',
        'maker:set-extra-dirs': 'extraDirs',
    };
    async function persistRemoteSetting(channel, args, result) {
        const field = SET_CHANNEL_FIELD[channel];
        if (!field || !settingsPersist)
            return;
        const sessionId = args[0];
        if (typeof sessionId !== 'string')
            return;
        if (channel === 'maker:set-extra-dirs') {
            if (!Array.isArray(result))
                return;
            await settingsPersist(sessionId, { extraDirs: result });
            return;
        }
        if (channel === 'maker:set-model') {
            const patch = { model: args[1] };
            if (args.length > 2) {
                patch.providerId = normalizeSessionProviderId(typeof args[2] === 'string' ? args[2] : null);
            }
            await settingsPersist(sessionId, patch);
            return;
        }
        await settingsPersist(sessionId, { [field]: args[1] });
    }
    ipcMain.handle(MAKER_INVOKE.GET_CAPABILITIES, (_e, agentKind) => {
        return {
            ...maker.getCapabilities(requireAgentKind(agentKind)),
            supportsSessionAgentSwitch: true,
        };
    });
    ipcMain.handle(MAKER_INVOKE.SET_MODEL, async (_e, sessionId, model, providerId) => {
        if (typeof sessionId !== 'string' || typeof model !== 'string') {
            throwIpcError('INVALID_PARAMS', 'sessionId + model required');
        }
        if (providerId !== undefined &&
            providerId !== null &&
            typeof providerId !== 'string') {
            throwIpcError('INVALID_PARAMS', 'providerId must be string, null, or undefined');
        }
        return withSendToSessionLock(sessionId, async () => {
            let effectiveProviderId = providerId;
            {
                const dbAgentKind = getSessionDbAgentKind(sessionId);
                if (dbAgentKind) {
                    const reroute = await assertModelRouteUsable(dbAgentKind === 'cc' ? 'claude-code' : 'codex', model, typeof providerId === 'string' ? providerId : null);
                    if (reroute && typeof providerId !== 'string')
                        effectiveProviderId = reroute;
                }
            }
            try {
                const result = await applySetModelThenCancelAgentSwitchIntent(agentSwitchPending, sessionId, () => applyRuntimeSetModelChange({
                    maker,
                    sessionId,
                    model,
                    providerId: effectiveProviderId,
                    isSessionInTurn,
                    registerPendingCredentialSwitch: registerPendingCredentialSwitchForSession,
                    clearPendingCredentialSwitch: clearPendingCredentialSwitchForSession,
                    wakeSessionInputQueue: wakeSessionInputAfterCredentialSwitch,
                    getPendingCredentialSwitch: getPendingCredentialSwitchTarget,
                    codexAuthInjection: getCodexProxyAuthInjectionState(),
                    logger: log,
                }), (id) => broadcastSessionPatched(id, {
                    agentSwitchIntent: null,
                    agentSwitchIntentCanceled: true,
                }));
                return { deferred: result.status === 'deferred' };
            }
            catch (err) {
                if (err instanceof CredentialModeSwitchBusyError) {
                    throwIpcError('CREDENTIAL_SWITCH_BUSY', err.message);
                }
                throw err;
            }
        });
    });
    ipcMain.handle(MAKER_INVOKE.SET_EFFORT, async (_e, sessionId, effort) => {
        if (typeof sessionId !== 'string' || typeof effort !== 'string') {
            throwIpcError('INVALID_PARAMS', 'sessionId + effort required');
        }
        setSessionEffort(sessionId, effort);
        const sess = maker.getSession(sessionId);
        if (!sess) {
            log.debug('set-effort: session not found, no-op', { sessionId });
            return;
        }
        if (pendingCredentialSwitchHolder?.has(sessionId)) {
            log.debug('set-effort: skipped live push (pending credential switch)', { sessionId });
            return;
        }
        await sess.setEffort(effort);
    });
    ipcMain.handle(MAKER_INVOKE.SET_FAST_MODE, async (_e, sessionId, enabled) => {
        if (typeof sessionId !== 'string' || typeof enabled !== 'boolean') {
            throwIpcError('INVALID_PARAMS', 'sessionId + enabled required');
        }
        setSessionFastMode(sessionId, enabled);
        const sess = maker.getSession(sessionId);
        if (!sess) {
            log.debug('set-fast-mode: session not found, no-op', { sessionId });
            return;
        }
        if (sess.agentKind !== 'codex') {
            log.debug('set-fast-mode: agent does not implement fast mode, no-op', {
                sessionId,
                agentKind: sess.agentKind,
            });
            return;
        }
        if (pendingCredentialSwitchHolder?.has(sessionId)) {
            log.debug('set-fast-mode: skipped live push (pending credential switch)', { sessionId });
            return;
        }
        await sess.setFastMode(enabled);
    });
    setSessionProvider(id, providerId);
    setSessionEffort(id, effort);
    setSessionFastMode(id, fastMode);
    setRemoteSettingsPersist(async (taskId, patch) => {
        assert.equal(taskId, id);
        const next = { ...read(), ...patch };
        db.prepare('UPDATE task SET model = ?, providerId = ?, effort = ?, fastMode = ? WHERE id = ?')
            .run(next.model, next.providerId, next.effort, Number(next.fastMode), taskId);
        writes.push(patch);
    });
    return {
        capabilities: agent => channels.get('maker:get-capabilities')(undefined, agent),
        async invoke(channel, args) {
            const handle = channels.get(channel);
            if (!handle)
                return channel === 'maker:get-session-agent-switch-intent' ? null : undefined;
            const result = await handle(undefined, ...args);
            await persistRemoteSetting(channel, args, result);
            return result;
        },
        evidence: () => ({
            row: read(), writes, routePending: candidate.get(id), intentPushes,
            live: { model: live.model, providerId: getSessionProvider(id) },
            prefs: { effort: getSessionEffort(id), fastMode: getSessionFastMode(id) },
        }),
        close: () => db.close(),
    };
}
module.exports = { createLegacyReceiver };
