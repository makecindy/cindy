import type { Maker } from '@cindy/maker-core';
import {
  createBotBoundIdleReleaseCheck,
  createClaudeIdleReleaseWatcher,
  createIdleReleaseRuntimeClose,
  createOrdinaryIdleReleaseTaskCheck,
  DEFAULT_CODEX_IDLE_RELEASE_MINUTES,
  DEFAULT_PLUGIN_ENGINE_IDLE_RELEASE_MINUTES,
  ORDINARY_CLAUDE_TASK_SQL,
  ORDINARY_CODEX_TASK_SQL,
  ORDINARY_PLUGIN_ENGINE_TASK_SQL,
  type ClaudeIdleReleaseDeps,
} from '../../../desktop/src/main/maker-ipc/claudeIdleReleaseWatcher.ts';
import { hasPendingImSessionInput } from '../../../desktop/src/main/im/shared/orchestrator.ts';
import {
  createPiIdleReleaseCandidateQueries,
  createPiIdleReleaseClose,
  createPiIdleReleaseWatcher,
  DEFAULT_PI_IDLE_RELEASE_MINUTES,
} from '../../../desktop/src/main/maker-ipc/piIdleReleaseWatcher.ts';
import {
  createOrcaIdleReleaseWatcher,
  createOrcaIdleReleaseWorkerStore,
  createOrcaIdleRuntimeClose,
} from '../../../desktop/src/main/maker-ipc/orcaIdleReleaseWatcher.ts';
import {
  hasIdleReleaseQueuedWork,
  hasPendingIdleReleaseInput,
  hasScheduledIdleReleaseAutoResume,
  type IdleReleaseInputCoordinator,
} from '../../../desktop/src/main/maker-ipc/idleReleaseInputGates.ts';
import { getClaudeSessionBackgroundActivity } from '../../../desktop/src/main/maker-host/claude-session-background-activity.ts';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { withRehydrateCloseSuppressed } from '../../../desktop/src/main/maker-host/rehydrateCloseSuppression.ts';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createLogger } from '../../../desktop/src/main/logger.ts';

const log = createLogger('host-idle-release');

export function createHostIdleRelease(deps: {
  coordinator: IdleReleaseInputCoordinator;
  getMaker(): Maker | null | undefined;
  isTurnPendingCompletion(sessionId: string): boolean;
  hasPendingInteraction(sessionId: string): boolean;
  hasPendingCredentialSwitch?(sessionId: string): boolean;
  readClaudeMinutes(): number;
  automaticMemoryPressure?: ClaudeIdleReleaseDeps['memoryPressure'];
  readOrcaWorkerIdleMinutes(): number | Promise<number>;
  hasPendingOrcaWorkerReport(sessionId: string): boolean;
  assertOrcaWriteAllowed(): void;
  publishOrcaWorkerChanged(leadSessionId: string): void;
  clock?: { monotonic(): number; wall(): number };
}) {
  const { coordinator } = deps;
  const wall = deps.clock ? () => deps.clock!.wall() : Date.now;
  const maker = () => {
    const current = deps.getMaker();
    if (!current) throw new Error('agent runtime is not ready');
    return current;
  };
  const makerPorts = {
    closeSessionIfCurrent: ((...args) => maker().closeSessionIfCurrent(...args)) as Maker['closeSessionIfCurrent'],
  };
  const listSessions = () => deps.getMaker()?.listActiveSessions() ?? [];
  const getSession = (id: string) => deps.getMaker()?.getSession(id);
  const hasPendingInput = (id: string) => hasPendingIdleReleaseInput(coordinator, id);
  const pendingCredentialSwitch = (id: string) => deps.hasPendingCredentialSwitch?.(id) === true;
  const close = createIdleReleaseRuntimeClose(makerPorts, withRehydrateCloseSuppressed);
  const isHostBusyWithClaudeActivity = (id: string) => deps.isTurnPendingCompletion(id)
    || deps.hasPendingInteraction(id)
    || Boolean(getClaudeSessionBackgroundActivity(id))
    || hasIdleReleaseQueuedWork(coordinator, id)
    || pendingCredentialSwitch(id);

  const isOrdinaryTask = (sql: string) => createOrdinaryIdleReleaseTaskCheck(getDbClient, sql);
  const isBotBound = createBotBoundIdleReleaseCheck(getDbClient);
  const hasInFlightBotInput = (id: string) => hasPendingImSessionInput(id);
  const claude = createClaudeIdleReleaseWatcher({
    listSessions, getSession,
    readMinutes: deps.readClaudeMinutes,
    isOrdinaryTask: isOrdinaryTask(ORDINARY_CLAUDE_TASK_SQL),
    isBotBound,
    hasPendingInput,
    hasInFlightBotInput,
    isHostBusy: isHostBusyWithClaudeActivity,
    withLock: withSendToSessionLock,
    close,
    now: wall,
    released: (sessionId, idleMs, pressure) => log.info('claudeIdleWatcher: released idle runtime', { sessionId, idleMs, ...pressure }),
    warn: (message) => log.warn(message),
  });
  const codex = createClaudeIdleReleaseWatcher({
    agentKind: 'codex',
    listSessions, getSession,
    readMinutes: () => DEFAULT_CODEX_IDLE_RELEASE_MINUTES,
    memoryPressure: deps.automaticMemoryPressure,
    isOrdinaryTask: isOrdinaryTask(ORDINARY_CODEX_TASK_SQL),
    isBotBound,
    hasPendingInput,
    hasInFlightBotInput,
    isHostBusy: (id) => deps.isTurnPendingCompletion(id)
      || deps.hasPendingInteraction(id)
      || hasIdleReleaseQueuedWork(coordinator, id)
      || pendingCredentialSwitch(id),
    withLock: withSendToSessionLock,
    close,
    now: wall,
    released: (sessionId, idleMs, pressure) => log.info('codexIdleWatcher: released idle runtime', { sessionId, idleMs, ...pressure }),
    warn: (message) => log.warn(message),
  });
  const pluginEngine = createClaudeIdleReleaseWatcher({
    agentKind: 'acp',
    listSessions, getSession,
    readMinutes: () => DEFAULT_PLUGIN_ENGINE_IDLE_RELEASE_MINUTES,
    memoryPressure: deps.automaticMemoryPressure,
    isOrdinaryTask: isOrdinaryTask(ORDINARY_PLUGIN_ENGINE_TASK_SQL),
    isBotBound,
    hasPendingInput,
    hasInFlightBotInput,
    isHostBusy: (id) => deps.isTurnPendingCompletion(id)
      || deps.hasPendingInteraction(id)
      || hasIdleReleaseQueuedWork(coordinator, id)
      || pendingCredentialSwitch(id),
    hasPendingInteraction: (id) => deps.hasPendingInteraction(id),
    withLock: withSendToSessionLock,
    close,
    now: wall,
    released: (sessionId, idleMs, pressure) => log.info('pluginEngineIdleWatcher: released idle runtime', { sessionId, idleMs, ...pressure }),
    warn: (message) => log.warn(message),
  });
  const pi = createPiIdleReleaseWatcher({
    closeSession: createPiIdleReleaseClose(makerPorts, withRehydrateCloseSuppressed),
    readIdleReleaseMinutes: () => DEFAULT_PI_IDLE_RELEASE_MINUTES,
    ...createPiIdleReleaseCandidateQueries(getDbClient, listSessions),
    getSession: (sessionId) => getSession(sessionId) ?? null,
    withSessionLock: withSendToSessionLock,
    hasPendingInput,
    hasScheduledAutoResume: (sessionId) => hasScheduledIdleReleaseAutoResume(coordinator, sessionId),
    now: wall,
    timer: { setInterval, clearInterval },
    log,
  });

  const orcaWorkerStore = createOrcaIdleReleaseWorkerStore(getDbClient, listSessions);
  const closeOrcaWorkerRuntime = createOrcaIdleRuntimeClose({
    getSession: (id) => maker().getSession(id),
    closeSessionIfCurrent: makerPorts.closeSessionIfCurrent,
  }, withRehydrateCloseSuppressed);
  const orca = createOrcaIdleReleaseWatcher({
    readIdleReleaseMinutes: deps.readOrcaWorkerIdleMinutes,
    listCandidates: orcaWorkerStore.listCandidates,
    readCandidate: orcaWorkerStore.readCandidate,
    getSession: (sessionId) => getSession(sessionId) ?? null,
    withSessionLock: withSendToSessionLock,
    hasPendingInput,
    isHostBusy: (id) => isHostBusyWithClaudeActivity(id) || deps.hasPendingOrcaWorkerReport(id),
    markReleased: async (candidate, releasedAt) => {
      deps.assertOrcaWriteAllowed();
      return await orcaWorkerStore.markReleased(candidate, releasedAt);
    },
    touchWorker: async (candidate, updatedAt) => {
      deps.assertOrcaWriteAllowed();
      await orcaWorkerStore.touchWorker(candidate, updatedAt);
    },
    closeSession: async (sessionId) => {
      deps.assertOrcaWriteAllowed();
      return await closeOrcaWorkerRuntime(sessionId);
    },
    broadcastWorkerChanged: deps.publishOrcaWorkerChanged,
    now: wall,
    timer: { setInterval, clearInterval },
    log,
  });

  return {
    start() { pi.start(); claude.start(); codex.start(); pluginEngine.start(); orca.start(); },
    stop() { claude.stop(); codex.stop(); pluginEngine.stop(); pi.stop(); orca.stop(); },
    async scanNow() {
      await claude.scanNow(); await codex.scanNow(); await pluginEngine.scanNow(); await pi.scanNow(); await orca.scanNow();
    },
  };
}
