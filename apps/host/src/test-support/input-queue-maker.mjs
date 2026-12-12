export function createFakeMaker() {
  const sessions = new Map();
  const sendListeners = new Set();
  return {
    sessions,
    onSent(listener) { sendListeners.add(listener); return () => sendListeners.delete(listener); },
    getSession(id) {
      return sessions.get(id) ?? null;
    },
    async getSessionMeta(id) {
      return { id, agentKind: 'claude-code', model: 'stored-model', workDir: '/tmp' };
    },
    listActiveSessions() { return [...sessions.values()]; },
    isIsolatedBotSession(id) { return false; },
    readLocalStartupUserPromptGeneration() { return 0; },
    async readLatestStartupUserPrompt(_readWindowUserPrompt) {
      return { status: 'ok', userPrompt: undefined, generation: 0 };
    },
    whenUserPromptInvalidationSettled() { return Promise.resolve(); },
    whenColdCodexMarkerSweepSettled() { return Promise.resolve(); },
    async closeSession(id) { sessions.delete(id); },
    async closeSessionIfCurrent(session, _reason, options) {
      if (sessions.get(session.id) !== session || (options?.onlyIfIdle && (session.isTurnRunning()
        || session.listBackgroundTasks?.().length || session.countPendingWakeContinuations?.()))) return;
      session.closing = true;
      sessions.delete(session.id);
      return 'closed';
    },
    async createSession(opts) {
      const listeners = new Set();
      const statusListeners = new Set();
      const session = {
        id: opts.id,
        instanceId: `runtime-${opts.id}-${Math.random()}`,
        agentKind: opts.agentKind,
        capabilities: { sameTurnSteer: { supported: true } },
        workDir: opts.workingDir,
        remoteHostId: opts.remoteHostId ?? null,
        running: false,
        closing: false,
        backgroundTasks: [],
        pendingWakeContinuations: 0,
        generation: 0,
        get stablePermissionModeState() { return { mode: session.options.permissionMode ?? 'ask', generation: 0 }; },
        get stablePlanModeState() { return { enabled: session.options.planMode ?? false, generation: 0 }; },
        isTurnRunning() { return session.running; },
        hasStartedClosing() { return session.closing; },
        listBackgroundTasks() { return session.backgroundTasks; },
        countPendingWakeContinuations() { return session.pendingWakeContinuations; },
        getTurnGeneration() { return session.generation; },
        getCurrentTurnOrigin() { return session.sendOptions.at(-1)?.origin; },
        options: opts,
        get model() { return session.options.model; },
        sent: [],
        sendOptions: [],
        steerOptions: [],
        steerMessages: [],
        aborted: 0,
        async setModel(model, settings) { Object.assign(session.options, { model }, settings); },
        async setEffort(effort) { session.options.effort = effort; },
        async setPermissionMode(permissionMode) { session.options.permissionMode = permissionMode; },
        async setFastMode(fastMode) { session.options.fastMode = fastMode; },
        async setPlanMode(planMode) { session.options.planMode = planMode; },
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onStatusChange(listener) {
          statusListeners.add(listener);
          return () => statusListeners.delete(listener);
        },
        emitStatus(status) {
          if (status === 'closed' && sessions.get(session.id) === session) sessions.delete(session.id);
          for (const listener of [...statusListeners]) listener(status);
        },
        emit(event) {
          if (event.type === 'done' || event.type === 'error') session.running = false;
          for (const listener of [...listeners]) listener(event);
        },
        async send(text, opts = {}) {
          opts.onTurnReserved?.(++session.generation);
          await opts.beforeProviderStart?.();
          await opts.onAccepted?.(opts.signal);
          await opts.resolveAutoReviewUserIntent?.();
          opts.onDispatching?.();
          session.running = true;
          session.sent.push(typeof text === 'string' ? text : text.content);
          session.sendOptions.push(opts);
          for (const listener of [...sendListeners]) listener(session.id);
          return { accepted: true };
        },
        async abort() {
          session.aborted += 1;
          session.running = false;
          session.continuationClaim = null;
        },
        continuationClaim: null,
        claimHostTurnContinuation(generation) { if (generation === session.generation) session.continuationClaim = generation; },
        settleHostTurnContinuation(generation) { if (session.continuationClaim === generation) session.continuationClaim = null; },
        sendHostTurnContinuation(text, opts) { return session.send(text, opts); },
        async steer(text, options = {}) {
          await options.beforeProviderStart?.();
          session.steerMessages.push(text);
          session.steerOptions.push(options);
          session.sent.push(`steer:${typeof text === 'string' ? text : text.content}`);
        },
      };
      sessions.set(opts.id, session);
      return session;
    },
  };
}
