import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentStartupStoppedError } from '@cindy/maker-core';
import { openOwnerDatabase } from '../../localDb/startupCore.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../localDb/client/current.js';
import { messages, sessions } from '../../localDb/schema.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { createDbTransportError, DB_TRANSPORT_NOT_SENT } from '../../localDb/client/DbTransport.js';
import { assertTaskNotBusyForArchive, TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../../localDb/archiveBusyGuard.js';
import { restoreArchivedTaskForSend } from '../../localDb/archivedTaskRestore.js';
import { setSessionRouteLockImplementation } from '../../localDb/sessionRouteLock.js';
import {
  cleanupSessionRuntimeForTerminalStatus,
  setSessionRuntimeCleanup,
} from '../../localDb/sessionRuntimeCleanup.js';
import { WORKTREE_PROVISIONING_LOCK_ID } from '../../../shared/worktreeProvisioning.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { CodexAccountReadDeferred } from '../../subscription-accounts/accountServiceError.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot } from '../../localDb/agentInputQueueSnapshots.js';
import { createQuietRunArchive } from '../../scheduler-host/quietRunArchiveCore.js';
import { createSchedulerQueueBridge } from '../schedulerQueueBridge.js';
import { createTurnNotificationRegistry } from '../turnNotificationState.js';
import { prepareDispatcherReply } from '../archivedDispatcherRestoreCore.js';
import { stripMainOnlySendOpts } from '../mobileClientPromptNote.js';
import { createMakerSendTransaction, SESSION_ACTIVE_VERIFIED, type MakerSendTransactionDeps } from '../makerSendTransaction.js';
import { withSendToSessionLock } from '../sendToSessionLock.js';
import { createSessionRuntimeCleanup } from '../sessionRuntimeProjection.js';
import { createWorkingDirectoryRecovery } from '../workingDirectoryRecovery.js';
import { createWorkingDirectoryPreflight } from '../workingDirectoryPreflight.js';
import { createInputEnqueueHarness } from './inputEnqueueHarness.js';
import { restoreArchivedSessionForSend } from '../../localDb/ipc/sessions.js';

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

async function flushUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await predicate())) {
    if (performance.now() >= deadline) throw new Error(`Condition not met within ${timeoutMs}ms`);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

interface ProbeCall {
  sessionId: string;
  text: unknown;
  workDir: string;
}

async function createDesktopArchiveFixture(options: {
  onBootstrap?: (opts: { id: string; workingDir: string }, attempt: number) => Promise<void>;
  autoFinishTurn?: boolean;
  managedWorktreeBase?: string;
  onManagedWorktreeCheck?: (sessionId: string, dir: string) => Promise<'ready' | 'retry' | 'gone'>;
} = {}) {
  vi.stubEnv('XDT_OFFICIAL_SHARED_PROFILE', '0');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-desktop-archive-'));
  const workDir = path.join(root, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });
  configureUserDataDir(root);
  const drizzleDir = fileURLToPath(new URL('../../../../drizzle/', import.meta.url));
  const vec = process.platform === 'darwin' ? 'vec0.dylib' : process.platform === 'win32' ? 'vec0.dll' : 'vec0.so';
  const sqliteVecExtPath = path.resolve(drizzleDir, '../native/sqlite-vec', process.platform + '-' + process.arch, vec);
  const opened = await openOwnerDatabase({
    userDataDir: root,
    ownerId: 'desktop-archive-owner',
    isPackaged: false,
    drizzleDir,
    sqliteVecExtPath,
  });
  const database = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => { if (opened.db.open) opened.db.close(); },
  });
  setCurrentDbClient(database, 'desktop-archive-owner');
  setSessionRouteLockImplementation(withSendToSessionLock);

  const liveSessions = new Map<string, {
    id: string;
    agentKind: 'codex';
    workDir: string;
    model: string;
    providerId: string;
    running: boolean;
    turnGen: number;
    isTurnRunning: () => boolean;
    getTurnGeneration: () => number;
    listBackgroundTasks: () => unknown[];
    setPermissionMode: () => void;
    setPlanMode: () => void;
    send: (msg: unknown, sendOpts?: { beforeProviderStart?: () => Promise<void>; onAccepted?: () => Promise<void> }) => Promise<void>;
    close: () => Promise<void>;
  }>();
  const probeCalls: ProbeCall[] = [];
  const activeQuietArchives = new Map<string, AgentInputQueuedMessage['quietArchiveOnSilentComplete']>();
  let bootstrapAttempts = 0;
  let restoreArchivedCalls = 0;
  let assertActiveCalls = 0;
  let msgSeq = 0;

  const workingDirectoryRecovery = createWorkingDirectoryRecovery();
  const checkWorkDirExists = options.managedWorktreeBase
    ? createWorkingDirectoryPreflight({
        workingDirectoryRecovery,
        statWorkingDirectory: dir => fs.promises.stat(dir),
        readBoundWorkingDir: async id => {
          const row = await readRow(id);
          return [liveSessions.get(id)?.workDir ?? null, row?.workingDir ?? null];
        },
        getUserDataPath: () => root,
        isCindyMakeWorktreePath: () => false,
        assertCindyMakeWorkspace: async () => {},
        getManagedWorktreeBasePath: () => options.managedWorktreeBase!,
        getManagedWorktreeReadinessForSession: async (id, dir) =>
          options.onManagedWorktreeCheck ? options.onManagedWorktreeCheck(id, dir) : 'ready',
        ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' as const }),
        findSimilarDirOnDisk: async () => null,
        listActiveSessions: () => [],
        emitWorkDirMissingError: () => {},
        workdirLog: quiet,
        log: quiet,
      })
    : async () => true;

  async function readRow(id: string) {
    const [row] = await database.drizzle
      .select({
        id: sessions.id,
        status: sessions.status,
        archivedAt: sessions.archivedAt,
        workingDir: sessions.workingDir,
        clearedAt: sessions.clearedAt,
        agentKind: sessions.agentKind,
        model: sessions.model,
        providerId: sessions.providerId,
        source: sessions.source,
        orcaRole: sessions.orcaRole,
        orcaRemoteLead: sessions.orcaRemoteLead,
      })
      .from(sessions)
      .where(eq(sessions.id, id))
      .limit(1);
    return row ?? null;
  }

  async function readUserMessages(id: string) {
    return database.drizzle
      .select({ id: messages.id, clientId: messages.clientId, content: messages.content })
      .from(messages)
      .where(and(eq(messages.sessionId, id), eq(messages.role, 'user')))
      .all();
  }

  const persistUserMessage = async (sessionId: string, content: unknown, clientId?: string) => {
    const id = 'msg-' + (++msgSeq);
    await database.drizzle.insert(messages).values({
      id,
      sessionId,
      role: 'user',
      content: typeof content === 'string' ? content : JSON.stringify(content),
      clientId: clientId ?? id,
      createdAt: Date.now(),
    }).run();
    return { id };
  };

  const owner = getCurrentDbClientSnapshot();
  const restoreArchivedSessionForSend = async (
    sessionId: string,
    opts: { routeLockHeld?: boolean; signal?: AbortSignal } = {},
  ) => {
    restoreArchivedCalls += 1;
    await restoreArchivedTaskForSend(sessionId, opts, {
      patchSessionMetaInDb: async (id) => {
        await database.tx('sessions.setStatus', { sessionIds: [id], status: 'active' });
      },
      captureOwnerScope: () => owner,
      isOwnerScopeCurrent: scope => scope === getCurrentDbClientSnapshot(),
    });
  };

  const assertSessionActiveForSend = async (sessionId: string) => {
    assertActiveCalls += 1;
    const row = await readRow(sessionId);
    if (row?.status === 'deleted') throwIpcError('NOT_FOUND', 'Session does not exist');
    if (row && row.status !== 'active') throwIpcError('PRECONDITION_FAILED', 'Task is archived and cannot execute');
  };

  const txDeps: Partial<MakerSendTransactionDeps> = {
    getResolvedMainLocale: () => 'zh-CN',
    getMainClassicalStyle: () => 'prose',
    readMcpAppModelContext: async () => ({ text: '', async assertCurrent() {}, consume() {} }),
    readScheduledPermissions: async () => ({ permissionMode: 'bypassPermissions', planModeEnabled: false }),
    getSession: id => liveSessions.get(id) as never,
    closeSession: async id => { liveSessions.delete(id); },
    closeSessionIfCurrent: async id => { liveSessions.delete(id); },
    preflightBotRuntimeResources: async () => {},
    getSessionMeta: async id => {
      const row = await readRow(id);
      if (!row) return null;
      return {
        id: row.id,
        agentKind: 'codex',
        workingDir: row.workingDir ?? workDir,
        model: row.model ?? 'gpt-5.4',
        providerId: row.providerId ?? 'openai',
        permissionMode: 'bypassPermissions',
      } as never;
    },
    readSessionWorkingDirFromDb: async id => (await readRow(id))?.workingDir ?? null,
    readSessionWorkingDirState: async id => {
      const row = await readRow(id);
      return { exists: row !== null, workingDir: row?.workingDir ?? null };
    },
    readWorkingDirectoryRecoveryCreateOpts: async id => {
      const row = await readRow(id);
      return { agentKind: 'codex', workingDir: row?.workingDir ?? workDir, model: row?.model ?? 'gpt-5.4' };
    },
    readSessionExtraDirsFromDb: async () => [],
    readSessionWritableDirsFromDb: async () => [],
    readAutoReviewHistory: async () => [],
    restoreArchivedSessionForSend,
    assertSessionActiveForSend,
    checkWorkDirExists: checkWorkDirExists as never,
    statDirectory: dir => fs.promises.stat(dir),
    isOrcaMcpHydrated: () => true,
    buildCreateOptsWithStderr: opts => opts,
    synthesizeOrcaVendorOptionsFromDb: async () => false,
    withRehydrateCloseSuppressed: async (_id, fn) => await fn(),
    resolveRecoveredWorkingDir: (id, dir) => workingDirectoryRecovery.resolve(id, dir),
    peekWorkingDirectoryRecoveryNote: (id, dir) => workingDirectoryRecovery.peek(id, dir),
    consumeWorkingDirectoryRecoveryNote: (id, note) => workingDirectoryRecovery.consume(id, note),
    applyPendingAgentSwitch: async () => {},
    ensureRemoteReadyForSessionStart: async () => {},
    prepareSendUserMessage: async (_id, msg) => msg as never,
    createDbMessage: async (id, input) => { await persistUserMessage(id, input.content, input.clientId); },
    linkPiUserEntry: async () => true,
    previewUserPrompt: () => {},
    dispatchUserPromptPreview: () => {},
    commitUserPromptPreview: () => {},
    rollbackUserPromptPreview: () => {},
    isSessionRunningError: () => false,
    markOrcaRoleIfNeeded: async () => {},
    broadcastSessionCreated: () => {},
    planOrcaRosterNote: async () => null,
    log: quiet as never,
    bootstrapSession: async (createOpts) => {
      bootstrapAttempts += 1;
      const attempt = bootstrapAttempts;
      const sid = createOpts.id!;
      const dir = workingDirectoryRecovery.resolve(sid, createOpts.workingDir || workDir);
      if (options.onBootstrap) {
        await options.onBootstrap({ id: sid, workingDir: dir }, attempt);
      }
      const sess = {
        id: sid,
        agentKind: 'codex' as const,
        workDir: dir,
        model: createOpts.model ?? 'gpt-5.4',
        providerId: createOpts.providerId ?? 'openai',
        running: false,
        turnGen: 0,
        isTurnRunning: () => sess.running,
        getTurnGeneration: () => sess.turnGen,
        listBackgroundTasks: () => [],
        setPermissionMode: () => {},
        setPlanMode: () => {},
        send: async (msg: unknown, sendOpts?: { beforeProviderStart?: () => Promise<void>; onAccepted?: () => Promise<void> }) => {
          await sendOpts?.beforeProviderStart?.();
          sess.turnGen += 1;
          sess.running = true;
          await sendOpts?.onAccepted?.();
          probeCalls.push({ sessionId: sess.id, text: msg, workDir: sess.workDir });
          if (options.autoFinishTurn !== false) {
            queueMicrotask(() => {
              sess.running = false;
              activeQuietArchives.delete(sess.id);
              coordinator.onTurnEvent(sess.id, { type: 'done', source: 'codex', data: {} } as never);
            });
          }
        },
        close: async () => { sess.running = false; liveSessions.delete(sess.id); },
      };
      liveSessions.set(sess.id, sess);
      return { session: sess as never, didInjectOrcaInstructions: false, didInjectProjectContext: false };
    },
  };

  const { sendToAgentAccepted: sendToAgentAcceptedUnlocked } = createMakerSendTransaction(txDeps as MakerSendTransactionDeps);

  const sendToAgentAccepted = async (
    sessionId: string,
    message: Parameters<typeof sendToAgentAcceptedUnlocked>[1],
    createOpts: Parameters<typeof sendToAgentAcceptedUnlocked>[2],
    sendOpts?: Parameters<typeof sendToAgentAcceptedUnlocked>[3],
  ) => withSendToSessionLock(sessionId, async () => {
    const row = await readRow(sessionId);
    const skipArchivedRestore = (sendOpts as { skipArchivedRestore?: boolean } | undefined)?.skipArchivedRestore === true;
    if (skipArchivedRestore && row?.status && row.status !== 'active') {
      throwIpcError(
        row.status === 'deleted' ? 'NOT_FOUND' : 'PRECONDITION_FAILED',
        row.status === 'deleted' ? 'Session does not exist' : 'Task is archived and cannot execute',
      );
    }
    const nextSendOpts = row?.status === 'active'
      ? { ...(sendOpts as Record<string, unknown> | undefined), [SESSION_ACTIVE_VERIFIED]: true }
      : sendOpts;
    return sendToAgentAcceptedUnlocked(sessionId, message, createOpts, nextSendOpts as never);
  });

  const coordinator = new AgentInputCoordinator({
    sendToAgent: async (sessionId, message, createOpts, sendOpts) => {
      const result = await sendToAgentAccepted(sessionId, message, createOpts, {
        ...sendOpts,
        skipArchivedRestore: true,
      });
      return result.outcome;
    },
    onAcceptedQueuedMessage: async (sessionId, item) => {
      if (item.quietArchiveOnSilentComplete) activeQuietArchives.set(sessionId, item.quietArchiveOnSilentComplete);
    },
    steerToAgent: async () => {},
    abortSession: async id => {
      const sess = liveSessions.get(id);
      if (sess) sess.running = false;
    },
    isTurnRunning: id => Boolean(liveSessions.get(id)?.isTurnRunning()),
    isLiveSessionPresent: id => liveSessions.has(id),
    closeSessionForRebuild: async id => { liveSessions.delete(id); },
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex',
    getSdkSessionId: async () => undefined,
    createUserMessage: async (sessionId, input) => persistUserMessage(sessionId, input.content, input.clientId) as never,
    touchUserSend: async () => undefined as never,
    emitProjection: () => {},
  });

  const isBusyForArchive = (id: string) =>
    Boolean(liveSessions.get(id)?.isTurnRunning())
    || coordinator.hasActiveTurn(id);

  const cancelledProvisioningIds: string[] = [];
  const runtimeCleanup = createSessionRuntimeCleanup({
    cancelDeferredQuietArchive: () => {},
    cancelPendingRemoteStart: () => {},
    clearDeferredCredentialSelection: () => {},
    discardWorkingDirectoryRecovery: id => workingDirectoryRecovery.discard(id),
    onSessionArchived: id => coordinator.onSessionArchived(id),
    cancelWorktreeProvisioning: id => {
      cancelledProvisioningIds.push(id);
      coordinator.setInteractionLock(id, WORKTREE_PROVISIONING_LOCK_ID, false);
    },
    broadcastSessionRuntimeProjection: async () => {},
    log: quiet,
  });
  setSessionRuntimeCleanup(runtimeCleanup);

  async function archiveViaDesktopPath(id: string) {
    return withSendToSessionLock(id, async () => {
      assertTaskNotBusyForArchive(id, isBusyForArchive);
      await database.tx('sessions.setStatus', { sessionIds: [id], status: 'archived' });
      cleanupSessionRuntimeForTerminalStatus(id, 'archived');
    });
  }

  async function unarchiveViaDesktopPath(id: string) {
    return withSendToSessionLock(id, async () => {
      await database.tx('sessions.setStatus', { sessionIds: [id], status: 'active' });
    });
  }

  async function seedTask(id: string, extra: {
    status?: 'active' | 'archived';
    archivedAt?: number | null;
    workingDir?: string;
    createdBySession?: { kind: 'session'; sessionId: string } | null;
  } = {}) {
    const now = Date.now();
    await database.drizzle.insert(sessions).values({
      id,
      title: id,
      source: 'desktop',
      status: extra.status ?? 'active',
      workingDir: extra.workingDir ?? workDir,
      workspaceKind: 'project',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      permissionMode: 'bypassPermissions',
      createdAt: now,
      updatedAt: now,
      archivedAt: extra.archivedAt ?? null,
      createdBySession: extra.createdBySession ? JSON.stringify(extra.createdBySession) : null,
    }).run();
  }

  function makeQueuedItem(
    clientId: string,
    text: string,
    extra: {
      origin?: AgentInputQueuedMessage['origin'];
      silent?: true;
      quietArchiveOnSilentComplete?: AgentInputQueuedMessage['quietArchiveOnSilentComplete'];
      createOpts?: AgentInputQueuedMessage['createOpts'];
    } = {},
  ): AgentInputQueuedMessage {
    const dir = extra.createOpts?.workingDir ?? workDir;
    return {
      clientId,
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: 'bypassPermissions',
      workingDir: dir,
      text,
      persistedContent: text,
      chatMessage: { clientId, role: 'user', content: text },
      createOpts: extra.createOpts ?? {
        agentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        workingDir: dir,
        permissionMode: 'bypassPermissions',
      },
      ...(extra.origin ? { origin: extra.origin } : {}),
      ...(extra.silent ? { silent: extra.silent } : {}),
      ...(extra.quietArchiveOnSilentComplete ? { quietArchiveOnSilentComplete: extra.quietArchiveOnSilentComplete } : {}),
    };
  }

  const dispose = async () => {
    setSessionRuntimeCleanup(null);
    setSessionRouteLockImplementation(null);
    coordinator.disposeRemoteStartupRecoveries();
    for (const id of liveSessions.keys()) coordinator.clearSession(id);
    clearCurrentDbClient();
    await database.dispose();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    workDir,
    database,
    coordinator,
    sendToAgentAccepted,
    sendToAgentAcceptedUnlocked,
    restoreArchivedSessionForSend,
    archiveViaDesktopPath,
    unarchiveViaDesktopPath,
    isBusyForArchive,
    seedTask,
    makeQueuedItem,
    readRow,
    readUserMessages,
    probeCalls,
    activeQuietArchives,
    cancelledProvisioningIds,
    finishActiveTurn(id: string) {
      const sess = liveSessions.get(id);
      if (sess) sess.running = false;
      activeQuietArchives.delete(id);
      coordinator.onTurnEvent(id, { type: 'done', source: 'codex', data: {} } as never);
    },
    get restoreArchivedCalls() { return restoreArchivedCalls; },
    get assertActiveCalls() { return assertActiveCalls; },
    resetCounters() { restoreArchivedCalls = 0; assertActiveCalls = 0; },
    dispose,
  };
}

let activeFixture: Awaited<ReturnType<typeof createDesktopArchiveFixture>> | null = null;

afterEach(async () => {
  vi.useRealTimers();
  if (activeFixture) {
    const f = activeFixture;
    activeFixture = null;
    await f.dispose();
  }
});

describe('Desktop archive post-execution prevention', () => {
  it('holds pre-archive queued items and suppresses both CODEX_ACCOUNT_READ_RETRY and #26870 database-retry after archive', async () => {
    let failKind: 'codex-read' | 'db-timeout' | null = 'codex-read';
    const f = activeFixture = await createDesktopArchiveFixture({
      async onBootstrap(opts) {
        if (failKind === 'codex-read') {
          failKind = null;
          throw new AgentStartupStoppedError(new CodexAccountReadDeferred(Date.now() + 500));
        }
        if (failKind === 'db-timeout' && opts.id === 'desktop-db-retry') {
          failKind = null;
          throw createDbTransportError(DB_TRANSPORT_NOT_SENT, 'database busy before dispatch');
        }
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    await f.seedTask('desktop-codex-retry');
    f.coordinator.enqueue('desktop-codex-retry', f.makeQueuedItem('q-codex-old', 'old codex retry'));
    await flushUntil(() => Boolean(f.coordinator.getProjection('desktop-codex-retry').error?.includes('CODEX_ACCOUNT_READ_RETRY')));

    await f.archiveViaDesktopPath('desktop-codex-retry');
    await vi.advanceTimersByTimeAsync(1_000);

    expect((await f.readRow('desktop-codex-retry'))?.status).toBe('archived');
    expect(await f.readUserMessages('desktop-codex-retry')).toEqual([]);
    expect(f.probeCalls).toHaveLength(0);
    expect(f.restoreArchivedCalls).toBe(0);
    const codexProj = f.coordinator.getProjection('desktop-codex-retry');
    expect(codexProj.pendingQueue.map(i => ({ id: i.clientId, held: i.held }))).toEqual([
      { id: 'q-codex-old', held: true },
    ]);
    expect(codexProj.queuePaused).toBe(false);

    failKind = 'db-timeout';
    await f.seedTask('desktop-db-retry');
    f.coordinator.enqueue('desktop-db-retry', f.makeQueuedItem('q-db-old', 'old db retry'));
    await flushUntil(() => f.coordinator.getProjection('desktop-db-retry').recovery?.kind === 'queue-head');

    await f.archiveViaDesktopPath('desktop-db-retry');
    await vi.advanceTimersByTimeAsync(10_000);

    expect((await f.readRow('desktop-db-retry'))?.status).toBe('archived');
    expect(await f.readUserMessages('desktop-db-retry')).toEqual([]);
    expect(f.probeCalls).toHaveLength(0);
    expect(f.restoreArchivedCalls).toBe(0);
    expect(f.coordinator.getProjection('desktop-db-retry').pendingQueue.map(i => ({ id: i.clientId, held: i.held }))).toEqual([
      { id: 'q-db-old', held: true },
    ]);
  });

  it('rejects archive while a turn is preparing in hasActiveTurn and holds queued items before cancelling worktree provisioning', async () => {
    const enteredBootstrap = Promise.withResolvers<void>();
    const releaseBootstrap = Promise.withResolvers<void>();
    const f = activeFixture = await createDesktopArchiveFixture({
      autoFinishTurn: false,
      async onBootstrap(opts) {
        if (opts.id === 'desktop-preparing') {
          enteredBootstrap.resolve();
          await releaseBootstrap.promise;
        }
      },
    });

    await f.seedTask('desktop-preparing');
    f.coordinator.enqueue('desktop-preparing', f.makeQueuedItem('q-prep-1', 'preparing turn'));
    await enteredBootstrap.promise;

    expect(f.coordinator.hasActiveTurn('desktop-preparing')).toBe(true);
    const pendingArchive = f.archiveViaDesktopPath('desktop-preparing').catch(err => err);
    releaseBootstrap.resolve();
    const archiveErr = await pendingArchive;
    expect(archiveErr).toBeInstanceOf(Error);
    expect((archiveErr as { code?: string }).code).toBe('PRECONDITION_FAILED');
    expect((archiveErr as Error).message).toContain(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE);
    expect((await f.readRow('desktop-preparing'))?.status).toBe('active');
    expect(f.probeCalls.filter(c => c.sessionId === 'desktop-preparing')).toHaveLength(1);

    await f.seedTask('desktop-provisioning');
    f.coordinator.setInteractionLock('desktop-provisioning', WORKTREE_PROVISIONING_LOCK_ID, true);
    f.coordinator.enqueue('desktop-provisioning', f.makeQueuedItem('q-prov-1', 'queued behind worktree provisioning'));
    expect(f.coordinator.hasActiveTurn('desktop-provisioning')).toBe(false);

    await f.archiveViaDesktopPath('desktop-provisioning');
    await Promise.resolve();
    await Promise.resolve();

    expect(f.cancelledProvisioningIds).toContain('desktop-provisioning');
    expect((await f.readRow('desktop-provisioning'))?.status).toBe('archived');
    expect(await f.readUserMessages('desktop-provisioning')).toEqual([]);
    expect(f.probeCalls.filter(c => c.sessionId === 'desktop-provisioning')).toHaveLength(0);
    expect(f.coordinator.getProjection('desktop-provisioning').pendingQueue.map(i => ({ id: i.clientId, held: i.held }))).toEqual([
      { id: 'q-prov-1', held: true },
    ]);
  });

  it('wakes an archived task via real MAKER_INVOKE.INPUT_ENQUEUE explicit user input without replaying held old items, while automatic origin stays closed', async () => {
    const failedOnce = new Set<string>();
    const f = activeFixture = await createDesktopArchiveFixture({
      async onBootstrap(opts) {
        if (!failedOnce.has(opts.id)) {
          failedOnce.add(opts.id);
          throw new AgentStartupStoppedError(new CodexAccountReadDeferred(Date.now() + 200));
        }
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    await f.seedTask('desktop-user-wake');
    f.coordinator.enqueue('desktop-user-wake', f.makeQueuedItem('q-old-retry', 'old retry before archive'));
    await flushUntil(() => Boolean(f.coordinator.getProjection('desktop-user-wake').error?.includes('CODEX_ACCOUNT_READ_RETRY')));
    await f.archiveViaDesktopPath('desktop-user-wake');
    await vi.advanceTimersByTimeAsync(400);

    const autoRemoteHarness = createInputEnqueueHarness(f.coordinator, {
      remote: true,
      getInputSessionRow: async () => {
        const row = await f.readRow('desktop-user-wake');
        return { ...row!, clearedAt: row?.clearedAt ?? null };
      },
      restoreArchivedSessionForSend: f.restoreArchivedSessionForSend,
      withSendToSessionLock,
    });
    await autoRemoteHarness.enqueue({}, 'desktop-user-wake', f.makeQueuedItem('q-auto-orca', 'auto orca input', {
      origin: { kind: 'orca', senderSessionId: 'lead', senderLabel: 'Lead', displayText: 'auto orca input' },
    }));
    await flushUntil(() => Boolean(f.coordinator.getProjection('desktop-user-wake').error?.includes('Task is archived')));
    expect((await f.readRow('desktop-user-wake'))?.status).toBe('archived');
    expect(f.probeCalls).toHaveLength(0);
    f.coordinator.remove('desktop-user-wake', 'q-auto-orca');

    const localHarness = createInputEnqueueHarness(f.coordinator, {
      remote: false,
      observeLocalInputClearBoundary: async sid => {
        const row = await f.readRow(sid);
        return row ? { ...row, clearedAt: row.clearedAt ?? null } : null;
      },
      restoreArchivedSessionForSend: f.restoreArchivedSessionForSend,
      withSendToSessionLock,
    });
    await localHarness.enqueue({}, 'desktop-user-wake', f.makeQueuedItem('u-explicit-wake', 'explicit user wake'));
    await flushUntil(() => f.probeCalls.filter(c => c.sessionId === 'desktop-user-wake').length === 1);

    expect((await f.readRow('desktop-user-wake'))?.status).toBe('active');
    expect((await f.readUserMessages('desktop-user-wake')).map(u => u.clientId)).toEqual(['u-explicit-wake']);
    expect(f.coordinator.getProjection('desktop-user-wake').pendingQueue.map(i => ({ id: i.clientId, held: i.held }))).toEqual([
      { id: 'q-old-retry', held: true },
    ]);
  });

  it('leaves the old copy archived when its buddy moves while the task is being restored', async () => {
    const f = activeFixture = await createDesktopArchiveFixture({});
    await f.seedTask('moved-routine');
    await f.archiveViaDesktopPath('moved-routine');
    let shadowed = false;
    const harness = createInputEnqueueHarness(f.coordinator, {
      remote: true,
      getInputSessionRow: async () => {
        const row = await f.readRow('moved-routine');
        return { ...row!, clearedAt: null, source: 'bot', companion: { id: 'bot-1', role: 'routine' } };
      },
      isCompanionShadowed: () => shadowed,
      restoreArchivedSessionForSend: (sid, opts) => {
        shadowed = true;
        return restoreArchivedSessionForSend(sid, opts);
      },
      withSendToSessionLock,
    });

    const outcome = await harness.enqueue({}, 'moved-routine', f.makeQueuedItem('u-moved', 'Hello'))
      .then(() => 'accepted', (error: Error) => error.message);

    expect({ outcome, status: (await f.readRow('moved-routine'))?.status })
      .toEqual({ outcome: 'Session is not active', status: 'archived' });
    expect(f.coordinator.getProjection('moved-routine').pendingQueue).toEqual([]);
    expect(f.probeCalls).toHaveLength(0);
  });

  it('delivers #24766 and #26093 child task replies to archived dispatchers without replaying held pre-archive items', async () => {
    const failedOnce = new Set<string>();
    const f = activeFixture = await createDesktopArchiveFixture({
      autoFinishTurn: false,
      async onBootstrap(opts) {
        if (!failedOnce.has(opts.id)) {
          failedOnce.add(opts.id);
          throw new AgentStartupStoppedError(new CodexAccountReadDeferred(Date.now() + 200));
        }
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    for (const [dispatcherId, clearArchivedAt] of [
      ['dispatcher-24766', false],
      ['dispatcher-26093-no-ts', true],
    ] as const) {
      await f.seedTask(dispatcherId);
      await f.seedTask('child-' + dispatcherId, {
        createdBySession: { kind: 'session', sessionId: dispatcherId },
      });
      f.coordinator.enqueue(dispatcherId, f.makeQueuedItem('old-' + dispatcherId, 'old queued retry'));
      await flushUntil(() => Boolean(f.coordinator.getProjection(dispatcherId).error?.includes('CODEX_ACCOUNT_READ_RETRY')));
      await f.archiveViaDesktopPath(dispatcherId);
      if (clearArchivedAt) {
        await f.database.drizzle.update(sessions).set({ archivedAt: null }).where(eq(sessions.id, dispatcherId)).run();
      }
      await vi.advanceTimersByTimeAsync(400);

      const firstReply = await prepareDispatcherReply(
        {
          senderSessionId: 'child-' + dispatcherId,
          targetSessionId: dispatcherId,
          answersCurrentDispatch: true,
          senderVerified: true,
        },
        {
          db: () => f.database,
          readTarget: id => f.readRow(id),
          pendingQuietArchive: id => [
            f.activeQuietArchives.get(id),
            ...f.coordinator.getQueueControlSnapshot(id).pendingQueue.map(item => item.quietArchiveOnSilentComplete),
          ].find(policy => policy?.createdForSilentDispatch === false),
          restoreArchived: id => f.restoreArchivedSessionForSend(id, { routeLockHeld: true }),
          onRestoreFailed: err => { throw err; },
          now: Date.now,
        },
      );
      expect(firstReply?.restored).toBe(true);
      expect(firstReply?.quietArchive.createdForSilentDispatch).toBe(false);

      f.coordinator.enqueue(dispatcherId, f.makeQueuedItem('reply-1-' + dispatcherId, 'first child reply', {
        silent: true,
        quietArchiveOnSilentComplete: firstReply!.quietArchive,
      }));
      await flushUntil(() => f.probeCalls.filter(c => c.sessionId === dispatcherId).length === 1);

      const secondReply = await prepareDispatcherReply(
        {
          senderSessionId: 'child-' + dispatcherId,
          targetSessionId: dispatcherId,
          answersCurrentDispatch: true,
          senderVerified: true,
        },
        {
          db: () => f.database,
          readTarget: id => f.readRow(id),
          pendingQuietArchive: id => [
            f.activeQuietArchives.get(id),
            ...f.coordinator.getQueueControlSnapshot(id).pendingQueue.map(item => item.quietArchiveOnSilentComplete),
          ].find(policy => policy?.createdForSilentDispatch === false),
          restoreArchived: id => f.restoreArchivedSessionForSend(id, { routeLockHeld: true }),
          onRestoreFailed: err => { throw err; },
          now: Date.now,
        },
      );
      expect(secondReply?.restored).toBe(false);
      expect(secondReply?.quietArchive).toEqual(firstReply!.quietArchive);

      f.coordinator.enqueue(dispatcherId, f.makeQueuedItem('reply-2-' + dispatcherId, 'second child reply', {
        silent: true,
        quietArchiveOnSilentComplete: secondReply!.quietArchive,
      }));
      f.finishActiveTurn(dispatcherId);

      await flushUntil(() => f.probeCalls.filter(c => c.sessionId === dispatcherId).length === 2);
      f.finishActiveTurn(dispatcherId);
      expect((await f.readUserMessages(dispatcherId)).map(u => u.clientId)).toEqual([
        'reply-1-' + dispatcherId,
        'reply-2-' + dispatcherId,
      ]);
      expect(f.coordinator.getProjection(dispatcherId).pendingQueue.map(i => ({ id: i.clientId, held: i.held }))).toEqual([
        { id: 'old-' + dispatcherId, held: true },
      ]);
    }
  });

  it('rearchives a silent dispatcher only when memory and SQLite contain just the prior held inputs', async () => {
    const f = activeFixture = await createDesktopArchiveFixture();
    const id = 'dispatcher-with-held-input';
    await f.seedTask(id);
    f.coordinator.setInteractionLock(id, WORKTREE_PROVISIONING_LOCK_ID, true);
    f.coordinator.enqueue(id, f.makeQueuedItem('prior', 'pending before archive'));
    await f.archiveViaDesktopPath(id);
    const reply = await prepareDispatcherReply({
      targetSessionId: id, senderSessionId: 'child', answersCurrentDispatch: true, senderVerified: true,
    }, {
      db: () => f.database, readTarget: f.readRow, pendingQuietArchive: () => undefined,
      restoreArchived: sid => f.restoreArchivedSessionForSend(sid, { routeLockHeld: true }),
      onRestoreFailed: error => { throw error; }, now: Date.now,
    });
    const pendingQueue = (sid: string) => f.coordinator.getQueueControlSnapshot(sid).pendingQueue;
    const registry = createTurnNotificationRegistry({ pendingQueue });
    registry.beginTurn(id, { mode: 'silent', presetSilent: true, quietArchive: reply!.quietArchive });
    const policy = registry.settleTurn(id, 'done').quietArchive!;
    expect(policy.priorHeldClientIds).toEqual(new Set(['prior']));
    const bridge = createSchedulerQueueBridge({
      coordinator: f.coordinator,
      isSessionBusy: (sid, held) => f.coordinator.shouldQueueNewTurn(sid, false, held),
      getSessionMeta: async () => null, getSessionRowSnapshot: async () => null, createId: () => 'unused',
      preparations: new Map(), discardWatchers: new Map(), enqueue: async () => { throw new Error('unexpected enqueue'); },
    });
    expect(bridge.isSessionBusy(id)).toBe(true);
    expect(bridge.hasPendingInput(id)).toBe(true);
    const archive = createQuietRunArchive({
      priorHeldClientIds: policy.priorHeldClientIds,
      isBusy: sid => bridge.isSessionBusy(sid, policy.priorHeldClientIds),
      hasPendingInput: sid => bridge.hasPendingInput(sid, policy.priorHeldClientIds),
      getLiveSession: () => null, lastUserActionAt: () => null, hasInflightScheduledRun: () => false,
      async writeArchive(sid, { beforeWrite, archivedAt }) {
        beforeWrite();
        await f.database.tx('sessions.setTerminalStatus', { sessionId: sid, status: 'archived', archivedAt });
      },
    });
    const settle = () => archive.archiveIfUntouched(id, policy.startedAtMs, policy.priorArchivedAt);
    await saveAgentInputQueueSnapshot(id, [...pendingQueue(id), f.makeQueuedItem('new', 'later')]);
    await settle();
    expect((await f.readRow(id))?.status).toBe('active');
    await saveAgentInputQueueSnapshot(id, [...pendingQueue(id)]);
    await settle();
    expect((await f.readRow(id))?.status).toBe('archived');
    expect((await loadAgentInputQueueSnapshotState(id)).items).toMatchObject([{ clientId: 'prior', held: true }]);
    expect(f.probeCalls).toHaveLength(0);
  });

  it('restores an existing recycled worktree on explicit user wake without replaying held pre-archive items', async () => {
    let failedFirst = false;
    const restoredWorktreeCalls: Array<{ id: string; dir: string }> = [];
    const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wt-base-'));
    const existingWorktreeDir = path.join(baseRoot, 'task-wt-1');
    fs.mkdirSync(existingWorktreeDir, { recursive: true });
    try {
      const f = activeFixture = await createDesktopArchiveFixture({
        managedWorktreeBase: baseRoot,
        async onManagedWorktreeCheck(id, dir) {
          restoredWorktreeCalls.push({ id, dir });
          fs.mkdirSync(dir, { recursive: true });
          return 'ready';
        },
        async onBootstrap() {
          if (!failedFirst) {
            failedFirst = true;
            throw new AgentStartupStoppedError(new CodexAccountReadDeferred(Date.now() + 200));
          }
        },
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      await f.seedTask('desktop-wt-task', { workingDir: existingWorktreeDir });
      f.coordinator.enqueue('desktop-wt-task', f.makeQueuedItem('q-wt-old', 'old worktree retry', {
        createOpts: {
          agentKind: 'codex',
          model: 'gpt-5.4',
          providerId: 'openai',
          workingDir: existingWorktreeDir,
          permissionMode: 'bypassPermissions',
        },
      }));
      await flushUntil(() => Boolean(f.coordinator.getProjection('desktop-wt-task').error?.includes('CODEX_ACCOUNT_READ_RETRY')));

      await f.archiveViaDesktopPath('desktop-wt-task');
      restoredWorktreeCalls.length = 0;
      fs.rmSync(existingWorktreeDir, { recursive: true, force: true });
      expect(fs.existsSync(existingWorktreeDir)).toBe(false);
      await vi.advanceTimersByTimeAsync(400);
      expect(restoredWorktreeCalls).toHaveLength(0);

      const localHarness = createInputEnqueueHarness(f.coordinator, {
        remote: false,
        observeLocalInputClearBoundary: async sid => {
          const row = await f.readRow(sid);
          return row ? { ...row, clearedAt: row.clearedAt ?? null } : null;
        },
        restoreArchivedSessionForSend: f.restoreArchivedSessionForSend,
        withSendToSessionLock,
      });
      await localHarness.enqueue({}, 'desktop-wt-task', f.makeQueuedItem('u-wt-new', 'wake worktree task', {
        createOpts: {
          agentKind: 'codex',
          model: 'gpt-5.4',
          providerId: 'openai',
          workingDir: existingWorktreeDir,
          permissionMode: 'bypassPermissions',
        },
      }));
      await flushUntil(() => f.probeCalls.filter(c => c.sessionId === 'desktop-wt-task').length === 1);

      expect(restoredWorktreeCalls).toEqual([{ id: 'desktop-wt-task', dir: existingWorktreeDir }]);
      expect(fs.existsSync(existingWorktreeDir)).toBe(true);
      expect(f.probeCalls[0].workDir).toBe(existingWorktreeDir);
      expect((await f.readUserMessages('desktop-wt-task')).map(u => u.clientId)).toEqual(['u-wt-new']);
      expect(f.coordinator.getProjection('desktop-wt-task').pendingQueue.map(i => ({ id: i.clientId, held: i.held }))).toEqual([
        { id: 'q-wt-old', held: true },
      ]);
    } finally {
      fs.rmSync(baseRoot, { recursive: true, force: true });
    }
  });

  it('never accepts an active-session proof from serialized send options', async () => {
    const f = activeFixture = await createDesktopArchiveFixture();
    const id = 'desktop-untrusted-proof';
    await f.seedTask(id, { status: 'archived', archivedAt: Date.now() - 1000 });
    const raw = { sessionActiveVerified: true, skipArchivedRestore: true, silent: true };
    expect(stripMainOnlySendOpts(raw)).toEqual({ silent: true });
    await expect(f.sendToAgentAcceptedUnlocked(id, 'stale retry', undefined, raw))
      .rejects.toThrow('Task is archived and cannot execute');
    expect(f.assertActiveCalls).toBe(1);
    expect(f.probeCalls).toHaveLength(0);
    expect((await f.readRow(id))?.status).toBe('archived');
  });

  it('adds zero extra archive DB reads on normal active send and checks once when skipArchivedRestore runs without sessionActiveVerified', async () => {
    const f = activeFixture = await createDesktopArchiveFixture();
    await f.seedTask('desktop-normal-budget');
    f.resetCounters();

    f.coordinator.enqueue('desktop-normal-budget', f.makeQueuedItem('u-normal-1', 'normal active turn'));
    await flushUntil(() => f.probeCalls.filter(c => c.sessionId === 'desktop-normal-budget').length === 1);
    expect(f.restoreArchivedCalls).toBe(0);
    expect(f.assertActiveCalls).toBe(0);

    await f.seedTask('desktop-direct-archived', { status: 'archived', archivedAt: Date.now() - 1000 });
    f.resetCounters();
    await expect(
      f.sendToAgentAcceptedUnlocked('desktop-direct-archived', 'stale retry', {
        id: 'desktop-direct-archived',
        agentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        workingDir: f.workDir,
        permissionMode: 'bypassPermissions',
      }, { skipArchivedRestore: true }),
    ).rejects.toThrow('Task is archived and cannot execute');
    expect(f.restoreArchivedCalls).toBe(0);
    expect(f.assertActiveCalls).toBe(1);
  });

  it('keeps queued startup blocked by hasActiveTurn and rejects direct delivery if archive succeeds after 5-minute sendToSessionLock bail-out', async () => {
    const enteredQueued = Promise.withResolvers<void>();
    const releaseQueued = Promise.withResolvers<void>();
    const enteredDirect = Promise.withResolvers<void>();
    const releaseDirect = Promise.withResolvers<void>();
    const f = activeFixture = await createDesktopArchiveFixture({
      autoFinishTurn: false,
      async onBootstrap(opts) {
        if (opts.id === 'desktop-bailout-queued') {
          enteredQueued.resolve();
          await releaseQueued.promise;
        }
        if (opts.id === 'desktop-bailout-direct') {
          enteredDirect.resolve();
          await releaseDirect.promise;
        }
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    await f.seedTask('desktop-bailout-queued');
    f.coordinator.enqueue('desktop-bailout-queued', f.makeQueuedItem('q-bail-1', 'queued startup stalled over 5m'));
    await enteredQueued.promise;
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);

    expect(f.coordinator.hasActiveTurn('desktop-bailout-queued')).toBe(true);
    await expect(f.archiveViaDesktopPath('desktop-bailout-queued')).rejects.toThrow(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE);
    expect((await f.readRow('desktop-bailout-queued'))?.status).toBe('active');
    releaseQueued.resolve();
    await flushUntil(() => f.probeCalls.filter(c => c.sessionId === 'desktop-bailout-queued').length === 1);
    f.finishActiveTurn('desktop-bailout-queued');

    await f.seedTask('desktop-bailout-direct');
    f.resetCounters();
    const directSend = f.sendToAgentAccepted('desktop-bailout-direct', 'direct startup stalled over 5m', {
      id: 'desktop-bailout-direct',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      workingDir: f.workDir,
      permissionMode: 'bypassPermissions',
    }, {});
    await enteredDirect.promise;
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000);

    await f.archiveViaDesktopPath('desktop-bailout-direct');
    expect((await f.readRow('desktop-bailout-direct'))?.status).toBe('archived');

    releaseDirect.resolve();
    await expect(directSend).rejects.toThrow('Task is archived and cannot execute');
    expect((await f.readRow('desktop-bailout-direct'))?.status).toBe('archived');
    expect(await f.readUserMessages('desktop-bailout-direct')).toEqual([]);
    expect(f.probeCalls.filter(c => c.sessionId === 'desktop-bailout-direct')).toHaveLength(0);
    expect(f.assertActiveCalls).toBe(1);
  });
});
