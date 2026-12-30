import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { Maker } from '@cindy/maker-core';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { eq } from 'drizzle-orm';
import { commitVolatileAppSession, getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import {
  awaitAgentInputQueueSnapshotPersistence,
  loadAgentInputQueueSnapshotState,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { agentInputQueueSnapshots, botProfiles, botSessionLinks, messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import {
  drainSessionActiveTurnWrites,
  getRecoveryContextSnapshot,
  hasAssistantProgressAfterMessage,
  markSessionTurnEndedDurable,
  markSessionTurnStartedDurable,
} from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { DEVICE_INPUT_ORIGIN } from '../../../desktop/src/main/maker-ipc/mobileClientPromptNote.ts';
import {
  localTaskActionAuthDigest,
  type LocalTaskActionDeliveryBaseline,
} from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { sanitizeQueuedMessageForPersistence, type AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.ts';
import { createHostMessageStore } from '../message-store.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { createHostContextRecoveryWiring } from './context-recovery-wiring.ts';
import { createInputQueue } from './input-queue.mjs';

const TARGET = 'legacy-target-1';
const SENDER = 'legacy-sender-a';
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await flush();
  }
  throw new Error('waitFor timed out');
}

function legacyEmptyGroupReplyDigest(
  targetSessionId: string,
  item: AgentInputQueuedMessage,
  baseline: LocalTaskActionDeliveryBaseline,
): string {
  const stable = sanitizeQueuedMessageForPersistence(item);
  const origin = stable.origin;
  assert.ok(origin && origin.kind === 'session', 'legacy digest requires session origin');
  const originSummary = [
    'session',
    origin.senderSessionId,
    origin.senderBotId ?? null,
    origin.displayText ?? null,
    origin.groupThread ?? null,
    origin.groupRequest ?? null,
    null,
    origin.pluginReply ?? null,
    ...(origin.dispatchReceipt ? [['dispatch-receipt', origin.dispatchReceipt.status ?? null]] : []),
    ...(origin.groupReplyUnavailable === true ? [['group-reply-unavailable']] : []),
  ];
  const chatSummary = stable.chatMessage
    ? [
        stable.chatMessage.clientId,
        stable.chatMessage.role,
        stable.chatMessage.content,
        stable.chatMessage.images?.filter(image => !('base64' in image)) ?? null,
        stable.chatMessage.files ?? null,
        stable.chatMessage.quotesEncoded ?? null,
        stable.chatMessage.agentReferences ?? null,
        stable.chatMessage.pastedTextRanges ?? null,
        stable.chatMessage.slashCommandRanges ?? null,
      ]
    : null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        targetSessionId,
        stable.clientId,
        stable.text,
        [
          baseline.senderSessionId,
          baseline.senderClearedAt,
          baseline.senderClearBoundaryMs,
          baseline.senderBotId ?? null,
          baseline.orcaTeam ? [baseline.orcaTeam.teamId, baseline.orcaTeam.workerSessionId] : null,
        ],
        stable.persistedContent,
        stable.sessionRefs ?? null,
        stable.sessionRefDevices ?? null,
        stable.mentions ?? null,
        stable.agentReferences ?? null,
        chatSummary,
        originSummary,
        null,
        null,
        stable.autoReviewUserText ?? null,
        stable.silent === true,
        stable.toolsDisabled === true,
        stable.feishuCardReply ?? null,
        stable.feishuGuestScope ?? null,
        stable.sharedTaskAuthor ?? null,
      ]),
    )
    .digest('hex');
}

function makeLegacySessionQueuedItem(
  clientId: string,
  text: string,
  senderSessionId = SENDER,
  overrides: Partial<AgentInputQueuedMessage> = {},
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    chatMessage: { role: 'user', content: text, clientId },
    workingDir: '/tmp',
    model: 'fixture-model',
    effort: 'medium',
    permissionMode: 'default',
    hostAcceptedAtMs: 1_000,
    taskActionRequiresAuthorization: true,
    origin: { kind: 'session', senderSessionId, displayText: text },
    createOpts: { agentKind: 'claude-code', workingDir: '/tmp', model: 'fixture-model' },
    ...overrides,
  } as AgentInputQueuedMessage;
}

type FakeHandle = {
  id: string;
  agentKind: 'claude-code' | 'acp';
  model: string | undefined;
  resumeSessionId: string | undefined;
  closed: boolean;
  sent: unknown[];
  emit: (event: Record<string, unknown>) => void;
};

function createFakeMaker(
  t: TestContext,
  options: {
    agentKind?: 'claude-code' | 'acp';
    onStart?: (opts: { model?: string; resumeSessionId?: string }) => Promise<void> | void;
    onSend?: (handle: FakeHandle, msg: unknown, sendOpts: unknown) => Promise<void>;
  } = {},
) {
  const kind = options.agentKind ?? 'claude-code';
  const handles: FakeHandle[] = [];
  const makeAgent = (agentKind: 'claude-code' | 'acp') => ({
    capabilities: {
      switchModel: { supported: false, reason: 'not-implemented' },
      effort: { supported: false, reason: 'not-implemented' },
      setPermissionModeMidSession: { supported: false, reason: 'not-implemented' },
      rewind: { supported: false, reason: 'not-implemented' },
      memory: { supported: false, reason: 'not-implemented' },
      permissionModes: [],
    },
    startSession: async (opts: { model?: string; resumeSessionId?: string }) => {
      if (options.onStart) await options.onStart(opts);
      const eventsQueue: Array<Record<string, unknown>> = [];
      let wake: (() => void) | null = null;
      const closed = Promise.withResolvers<void>();
      const push = (event: Record<string, unknown>) => {
        eventsQueue.push(event);
        wake?.();
        wake = null;
      };
      const nativeId = `native-${agentKind}-${handles.length + 1}`;
      const handle: FakeHandle & {
        send: (msg: unknown, sendOpts: unknown) => Promise<void>;
        steer: () => Promise<void>;
        abort: () => Promise<void>;
        close: () => Promise<void>;
        events: () => AsyncGenerator<Record<string, unknown>>;
        getUsageSnapshot: () => undefined;
        setInteractionResolver: () => void;
      } = {
        id: nativeId,
        agentKind,
        model: opts.model,
        resumeSessionId: opts.resumeSessionId,
        closed: false,
        sent: [],
        send: async (msg: unknown, sendOpts: unknown) => {
          if (options.onSend) return options.onSend(handle, msg, sendOpts);
          handle.sent.push(msg);
        },
        steer: async () => {},
        abort: async () => {},
        close: async () => { handle.closed = true; closed.resolve(); wake?.(); },
        emit: (event: Record<string, unknown>) => push({ source: agentKind, ...event }),
        events: async function* () {
          yield { source: agentKind, type: 'session_init', data: { sessionId: nativeId } };
          while (!handle.closed) {
            if (eventsQueue.length > 0) { yield eventsQueue.shift()!; continue; }
            await Promise.race([new Promise<void>(resolve => { wake = resolve; }), closed.promise]);
          }
          while (eventsQueue.length > 0) yield eventsQueue.shift()!;
        },
        getUsageSnapshot: () => undefined,
        setInteractionResolver: () => {},
      };
      handles.push(handle);
      return handle;
    },
    dispose: async () => {},
  });
  const rows = new Map<string, Record<string, unknown>>();
  const storage = {
    create: async (meta: Record<string, unknown>) => {
      const row: Record<string, unknown> = { ...meta, createdAt: Date.now(), updatedAt: Date.now() };
      rows.set(String(row.id), row);
      return row;
    },
    get: async (id: string) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id: string, patch: Record<string, unknown>) => {
      const next = { ...rows.get(id), ...patch, updatedAt: Date.now() };
      rows.set(id, next);
      return next;
    },
    compareAndClearSdkSessionId: async () => false,
    delete: async (id: string) => { rows.delete(id); },
  };
  const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silent; } };
  const maker = new Maker({
    agents: {
      'claude-code': makeAgent('claude-code') as never,
      acp: makeAgent('acp') as never,
    },
    storage: storage as never,
    logger: silent as never,
  });
  t.after(() => maker.shutdown());
  return { maker, handles, kind };
}

const lifoTest = (name: string, fn: (t: TestContext) => Promise<void> | void) =>
  test(name, t => fn(lifoCleanup(t) as TestContext));

const openedDbsByRoot = new Map<string, Array<{ ownerId: string; db: { open: boolean } }>>();

async function openTestOwnerDb(t: TestContext, root: string, ownerId: string) {
  const profile = path.join(root, `profile-${ownerId}`);
  mkdirSync(profile, { recursive: true });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const tracked = openedDbsByRoot.get(root) ?? [];
  tracked.push({ ownerId, db: opened.db });
  openedDbsByRoot.set(root, tracked);
  const db = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => { opened.db.close(); },
  });
  t.after(() => {
    try { opened.db.close(); } catch {}
  });
  return { profile, handle: opened, db };
}

function insertSessionRow(
  db: ReturnType<typeof createDbClientForHandle>,
  id: string,
  workingDir: string,
  overrides: {
    agentKind?: string;
    model?: string;
    providerId?: string | null;
    sdkSessionId?: string | null;
    status?: string;
    clearedAt?: number | null;
  } = {},
) {
  const now = Date.now();
  db.drizzle.insert(sessions).values({
    id,
    title: id,
    agentKind: overrides.agentKind ?? 'claude-code',
    model: overrides.model ?? 'fixture-model',
    providerId: overrides.providerId ?? 'xd',
    sdkSessionId: overrides.sdkSessionId ?? null,
    status: overrides.status ?? 'active',
    clearedAt: overrides.clearedAt ?? null,
    workingDir,
    permissionMode: 'default',
    effort: 'medium',
    createdAt: now,
    updatedAt: now,
  } as never).run();
}

async function setupLegacyEnv(t: TestContext, ownerId = 'owner-legacy-a') {
  const shared = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  const root = mkdtempSync(path.join(tmpdir(), 'd2-legacy-queue-'));
  t.after(() => {
    const trackedDbs = openedDbsByRoot.get(root) ?? [];
    openedDbsByRoot.delete(root);
    assert.ok(trackedDbs.length > 0, `expected at least one tracked database under ${root}`);
    for (const entry of trackedDbs) {
      assert.equal(entry.db.open, false, `database ${entry.ownerId} must be closed before removing ${root}`);
    }
    rmSync(root, { recursive: true, force: true });
  });
  const workDir = path.join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  configureAppDataDir(path.join(root, 'app-data'));
  const opened = await openTestOwnerDb(t, root, ownerId);
  configureHostOwner({ userDataDir: opened.profile, ownerId });
  const previousSession = getActiveAppSession();
  commitVolatileAppSession('cloud', ownerId, true);
  setCurrentDbClient(opened.db, ownerId);

  t.after(async () => {
    await drainSessionActiveTurnWrites(TARGET).catch(() => {});
    clearCurrentDbClient();
    if (previousSession.mode === 'cloud' && !previousSession.dataOwnerId) {
      commitVolatileAppSession('local', null, false);
    } else {
      commitVolatileAppSession(previousSession.mode, previousSession.dataOwnerId, previousSession.mode === 'cloud');
    }
    if (shared === undefined) delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
    else process.env.XDT_OFFICIAL_SHARED_PROFILE = shared;
  });

  insertSessionRow(opened.db, SENDER, workDir);
  insertSessionRow(opened.db, TARGET, workDir);

  return {
    root,
    workDir,
    ownerId,
    ...opened,
    writeRawSnapshot(sessionId: string, rows: unknown[], targetDb = opened.db) {
      targetDb.drizzle
        .insert(agentInputQueueSnapshots)
        .values({ sessionId, payload: JSON.stringify(rows), updatedAt: Date.now() })
        .onConflictDoUpdate({
          target: agentInputQueueSnapshots.sessionId,
          set: { payload: JSON.stringify(rows), updatedAt: Date.now() },
        })
        .run();
    },
    readRawSnapshot(sessionId: string, targetDb = opened.db): unknown[] | null {
      const row = targetDb.drizzle
        .select({ payload: agentInputQueueSnapshots.payload })
        .from(agentInputQueueSnapshots)
        .where(eq(agentInputQueueSnapshots.sessionId, sessionId))
        .get();
      return row ? (JSON.parse(row.payload) as unknown[]) : null;
    },
    readMessages(sessionId: string, targetDb = opened.db) {
      return targetDb.drizzle.select().from(messages).where(eq(messages.sessionId, sessionId)).all();
    },
    readMarker(sessionId: string, targetDb = opened.db) {
      const row = targetDb.drizzle
        .select({ activeTurnStartedAt: sessions.activeTurnStartedAt, lastTurnEndedAt: sessions.lastTurnEndedAt })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get();
      return row ?? { activeTurnStartedAt: null, lastTurnEndedAt: null };
    },
  };
}

function createHostQueueForEnv(
  t: TestContext,
  maker: Maker,
  overrides: {
    readSession?: (id: string) => Promise<ReturnType<typeof getSessionRowSnapshotStrict>>;
    admitLocalRoute?: (opts: unknown) => Promise<void>;
    loadQueueSnapshot?: typeof loadAgentInputQueueSnapshotState;
    persistQueueSnapshot?: typeof saveAgentInputQueueSnapshot;
    markStarted?: typeof markSessionTurnStartedDurable;
    markEnded?: (sessionId: string, at: number, admission?: unknown, assertUndispatched?: () => void) => Promise<unknown>;
    readModelGroupAutoSwitchMode?: (id: string, opts: unknown) => Promise<string | null>;
    enableContextRecovery?: boolean;
  } = {},
) {
  const markStartedCounts = new Map<string, number>();
  const markEndedCounts = new Map<string, number>();
  const persistMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const events: unknown[] = [];
  const pendingHandoff = overrides.enableContextRecovery
    ? createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish: e => events.push(e), log: quiet })
    : undefined;
  const contextWiring = overrides.enableContextRecovery && pendingHandoff
    ? createHostContextRecoveryWiring({
        openKinds: new Set(['context-overflow']),
        pendingHandoff,
        getGraph: () => ({ maker, contextRecovery: { resolveVerifiedWindow: () => null, resolveHandoffWindow: async () => null } as never }),
        persistMessage,
        publish: (e: unknown) => events.push(e),
        log: quiet,
      })
    : {};

  const queue = createInputQueue({
    ...contextWiring,
    ...(pendingHandoff ? { pendingHandoff } : {}),
    ...(overrides.enableContextRecovery ? {
      hasAssistantProgressAfter: hasAssistantProgressAfterMessage,
      getRecoveryContextSnapshot,
    } : {}),
    getMaker: () => maker,
    hub: { publish: (e: unknown) => events.push(e) },
    getOwner: getCurrentDbClientSnapshot,
    readSession: overrides.readSession ?? (async (id: string) => getSessionRowSnapshotStrict(id)),
    admitLocalRoute: overrides.admitLocalRoute ?? (async () => {}),
    sent() {},
    persistMessage,
    persistQueueSnapshot: overrides.persistQueueSnapshot ?? saveAgentInputQueueSnapshot,
    loadQueueSnapshot: overrides.loadQueueSnapshot ?? loadAgentInputQueueSnapshotState,
    ...(overrides.readModelGroupAutoSwitchMode ? { readModelGroupAutoSwitchMode: overrides.readModelGroupAutoSwitchMode } : {}),
    markStarted: async (...args: Parameters<typeof markSessionTurnStartedDurable>) => {
      markStartedCounts.set(args[0], (markStartedCounts.get(args[0]) ?? 0) + 1);
      return (overrides.markStarted ?? markSessionTurnStartedDurable)(...args);
    },
    markEnded: async (sessionId: string, at: number, admission?: unknown, assertUndispatched?: () => void) => {
      markEndedCounts.set(sessionId, (markEndedCounts.get(sessionId) ?? 0) + 1);
      if (overrides.markEnded) return overrides.markEnded(sessionId, at, admission, assertUndispatched);
      return markSessionTurnEndedDurable(sessionId, at, assertUndispatched);
    },
  });
  const capturedOwner = getCurrentDbClientSnapshot();
  t.after(async () => {
    try {
      if (getCurrentDbClientSnapshot() === capturedOwner) await queue.dispose();
      else await queue.dispose().catch(() => {});
    } catch {}
    await drainSessionActiveTurnWrites(TARGET).catch(() => {});
  });
  return { queue, markStartedCounts, markEndedCounts, events, pendingHandoff };
}

lifoTest('legacy-auth-1: legitimate legacy ordinary queued message upgrades cleanly, normalizes snapshot, and dispatches exactly once across restart', async (t) => {
  const env = await setupLegacyEnv(t);
  const item = makeLegacySessionQueuedItem('legacy-ok-1', 'Run upgraded task', SENDER, {
    workingDir: env.workDir,
    createOpts: { agentKind: 'claude-code', workingDir: env.workDir, model: 'fixture-model' },
  });
  const baseline: LocalTaskActionDeliveryBaseline = {
    senderSessionId: SENDER,
    senderClearedAt: null,
    senderClearBoundaryMs: null,
  };
  const legacyDigest = legacyEmptyGroupReplyDigest(TARGET, item, baseline);
  const currentDigest = localTaskActionAuthDigest(TARGET, item, baseline);
  assert.notEqual(legacyDigest, currentDigest, 'test must exercise distinct pre-#25175 legacy digest');

  env.writeRawSnapshot(TARGET, [
    item,
    { type: 'local-task-action-auth', version: 1, clientId: item.clientId, auth: { ...baseline, textDigest: legacyDigest } },
    { type: 'queue-user-paused', version: 1 },
  ]);

  const firstMaker = createFakeMaker(t);
  const first = createHostQueueForEnv(t, firstMaker.maker);
  await first.queue.ensureQueueRestored(TARGET);
  assert.equal(first.queue.resumeRestoredQueueForStartup(TARGET), false, 'user-paused legacy queue must stay paused on startup');
  const firstProj = first.queue.projection(TARGET);
  assert.equal(firstProj.queuePaused, true);
  assert.deepEqual(firstProj.pendingQueue.map((row: { clientId: string }) => row.clientId), [item.clientId]);
  assert.equal('localTaskActionAuth' in (firstProj.pendingQueue[0] as Record<string, unknown>), false, 'auth metadata never leaks into projection');
  assert.equal(firstMaker.handles.length, 0);

  first.queue.refreshQueuedRoute(TARGET, { model: 'updated-model' });
  await first.queue.flushQueueSnapshots(TARGET);
  await awaitAgentInputQueueSnapshotPersistence(TARGET);
  const normalizedRows = env.readRawSnapshot(TARGET);
  assert.ok(normalizedRows, 'normalized snapshot must be persisted');
  assert.ok(
    normalizedRows.some(
      (entry: unknown) =>
        typeof entry === 'object'
        && entry !== null
        && (entry as { type?: string }).type === 'local-task-action-auth'
        && (entry as { auth?: { textDigest?: string } }).auth?.textDigest === currentDigest,
    ),
    're-persisted snapshot must carry normalized current digest',
  );
  await first.queue.dispose();

  const secondMaker = createFakeMaker(t);
  const second = createHostQueueForEnv(t, secondMaker.maker);
  await second.queue.ensureQueueRestored(TARGET);
  await second.queue.resume(TARGET);
  await waitFor(() => secondMaker.handles.length === 1 && secondMaker.handles[0]!.sent.length === 1);
  secondMaker.handles[0]!.emit({ type: 'done', data: {} });
  await waitFor(() => !second.queue.projection(TARGET).turnInProgress && (second.markEndedCounts.get(TARGET) ?? 0) === 1);
  await awaitAgentInputQueueSnapshotPersistence(TARGET);
  await drainSessionActiveTurnWrites(TARGET);

  assert.equal(secondMaker.handles[0]!.sent.length, 1, 'upgraded legacy message must dispatch exactly once');
  assert.equal(env.readMessages(TARGET).filter(row => row.role === 'user').length, 1);
  assert.equal((await loadAgentInputQueueSnapshotState(TARGET)).items.length, 0);
  const marker = env.readMarker(TARGET);
  assert.ok(marker.activeTurnStartedAt !== null && marker.lastTurnEndedAt !== null && marker.lastTurnEndedAt >= marker.activeTurnStartedAt);
  await second.queue.dispose();

  const thirdMaker = createFakeMaker(t);
  const third = createHostQueueForEnv(t, thirdMaker.maker);
  await third.queue.ensureQueueRestored(TARGET);
  assert.equal(third.queue.resumeRestoredQueueForStartup(TARGET), false);
  await flush();
  assert.equal(thirdMaker.handles.length, 0, 'no replay after single dispatch');
});

lifoTest('legacy-auth-2: owner switch after restore or during snapshot load refuses legacy auth with zero cross-owner writes', async (t) => {
  const env = await setupLegacyEnv(t, 'owner-legacy-2a');
  const item = makeLegacySessionQueuedItem('legacy-owner-switch-1', 'Cross-owner must fail', SENDER, {
    workingDir: env.workDir,
    createOpts: { agentKind: 'claude-code', workingDir: env.workDir, model: 'fixture-model' },
  });
  const baseline: LocalTaskActionDeliveryBaseline = {
    senderSessionId: SENDER,
    senderClearedAt: null,
    senderClearBoundaryMs: null,
  };
  const legacyDigest = legacyEmptyGroupReplyDigest(TARGET, item, baseline);
  env.writeRawSnapshot(TARGET, [
    item,
    { type: 'local-task-action-auth', version: 1, clientId: item.clientId, auth: { ...baseline, textDigest: legacyDigest } },
    { type: 'queue-user-paused', version: 1 },
  ]);

  const ownerB = await openTestOwnerDb(t, env.root, 'owner-legacy-2b');
  insertSessionRow(ownerB.db, SENDER, env.workDir);
  insertSessionRow(ownerB.db, TARGET, env.workDir);

  const { maker, handles } = createFakeMaker(t);
  const host = createHostQueueForEnv(t, maker);
  await host.queue.ensureQueueRestored(TARGET);
  assert.equal(host.queue.projection(TARGET).pendingQueue.length, 1);

  configureHostOwner({ userDataDir: ownerB.profile, ownerId: 'owner-legacy-2b' });
  commitVolatileAppSession('cloud', 'owner-legacy-2b', true);
  setCurrentDbClient(ownerB.db, 'owner-legacy-2b');

  await assert.rejects(() => host.queue.resume(TARGET), /owner changed|active account/i);
  await flush();
  await flush();

  assert.equal(handles.length, 0, 'owner switch must prevent vendor dispatch');
  assert.equal(env.readMessages(TARGET, ownerB.db).length, 0, 'zero messages written to owner B DB');
  assert.equal(env.readRawSnapshot(TARGET, ownerB.db), null, 'zero queue snapshot written to owner B DB');
  assert.equal(env.readMarker(TARGET, ownerB.db).activeTurnStartedAt, null, 'zero turn marker written to owner B DB');
});

lifoTest('legacy-auth-2b: owner switch mid-snapshot load fails expectedDb check before restoring legacy auth guard', async (t) => {
  const env = await setupLegacyEnv(t, 'owner-legacy-2c');
  const item = makeLegacySessionQueuedItem('legacy-mid-load-1', 'Mid-load owner switch', SENDER, {
    workingDir: env.workDir,
    createOpts: { agentKind: 'claude-code', workingDir: env.workDir, model: 'fixture-model' },
  });
  const baseline: LocalTaskActionDeliveryBaseline = {
    senderSessionId: SENDER,
    senderClearedAt: null,
    senderClearBoundaryMs: null,
  };
  const legacyDigest = legacyEmptyGroupReplyDigest(TARGET, item, baseline);
  env.writeRawSnapshot(TARGET, [
    item,
    { type: 'local-task-action-auth', version: 1, clientId: item.clientId, auth: { ...baseline, textDigest: legacyDigest } },
  ]);

  const ownerB = await openTestOwnerDb(t, env.root, 'owner-legacy-2d');
  insertSessionRow(ownerB.db, SENDER, env.workDir);
  insertSessionRow(ownerB.db, TARGET, env.workDir);

  const { maker, handles } = createFakeMaker(t);
  let switched = false;
  const host = createHostQueueForEnv(t, maker, {
    loadQueueSnapshot: async (id, opts) => {
      const snapshot = await loadAgentInputQueueSnapshotState(id, opts);
      if (!switched) {
        switched = true;
        configureHostOwner({ userDataDir: ownerB.profile, ownerId: 'owner-legacy-2d' });
        commitVolatileAppSession('cloud', 'owner-legacy-2d', true);
        setCurrentDbClient(ownerB.db, 'owner-legacy-2d');
      }
      return snapshot;
    },
  });

  await assert.rejects(() => host.queue.ensureQueueRestored(TARGET), /OWNER_SCOPE_CHANGED/);
  assert.equal(handles.length, 0);
  assert.equal(env.readMessages(TARGET, ownerB.db).length, 0);
  assert.equal(env.readRawSnapshot(TARGET, ownerB.db), null);
});

for (const revocation of ['sender-deleted', 'sender-cleared', 'sender-became-group'] as const) {
  lifoTest(`legacy-auth-3: pre-send check rejects revoked legacy auth (${revocation}) with zero sends`, async (t) => {
    const env = await setupLegacyEnv(t, `owner-revoke-${revocation}`);
    const item = makeLegacySessionQueuedItem(`legacy-revoked-${revocation}`, 'Should be revoked', SENDER, {
      workingDir: env.workDir,
      createOpts: { agentKind: 'claude-code', workingDir: env.workDir, model: 'fixture-model' },
    });
    const baseline: LocalTaskActionDeliveryBaseline = {
      senderSessionId: SENDER,
      senderClearedAt: null,
      senderClearBoundaryMs: null,
    };
    const legacyDigest = legacyEmptyGroupReplyDigest(TARGET, item, baseline);
    env.writeRawSnapshot(TARGET, [
      item,
      { type: 'local-task-action-auth', version: 1, clientId: item.clientId, auth: { ...baseline, textDigest: legacyDigest } },
      { type: 'queue-user-paused', version: 1 },
    ]);

    const { maker, handles } = createFakeMaker(t);
    const host = createHostQueueForEnv(t, maker);
    await host.queue.ensureQueueRestored(TARGET);
    assert.equal(host.queue.projection(TARGET).pendingQueue.length, 1);

    if (revocation === 'sender-deleted') {
      env.db.drizzle.update(sessions).set({ status: 'deleted' }).where(eq(sessions.id, SENDER)).run();
    } else if (revocation === 'sender-cleared') {
      env.db.drizzle.update(sessions).set({ clearedAt: Date.now() + 100 }).where(eq(sessions.id, SENDER)).run();
    } else {
      const now = Date.now();
      env.db.drizzle.insert(botProfiles).values({
        id: 'bot-group-1',
        displayName: 'Group Bot',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      } as never).run();
      env.db.drizzle.insert(botSessionLinks).values({
        id: 'bot-link-group-1',
        sessionId: SENDER,
        botId: 'bot-group-1',
        role: 'group',
        archivedAt: null,
        createdAt: now,
      } as never).run();
    }

    await host.queue.resume(TARGET);
    await waitFor(() => host.queue.projection(TARGET).pendingQueue.length === 0 && !host.queue.hasRunningTurns());
    await host.queue.flushQueueSnapshots(TARGET);
    await awaitAgentInputQueueSnapshotPersistence(TARGET);

    assert.equal(handles.length, 0, `${revocation}: must never dispatch to vendor`);
    assert.equal(env.readMessages(TARGET).filter(row => row.role === 'user').length, 0);
    assert.equal((await loadAgentInputQueueSnapshotState(TARGET)).items.length, 0);
  });
}

for (const tamper of ['text-modified', 'target-swapped', 'group-field-injected'] as const) {
  lifoTest(`legacy-auth-4: tampered legacy snapshot (${tamper}) does not restore authorization`, async (t) => {
    const env = await setupLegacyEnv(t, `owner-tamper-${tamper}`);
    const otherTarget = 'legacy-target-other';
    insertSessionRow(env.db, otherTarget, env.workDir);

    const original = makeLegacySessionQueuedItem(`legacy-tamper-${tamper}`, 'Original approved body', SENDER, {
      workingDir: env.workDir,
      createOpts: { agentKind: 'claude-code', workingDir: env.workDir, model: 'fixture-model' },
    });
    const baseline: LocalTaskActionDeliveryBaseline = {
      senderSessionId: SENDER,
      senderClearedAt: null,
      senderClearBoundaryMs: null,
    };
    const legacyDigest = legacyEmptyGroupReplyDigest(TARGET, original, baseline);
    const marker = { type: 'local-task-action-auth', version: 1, clientId: original.clientId, auth: { ...baseline, textDigest: legacyDigest } };

    const targetId = tamper === 'target-swapped' ? otherTarget : TARGET;
    const storedItem = tamper === 'text-modified'
      ? { ...original, text: 'Tampered body', persistedContent: 'Tampered body' }
      : tamper === 'group-field-injected'
        ? { ...original, origin: { ...original.origin!, groupReplyUnavailable: true } }
        : original;

    env.writeRawSnapshot(targetId, [storedItem, marker, { type: 'queue-user-paused', version: 1 }]);
    const loaded = await loadAgentInputQueueSnapshotState(targetId);
    assert.equal(loaded.items.length, 1);
    assert.equal(
      (loaded.items[0] as { localTaskActionAuth?: unknown }).localTaskActionAuth,
      undefined,
      `${tamper}: snapshot loader must strip/refuse mismatched legacy auth`,
    );

    const { maker, handles } = createFakeMaker(t);
    const host = createHostQueueForEnv(t, maker);
    await host.queue.ensureQueueRestored(targetId);
    await host.queue.resume(targetId);
    await waitFor(() => host.queue.projection(targetId).pendingQueue.length === 0 && !host.queue.hasRunningTurns());
    await awaitAgentInputQueueSnapshotPersistence(targetId);

    assert.equal(handles.length, 0, `${tamper}: taskActionRequiresAuthorization item without restored auth must never dispatch`);
    assert.equal(env.readMessages(targetId).filter(row => row.role === 'user').length, 0);
  });
}

lifoTest('legacy-auth-5: device-link persisted inputs and legacy session-origin inputs are never misclassified as local for ACP media recovery', async (t) => {
  const env = await setupLegacyEnv(t, 'owner-acp-device');
  const acpId = 'acp-device-origin-task';
  const oldNativeId = 'native-acp-1';
  insertSessionRow(env.db, acpId, env.workDir, {
    agentKind: 'acp',
    model: 'acp-fixture',
    sdkSessionId: oldNativeId,
  });

  const { maker, handles } = createFakeMaker(t, { agentKind: 'acp' });
  const host = createHostQueueForEnv(t, maker, { enableContextRecovery: true });

  await host.queue.enqueue(acpId, { clientId: 'local-init-1', text: 'prepare summary' }, undefined, { [DEVICE_INPUT_ORIGIN]: 'local' });
  await waitFor(() => handles.length === 1 && handles[0]!.sent.length === 1);
  const store = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  await store(acpId, { role: 'assistant', clientId: 'acp-prog-1', content: 'draft ready' });
  await store(acpId, { role: 'tool_result', clientId: 'acp-media-1', content: { output: [{ type: 'image', data: 'bad-bytes' }] } });
  const mediaError = {
    message: 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.',
    reason: 'acp-request-failed',
    errorStatus: 400,
    isTerminal: true,
  };
  handles[0]!.emit({ type: 'error', data: mediaError });
  await waitFor(() => Boolean(host.queue.projection(acpId).error) && !host.queue.hasRunningTurns());

  host.queue.orcaCoordinator().setExecutionPaused(acpId, true);
  await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'remote-laptop-2', controllerPlatform: 'darwin', channel: 'maker:input:enqueue' },
    () => host.queue.enqueue(
      acpId,
      { clientId: 'remote-followup-1', text: 'continue from laptop', localRendererInput: true },
      undefined,
      { [DEVICE_INPUT_ORIGIN]: 'local' },
    ),
  );
  await awaitAgentInputQueueSnapshotPersistence(acpId);
  const saved = await loadAgentInputQueueSnapshotState(acpId);
  assert.equal(saved.items.length, 1);
  assert.equal(saved.items[0]!.fromDeviceLinkClient, true, 'device-link flag persisted');
  assert.equal((saved.items[0] as { localRendererInput?: unknown }).localRendererInput, undefined, 'spoofed localRendererInput must be stripped');
  await host.queue.dispose();

  const maker2 = createFakeMaker(t, { agentKind: 'acp' });
  const host2 = createHostQueueForEnv(t, maker2.maker, { enableContextRecovery: true });
  await host2.queue.ensureQueueRestored(acpId);
  assert.equal(host2.queue.resumeRestoredQueueForStartup(acpId), true);
  await waitFor(() => maker2.handles.length === 1 && maker2.handles[0]!.sent.length === 1);
  assert.equal(
    maker2.handles[0]!.resumeSessionId,
    oldNativeId,
    'persisted remote device-link follow-up must NOT trigger local-only ACP media rebuild',
  );
  maker2.handles[0]!.emit({ type: 'done', data: {} });
  await waitFor(() => !host2.queue.projection(acpId).turnInProgress);
  await host2.queue.dispose();

  const maker3 = createFakeMaker(t, { agentKind: 'acp' });
  const host3 = createHostQueueForEnv(t, maker3.maker, { enableContextRecovery: true });
  await store(acpId, { role: 'error', clientId: 'acp-media-err-2', content: mediaError });
  await host3.queue.enqueue(acpId, { clientId: 'local-followup-1', text: CONTINUE_AFTER_ERROR_PROMPT }, undefined, { [DEVICE_INPUT_ORIGIN]: 'local' });
  await waitFor(() => maker3.handles.length === 1 && maker3.handles[0]!.sent.length === 1);
  assert.equal(
    maker3.handles[0]!.resumeSessionId,
    undefined,
    'genuine local desktop follow-up must rebuild fresh ACP session without unreadable media',
  );
  maker3.handles[0]!.emit({ type: 'done', data: {} });
  await waitFor(() => !host3.queue.projection(acpId).turnInProgress);
  await host3.queue.dispose();

  const acpLegacyId = 'acp-legacy-session-origin-task';
  const acpLegacyNativeId = 'native-acp-legacy-1';
  insertSessionRow(env.db, acpLegacyId, env.workDir, {
    agentKind: 'acp',
    model: 'acp-fixture',
    sdkSessionId: acpLegacyNativeId,
  });
  await store(acpLegacyId, { role: 'user', clientId: 'acp-leg-u1', content: 'initial' });
  await store(acpLegacyId, { role: 'tool_result', clientId: 'acp-leg-m1', content: { output: [{ type: 'image', data: 'bad' }] } });
  await store(acpLegacyId, { role: 'error', clientId: 'acp-leg-e1', content: mediaError });
  const legacyAcpItem = makeLegacySessionQueuedItem('legacy-acp-session-1', 'continue task from peer session', SENDER, {
    workingDir: env.workDir,
    createOpts: { agentKind: 'acp', workingDir: env.workDir, model: 'acp-fixture' },
  });
  const legacyAcpBaseline: LocalTaskActionDeliveryBaseline = {
    senderSessionId: SENDER,
    senderClearedAt: null,
    senderClearBoundaryMs: null,
  };
  const legacyAcpDigest = legacyEmptyGroupReplyDigest(acpLegacyId, legacyAcpItem, legacyAcpBaseline);
  env.writeRawSnapshot(acpLegacyId, [
    legacyAcpItem,
    { type: 'local-task-action-auth', version: 1, clientId: legacyAcpItem.clientId, auth: { ...legacyAcpBaseline, textDigest: legacyAcpDigest } },
    { type: 'queue-user-paused', version: 1 },
  ]);
  const maker4 = createFakeMaker(t, { agentKind: 'acp' });
  const host4 = createHostQueueForEnv(t, maker4.maker, { enableContextRecovery: true });
  await host4.queue.ensureQueueRestored(acpLegacyId);
  await host4.queue.resume(acpLegacyId);
  await waitFor(() => maker4.handles.length === 1 && maker4.handles[0]!.sent.length === 1);
  assert.equal(
    maker4.handles[0]!.resumeSessionId,
    acpLegacyNativeId,
    'upgraded legacy session-origin item must NOT be misclassified as local desktop input',
  );
  maker4.handles[0]!.emit({ type: 'done', data: {} });
  await waitFor(() => !host4.queue.projection(acpLegacyId).turnInProgress);
  await host4.queue.dispose();
  await drainSessionActiveTurnWrites(acpId);
  await drainSessionActiveTurnWrites(acpLegacyId);
});

for (const mode of ['hold-before-dispatch', 'hold-during-send-to-agent', 'hold-after-start-valid-finishes-once', 'revoked-during-hold'] as const) {
  lifoTest(`legacy-auth-6: Desktop hold/reopen intersection (${mode})`, async (t) => {
    const env = await setupLegacyEnv(t, `owner-hold-${mode}`);
    const item = makeLegacySessionQueuedItem(`legacy-hold-${mode}`, `Hold race ${mode}`, SENDER, {
      workingDir: env.workDir,
      createOpts: { agentKind: 'claude-code', workingDir: env.workDir, model: 'fixture-model' },
    });
    const baseline: LocalTaskActionDeliveryBaseline = {
      senderSessionId: SENDER,
      senderClearedAt: null,
      senderClearBoundaryMs: null,
    };
    const legacyDigest = legacyEmptyGroupReplyDigest(TARGET, item, baseline);
    env.writeRawSnapshot(TARGET, [
      item,
      { type: 'local-task-action-auth', version: 1, clientId: item.clientId, auth: { ...baseline, textDigest: legacyDigest } },
      { type: 'queue-user-paused', version: 1 },
    ]);

    const gateEntered = Promise.withResolvers<void>();
    const gateRelease = Promise.withResolvers<void>();
    let gateArmed = false;

    const { maker, handles } = createFakeMaker(t);
    const host = createHostQueueForEnv(t, maker, {
      readModelGroupAutoSwitchMode: (mode === 'hold-during-send-to-agent' || mode === 'revoked-during-hold')
        ? async () => {
            if (gateArmed) {
              gateArmed = false;
              gateEntered.resolve();
              await gateRelease.promise;
            }
            return null;
          }
        : undefined,
      admitLocalRoute: mode === 'hold-after-start-valid-finishes-once'
        ? async () => {
            if (gateArmed) {
              gateArmed = false;
              gateEntered.resolve();
              await gateRelease.promise;
            }
          }
        : undefined,
    });

    await host.queue.ensureQueueRestored(TARGET);
    assert.equal(host.queue.projection(TARGET).pendingQueue.length, 1);

    if (mode === 'hold-before-dispatch') {
      host.queue.holdForDesktop('Desktop is using the profile');
      assert.equal(host.queue.resumeRestoredQueueForStartup(TARGET), false);
      await flush();
      assert.equal(handles.length, 0, 'hold-before-dispatch: zero vendor sends while held');
      assert.equal(env.readMessages(TARGET).length, 0);
      assert.equal(await host.queue.releaseDesktopHold(), true);
      await host.queue.ensureQueueRestored(TARGET);
      await host.queue.resume(TARGET);
      await waitFor(() => handles.length === 1 && handles[0]!.sent.length === 1);
      handles[0]!.emit({ type: 'done', data: {} });
      await waitFor(() => !host.queue.projection(TARGET).turnInProgress && (host.markEndedCounts.get(TARGET) ?? 0) === 1);
      assert.equal(handles[0]!.sent.length, 1, 'hold-before-dispatch: dispatches once after reopen');
      return;
    }

    gateArmed = true;
    await host.queue.resume(TARGET);
    await gateEntered.promise;
    host.queue.holdForDesktop('Desktop is using the profile');
    if (mode === 'revoked-during-hold') {
      env.db.drizzle.update(sessions).set({ status: 'deleted' }).where(eq(sessions.id, SENDER)).run();
    }
    gateRelease.resolve();

    if (mode === 'hold-after-start-valid-finishes-once') {
      await waitFor(() => handles.length === 1 && handles[0]!.sent.length === 1);
      assert.equal(await host.queue.releaseDesktopHold(), false, 'hold cannot release while already-started turn is running');
      handles[0]!.emit({ type: 'done', data: {} });
      await waitFor(() => !host.queue.hasRunningTurns() && !host.queue.projection(TARGET).turnInProgress);
      assert.equal(await host.queue.releaseDesktopHold(), true);
      await host.queue.ensureQueueRestored(TARGET);
      assert.equal(host.queue.resumeRestoredQueueForStartup(TARGET), false);
      await flush();
      assert.equal(handles.reduce((n, h) => n + h.sent.length, 0), 1, 'already-started valid turn dispatches strictly once across hold/reopen');
      assert.equal(env.readMessages(TARGET).filter(row => row.role === 'user').length, 1);
      return;
    }

    await waitFor(() =>
      handles.reduce((n, h) => n + h.sent.length, 0) > 0
      || (!host.queue.hasRunningTurns() && !host.queue.projection(TARGET).turnInProgress),
    );
    await flush();

    assert.equal(handles.length, 0, `${mode}: must NOT create a maker session while Desktop holds profile`);
    assert.equal(handles.reduce((n, h) => n + h.sent.length, 0), 0, `${mode}: must NOT dispatch to vendor while Desktop holds profile`);
    assert.equal(env.readMessages(TARGET).filter(row => row.role === 'user').length, 0, `${mode}: must NOT persist user message while held`);
    assert.equal(host.markStartedCounts.get(TARGET) ?? 0, 0, `${mode}: must NOT open turn marker while held`);
    assert.match(String(host.queue.projection(TARGET).error), /Desktop is using the profile/, `${mode}: must surface Desktop hold error`);
    assert.deepEqual(
      (await loadAgentInputQueueSnapshotState(TARGET)).items.map(row => row.clientId),
      [item.clientId],
      `${mode}: SQLite snapshot must stay preserved across Desktop hold`,
    );

    assert.equal(await host.queue.releaseDesktopHold(), true);
    await host.queue.ensureQueueRestored(TARGET);
    assert.deepEqual(
      host.queue.projection(TARGET).pendingQueue.map((row: { clientId: string }) => row.clientId),
      [item.clientId],
      `${mode}: reopened queue must restore the preserved item before resume`,
    );
    await host.queue.resume(TARGET);
    if (mode === 'revoked-during-hold') {
      await waitFor(() => host.queue.projection(TARGET).pendingQueue.length === 0 && !host.queue.hasRunningTurns());
      await host.queue.flushQueueSnapshots(TARGET);
      await awaitAgentInputQueueSnapshotPersistence(TARGET);
      assert.equal(handles.reduce((n, h) => n + h.sent.length, 0), 0, 'revoked-during-hold: revoked sender must NOT dispatch after reopen');
      assert.equal(env.readMessages(TARGET).filter(row => row.role === 'user').length, 0);
      assert.equal((await loadAgentInputQueueSnapshotState(TARGET)).items.length, 0);
    } else {
      await waitFor(() => handles.reduce((n, h) => n + h.sent.length, 0) === 1);
      const activeHandle = handles.find(h => h.sent.length === 1)!;
      activeHandle.emit({ type: 'done', data: {} });
      await waitFor(() => !host.queue.projection(TARGET).turnInProgress && (host.markEndedCounts.get(TARGET) ?? 0) === 1);
      await host.queue.flushQueueSnapshots(TARGET);
      await awaitAgentInputQueueSnapshotPersistence(TARGET);
      await drainSessionActiveTurnWrites(TARGET);
      assert.equal(handles.reduce((n, h) => n + h.sent.length, 0), 1, `${mode}: dispatches cleanly once after reopen`);
      assert.equal(env.readMessages(TARGET).filter(row => row.role === 'user').length, 1);
      assert.equal((await loadAgentInputQueueSnapshotState(TARGET)).items.length, 0);
    }
    await host.queue.dispose();
  });
}
