import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { messages, sessions } from '../../schema';
import { tx as runInprocTx } from '../../worker/opHandlers/tx';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as Database.Database | null,
  client: null as any,
  queries: [] as string[],
  subagentChange: vi.fn(),
  mediaRefCalls: [] as Array<{ sessionId: string; role: string; content: unknown }>,
  nextIds: [] as string[],
}));

vi.mock('@paralleldrive/cuid2', async importOriginal => {
  const original = await importOriginal<typeof import('@paralleldrive/cuid2')>();
  return { ...original, createId: () => h.nextIds.shift() ?? original.createId() };
});

vi.mock('../subagentRuns.js', () => ({ broadcastSubagentRunsInvalidated: h.subagentChange }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../session-import/legacy', () => ({
  adoptLegacySessionBeforeOpen: vi.fn(async () => undefined),
}));
vi.mock('../../../embedders/chat-history-embedder', () => ({
  onMessageCreated: vi.fn(async () => undefined),
}));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
  recordPrRefsForMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../cindy-media/chatAttachments', () => ({
  commitMessageMediaRefs: vi.fn(async (params: { sessionId: string; role: string; content: unknown }) => {
    h.mediaRefCalls.push(params);
    return null;
  }),
  collectCindyMediaHashes: vi.fn(() => []),
}));
vi.mock('../../../cindy-media/ledger', () => ({
  removeRefs: vi.fn(async () => undefined),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../device-link/invoke-context', () => ({
  isDeviceLinkInvoke: vi.fn(() => false),
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => null),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
}));

import { GoalController } from '../../../goal-host/controller';
import { GoalStorage } from '../../../goal-host/storage';
import type { SessionLike } from '../../../goal-host/types';
import * as previews from '../../latestMessageText';
import { broadcastMessageRow, commitDesktopGoalEdit, createMessage, patchMessageAgentMetaWithResult, updateMessageContent } from '../messages';
import { messageToCamel } from '../../mapper';
import { getMessagesForHistory } from '../../chatHistoryReader';
import { readPluginTaskMessages } from '../../../maker-ipc/pluginTaskMessagesCore.js';
import type { PluginTaskService } from '../../../maker-ipc/pluginTaskService.js';
import { setTaskChangeListener } from '../../taskEvents';
import { GhostTaskEventIndex } from '../../../cindy-brain/taskEventIndex';
import type { GhostSubscriptionGateway } from '../../../cindy-brain/subscriptionGateway';
import type { InstalledGhost } from '../../../../shared/ghost';
import { getSafeDataOwnerPushStamp } from '../../../device-link/broadcast-tap';
import { decodeCursor } from '@cindy/mcps/history-cursor';
import { createMessagePersistence, type MessagePersistencePorts } from '../../../messagePersistBroadcaster';
import { AutoResumeBookkeeping, type AutoResumeBookkeepingDeps } from '../../../maker-ipc/autoResumeBookkeeping';

function setupDb(): void {
  const sqlite = new Database(':memory:', { verbose: (sql) => h.queries.push(String(sql)) });
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      cleared_at INTEGER,
      sdk_session_id TEXT,
      working_dir TEXT,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
  `);
  sqlite.prepare("INSERT INTO sessions (id, cleared_at, status) VALUES ('s1', NULL, 'active')").run();
  const db = drizzle(sqlite, {
    schema: { messages, sessions },
  });
  h.sqlite = sqlite;
  h.db = db;
  h.client = {
    drizzle: db,
    tx: vi.fn(async (name: string, args: unknown) => {
      return runInprocTx(sqlite, { name, args });
    }),
    exec: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).run(...params)),
    query: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).all(...params)),
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).get(...params)),
  };
}

afterEach(() => {
  setTaskChangeListener(undefined);
  vi.mocked(getSafeDataOwnerPushStamp).mockReset();
  h.nextIds.length = 0;
  h.sqlite?.close();
});

describe('message write paths avoid large-content readback', () => {
  beforeEach(() => {
    h.queries.length = 0;
    h.mediaRefCalls.length = 0;
    setupDb();
  });

  it.each(['before commit', 'during preview'] as const)(
    'goal edit timeout matches the database receipt when held %s', async stage => {
      const db = h.sqlite!;
      db.exec(`CREATE TABLE session_goals (session_id TEXT PRIMARY KEY, objective TEXT, status TEXT,
        budget_tokens INTEGER, max_turns INTEGER, no_progress_limit INTEGER, turns_used INTEGER,
        tokens_used INTEGER, no_progress_streak INTEGER, usage_reset_at INTEGER, network_first_failed_at INTEGER,
        network_online_attempts INTEGER, last_reason TEXT, agent_kind TEXT, started_at INTEGER, updated_at INTEGER);
        INSERT INTO session_goals VALUES ('s1','old','active',NULL,10,NULL,3,11,0,NULL,NULL,0,NULL,'codex',1,1);`);
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const wait = () => { reached.resolve(); return release.promise; };
      const preview = vi.spyOn(previews, 'latestVisiblePreviewRow');
      if (stage === 'before commit') {
        h.client.tx.mockImplementationOnce(async (name: string, args: unknown, _: unknown, check: () => void) => {
          await wait();
          check();
          return runInprocTx(db, { name, args });
        });
      } else {
        preview.mockImplementationOnce(async () => { await wait(); return null; });
      }
      const controller = new GoalController({
        storage: new GoalStorage(() => h.client.drizzle), commitEdit: commitDesktopGoalEdit,
        getSession: () => undefined, ensureSession: async () => undefined, isSessionInTurn: () => false,
        stopActiveGoalTurn() {}, emitStatus() {}, logger: console,
        getDefaults: () => ({ maxTurns: 10, budgetTokens: null, noProgressLimit: null }),
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const reply = controller.updateGoal('s1', { objective: 'new' });
        const expected = stage === 'before commit' ? /edit outcome pending.*refresh/i : /edit committed.*refresh/i;
        const checked = expect(reply).rejects.toThrow(expected);
        await reached.promise;
        vi.advanceTimersByTime(10_000);
        await checked;
        expect(db.prepare('SELECT objective FROM session_goals').pluck().get()).toBe(stage === 'before commit' ? 'old' : 'new');
        expect(db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(stage === 'before commit' ? 0 : 1);
      } finally {
        release.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        await controller.dispose();
        preview.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it.each(['held read', 'slow terminal', 'post schedule', 'microtasks'] as const)(
    'keeps a cancelled turn paused when a failed objective edit fences a rejection retry (%s)',
    async interleaving => {
      const db = h.sqlite!;
      db.exec([
        'CREATE TABLE session_goals (session_id TEXT PRIMARY KEY, objective TEXT, status TEXT,',
        'budget_tokens INTEGER, max_turns INTEGER, no_progress_limit INTEGER, turns_used INTEGER,',
        'tokens_used INTEGER, no_progress_streak INTEGER, usage_reset_at INTEGER,',
        'network_first_failed_at INTEGER, network_online_attempts INTEGER, last_reason TEXT,',
        'agent_kind TEXT, started_at INTEGER, updated_at INTEGER);',
        'CREATE TRIGGER reject_objective_edit BEFORE UPDATE OF objective ON session_goals',
        "WHEN NEW.objective <> OLD.objective BEGIN SELECT RAISE(ABORT, 'objective edit rejected'); END;",
      ].join(' '));
      const sends: string[] = [];
      let listener: ((event: unknown) => void) | null = null;
      let releasePreflight = (): void => {};
      const preflightGate = new Promise<boolean>((resolve) => { releasePreflight = () => resolve(true); });
      const preflightReached = Promise.withResolvers<void>();
      let gatePreflight = false;
      const session: SessionLike = {
        id: 's1',
        agentKind: 'codex' as const,
        async send(message, sendOpts) {
          sends.push(typeof message === 'string' ? message : String(message.content));
          sendOpts?.onDispatching?.();
          return sends.length === 1
            ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
            : { accepted: true };
        },
        onEvent(next) {
          listener = next as (event: unknown) => void;
          return () => { if (listener === next) listener = null; };
        },
        getTurnGeneration: () => 0,
        isTurnRunning: () => false,
        abort: async () => {},
      };
      const emitAbort = () => listener?.({
        type: 'error',
        data: { isTerminal: true, message: 'AbortError: aborted' },
        source: 'codex',
      });
      const storage = new GoalStorage(() => h.client.drizzle);
      const readReached = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<void>();
      let holdNextRead = false;
      const readGoal = storage.get.bind(storage);
      storage.get = async (sessionId: string) => {
        if (holdNextRead) {
          holdNextRead = false;
          readReached.resolve();
          await releaseRead.promise;
        }
        return readGoal(sessionId);
      };
      const controller = new GoalController({
        storage, commitEdit: commitDesktopGoalEdit,
        getSession: () => session, ensureSession: async () => session,
        isSessionInTurn: () => false, stopActiveGoalTurn() {}, emitStatus() {}, logger: console,
        ensureInputReady: async () => {
          if (!gatePreflight) return true;
          gatePreflight = false;
          preflightReached.resolve();
          return preflightGate;
        },
        getDefaults: () => ({ maxTurns: 10, budgetTokens: null, noProgressLimit: null }),
        now: () => Date.now(),
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.setSystemTime(1_000);
      try {
        await controller.setGoal({ sessionId: 's1', objective: 'old objective' });
        expect(sends).toHaveLength(1);

        if (interleaving === 'held read' || interleaving === 'slow terminal') {
          gatePreflight = true;
          await vi.advanceTimersByTimeAsync(500);
          await preflightReached.promise;
          holdNextRead = true;
          emitAbort();
          await readReached.promise;
          const update = controller.updateGoal('s1', { objective: 'new objective' });
          await expect(update).rejects.toThrow('objective edit rejected');
          releasePreflight();
          if (interleaving === 'slow terminal') await vi.advanceTimersByTimeAsync(680);
          releaseRead.resolve();
        } else if (interleaving === 'post schedule') {
          gatePreflight = true;
          await vi.advanceTimersByTimeAsync(500);
          await preflightReached.promise;
          const update = controller.updateGoal('s1', { objective: 'new objective' });
          await expect(update).rejects.toThrow('objective edit rejected');
          holdNextRead = true;
          emitAbort();
          await readReached.promise;
          releasePreflight();
          await vi.advanceTimersByTimeAsync(680);
          releaseRead.resolve();
        } else {
          const update = controller.updateGoal('s1', { objective: 'new objective' });
          await Promise.resolve();
          emitAbort();
          await expect(update).rejects.toThrow('objective edit rejected');
        }

        for (let i = 0; i < 4; i += 1) {
          await vi.advanceTimersByTimeAsync(500);
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        expect(db.prepare('SELECT status, last_reason FROM session_goals').get())
          .toEqual({ status: 'paused', last_reason: 'paused: stopped by user' });
        expect(sends).toHaveLength(1);
      } finally {
        releasePreflight();
        releaseRead.resolve();
        vi.useRealTimers();
        await controller.dispose();
      }
    },
  );


  it('does not block a committed objective when the previous input preparation fails', async () => {
    const db = h.sqlite!;
    db.exec([
      'CREATE TABLE session_goals (session_id TEXT PRIMARY KEY, objective TEXT, status TEXT,',
      'budget_tokens INTEGER, max_turns INTEGER, no_progress_limit INTEGER, turns_used INTEGER,',
      'tokens_used INTEGER, no_progress_streak INTEGER, usage_reset_at INTEGER,',
      'network_first_failed_at INTEGER, network_online_attempts INTEGER, last_reason TEXT,',
      'agent_kind TEXT, started_at INTEGER, updated_at INTEGER);',
    ].join(' '));
    const sends: string[] = [];
    let listener: ((event: unknown) => void) | null = null;
    let gatePreflight = false;
    let rejectPreflight: () => void = () => {};
    const preflightGate = new Promise<boolean>((_resolve, reject) => {
      rejectPreflight = () => reject(new Error('queue offline'));
    });
    const preflightReached = Promise.withResolvers<void>();
    const session: SessionLike = {
      id: 's1',
      agentKind: 'codex' as const,
      async send(message, sendOpts) {
        sends.push(typeof message === 'string' ? message : String(message.content));
        sendOpts?.onDispatching?.();
        return sends.length === 1
          ? { accepted: false, reason: 'provider-rejected-before-dispatch' }
          : { accepted: true };
      },
      onEvent(next) {
        listener = next as (event: unknown) => void;
        return () => { if (listener === next) listener = null; };
      },
      getTurnGeneration: () => 0,
      isTurnRunning: () => false,
      abort: async () => {},
    };
    const storage = new GoalStorage(() => h.client.drizzle);
    const controller = new GoalController({
      storage, commitEdit: commitDesktopGoalEdit,
      getSession: () => session, ensureSession: async () => session,
      isSessionInTurn: () => false, stopActiveGoalTurn() {}, emitStatus() {}, logger: console,
      ensureInputReady: async () => {
        if (!gatePreflight) return true;
        gatePreflight = false;
        preflightReached.resolve();
        return preflightGate;
      },
      getDefaults: () => ({ maxTurns: 10, budgetTokens: null, noProgressLimit: null }),
      now: () => Date.now(),
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.setSystemTime(1_000);
    try {
      await controller.setGoal({ sessionId: 's1', objective: 'old objective' });
      expect(sends).toHaveLength(1);
      gatePreflight = true;
      await vi.advanceTimersByTimeAsync(500);
      await preflightReached.promise;

      await controller.updateGoal('s1', { objective: 'new objective' });
      rejectPreflight();
      await vi.advanceTimersByTimeAsync(2_000);
      await new Promise<void>(resolve => setImmediate(resolve));

      expect(db.prepare('SELECT status, objective, last_reason FROM session_goals').get())
        .toEqual({ status: 'active', objective: 'new objective', last_reason: null });
      expect(sends).toHaveLength(2);
      expect(sends[1]).toContain('new objective');
    } finally {
      vi.useRealTimers();
      await controller.dispose();
    }
  });

  it('does no extra owner lookup or DB work for an unsubscribed message broadcast', () => {
    const stamp = vi.mocked(getSafeDataOwnerPushStamp);
    stamp.mockClear();
    const queriesBefore = h.queries.length;
    broadcastMessageRow('s1', { id: 'unused', clientId: 'unused', role: 'assistant', content: 'reply' } as never);
    expect(stamp).toHaveBeenCalledOnce();
    expect(h.queries).toHaveLength(queriesBefore);
  });

  it('resumes history after a committed message event without losing a later same-ms row', async () => {
    const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
    vi.mocked(getSafeDataOwnerPushStamp).mockReturnValue(owner);
    h.nextIds.push('z-first', 'a-second');
    const index = new GhostTaskEventIndex();
    index.replace([{ enabled: true, manifest: { subscribe: { topics: ['message'] } },
      approval: { state: 'approved', revision: 'r1' } } as InstalledGhost], owner);
    const publishIndexed = vi.fn();
    setTaskChangeListener((event, stamp) => index.publish(event, stamp,
      () => ({ publishIndexed }) as unknown as GhostSubscriptionGateway));
    await createMessage('s1', { clientId: 'first', role: 'assistant', content: 'first', createdAt: 1_000 });
    await createMessage('s1', { clientId: 'second', role: 'assistant', content: 'second', createdAt: 1_000 });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(publishIndexed).toHaveBeenCalledTimes(2);
    const event = publishIndexed.mock.calls[0]![3] as { historyCursor: string };
    const page = await getMessagesForHistory({ sessionIds: ['s1'], workdir: null, fromMs: null, toMs: null,
      agentKind: null, roles: ['assistant'], includeRewound: false, limit: 10,
      cursor: decodeCursor(event.historyCursor), order: 'asc' });
    expect(page.items.map(item => item.clientId)).toEqual(['second']);
  });

  it('matches the live fallback handoff with persisted SQLite history', async () => {
    const onErrorPersisted = vi.fn<MessagePersistencePorts['onErrorPersisted']>();
    const persistence = createMessagePersistence({
      createDbMessage: createMessage,
      broadcastTap: { captureDataOwnerBroadcastScope: () => null },
      onErrorPersisted,
    } as unknown as MessagePersistencePorts);
    const abandonTakeover = vi.fn<AutoResumeBookkeepingDeps['abandonTakeover']>();
    const book = new AutoResumeBookkeeping({
      persistSuppressedError: persistence.onTurnErrorEvent,
      markOutcome: vi.fn(), rollbackGuardPendingResume: vi.fn(), abandonTakeover,
    });
    book.beginAttempt('s1', 1);
    book.stashSuppressedError('s1', { message: 'HTTP 403: sk-syntheticexample' }, 1);
    book.noteModelGroupSwitch('s1', 1, { fromModel: 'Primary', toModel: 'Backup' });
    book.bindSuppressedErrorToClient('s1', 1, 'replacement');
    expect(book.discardSuppressedErrorForRetry('s1', 'replacement')).toBe(true);
    book.beginAttempt('s1', 2, 'replacement');
    book.stashSuppressedError('s1', { message: 'HTTP 429: Session limit reached' }, 2);
    expect(book.finalizeSuppressedError('s1', 2, { surfaceBanner: true })).toBe(true);

    const modelFallbackDetails = 'Primary: HTTP 403: [REDACTED_KEY]\n\nBackup: HTTP 429: Session limit reached';
    expect(abandonTakeover).toHaveBeenCalledExactlyOnceWith(
      's1', 'HTTP 429: Session limit reached', 2, expect.any(String), undefined, modelFallbackDetails,
    );
    const persistId = abandonTakeover.mock.calls[0]![3]!;
    expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(0);
    await persistence.drainPersistQueue();
    expect(onErrorPersisted).toHaveBeenCalledExactlyOnceWith('s1', persistId, null);
    const page = await getMessagesForHistory({
      sessionIds: ['s1'], workdir: null, fromMs: null, toMs: null, agentKind: null,
      roles: ['error'], includeRewound: false, limit: 10, cursor: null, order: 'asc',
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      clientId: persistId, role: 'error',
      content: { message: 'HTTP 429: Session limit reached', modelFallbackDetails },
    });
  });

  it('reads only the selected run’s completed progress from the persisted history', async () => {
    for (const [id, role, meta] of [
      ['draft', 'assistant', {}],
      ['other', 'assistant', { pluginProgressInputId: 'plugin-task:other' }],
      ['tool', 'tool_result', { pluginProgressInputId: 'plugin-task:one' }],
      ['failed', 'assistant', { pluginProgressInputId: 'plugin-task:one', failedSamplingAttempt: { threadId: 't', turnId: 'u', attempt: 1, itemId: 'x' } }],
      ['progress', 'assistant', { pluginProgressInputId: 'plugin-task:one' }],
      ['promoted', 'assistant', null],
      ['final', 'assistant', { assistantPhase: 'final_answer' }],
    ] as const) {
      await createMessage('s1', { clientId: id, role, content: id, agentMeta: meta });
    }
    await patchMessageAgentMetaWithResult('s1', 'promoted', { pluginProgressInputId: 'plugin-task:one' });
    const page = await getMessagesForHistory({ sessionIds: ['s1'], workdir: null, fromMs: null, toMs: null,
      agentKind: null, roles: null, includeRewound: false, limit: 2, cursor: null, order: 'asc',
      pluginProgressInputId: 'plugin-task:one' });
    expect(page.items.map(m => m.clientId)).toEqual(['progress', 'promoted']);
    expect(page.nextCursor).toBeNull();
  });

  it('pages a completed canonical run through the task history handler without returning unrelated messages', async () => {
    const ref = { botId: 'bot', routeKey: 'paired' };
    const admission = { ...ref, bindingId: 'binding', generation: 'current', target: 'canonical', restricted: false } as const;
    const binding = { id: admission.bindingId, generation: admission.generation, botId: ref.botId, pluginId: 'relay', ownerSenderId: 'sender', ownerRouteKey: ref.routeKey };
    const acceptedConfig = { agentKind: 'pi', model: 'model', providerId: 'provider', effort: '', fastMode: false } as const;
    const run = { runId: 'run', taskId: 's1', status: 'completed', acceptedAt: 1000, acceptedConfig,
      inputMessageId: 'plugin-task:run', outputMessageId: 'final', usage: { status: 'unavailable', reason: 'fixture' } } as const;
    const readLaneTask = vi.fn<PluginTaskService['readLaneTask']>().mockResolvedValue({ taskId: 's1', title: 'Canonical',
      status: 'active', revision: 1, resolvedConfig: acceptedConfig });
    const getRun = vi.fn<PluginTaskService['getRun']>().mockResolvedValue(run);
    const deps = {
      service: { captureImAdmission: vi.fn<PluginTaskService['captureImAdmission']>().mockResolvedValue({ admission,
        lane: { ...ref, binding, sessionId: 's1', target: 'canonical', chatType: 'direct', isOwnerLane: true, revision: 1 } }),
        readLaneTask, get: vi.fn<PluginTaskService['get']>(), getRun },
      assertAccountCurrent: vi.fn(), drainPersistQueue: vi.fn(async () => {}), readHistory: getMessagesForHistory,
    };
    const progressMeta = { pluginProgressInputId: run.inputMessageId };
    await createMessage('s1', { clientId: 'before', role: 'assistant', content: 'before', createdAt: 999, agentMeta: progressMeta });
    await createMessage('s1', { clientId: 'progress', role: 'assistant', content: 'progress', createdAt: 1001, agentMeta: progressMeta });
    await createMessage('s1', { clientId: 'input', role: 'user', content: 'input', createdAt: 1001, agentMeta: progressMeta });
    await createMessage('s1', { clientId: 'someone-else', role: 'assistant', content: 'private', createdAt: 1002 });
    await createMessage('s1', { clientId: 'other-progress', role: 'assistant', content: 'private', createdAt: 1002,
      agentMeta: { pluginProgressInputId: 'plugin-task:someone-else' } });
    await createMessage('s1', { clientId: 'final', role: 'assistant', content: 'reply', createdAt: 1003 });
    const request = { type: 'tasks-request', kind: 'readMessages', taskId: 's1', lane: ref, progressForRun: run.runId } as const;
    await expect(readPluginTaskMessages('relay', { ...request, progressForRun: undefined }, deps)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const first = await readPluginTaskMessages('relay', { ...request, limit: 1 }, deps);
    expect(first.items.map(item => item.id)).toEqual(['progress']);
    expect(first.nextCursor).toEqual(expect.any(String));
    await expect(readPluginTaskMessages('relay', { ...request, after: first.nextCursor!, limit: 1 }, deps)).resolves.toMatchObject({
      progressForRun: 'run', items: [{ id: 'final', role: 'assistant', content: 'reply' }], nextCursor: null,
    });
    await patchMessageAgentMetaWithResult('s1', 'final', progressMeta);
    const deduped = await readPluginTaskMessages('relay', request, deps);
    expect(deduped.items.map(item => item.id)).toEqual(['progress', 'final']);
    expect(getRun).toHaveBeenCalledWith('relay', run.runId, ref);
    getRun.mockResolvedValueOnce({ ...run, taskId: 'other-task' });
    await expect(readPluginTaskMessages('relay', request, deps)).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    expect(readLaneTask).toHaveBeenCalledWith('relay', 's1', admission);
  });

  it('keeps View-only MCP App data out of create, reload and owner broadcasts', async () => {
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    vi.mocked(tapWindowBroadcast).mockClear();
    const content = { mcpApp: {
      version: 1, serverId: 'private-server', serverRevision: 'private-revision',
      resourceUri: 'ui://private/app',
      tool: { name: 'form', title: 'Draft', inputSchema: { type: 'object', private: 'schema' } },
      arguments: { private: 'input' },
      result: { content: [{ type: 'text', text: 'Saved', _meta: { private: 'block' } }],
        structuredContent: { private: 'structured' }, _meta: { private: 'view-only' } },
    } };
    const publicContent = { mcpAppHistory: { version: 1, title: 'Draft', text: 'Saved', customMcp: true } };
    const created = await createMessage('s1', { clientId: 'app-card', role: 'assistant', content, agentMeta: { mcpApp: true } });
    expect(created.content).toEqual(publicContent);
    const row = (await h.db!.select().from(messages))[0]!;
    expect(JSON.parse(row.content)).toEqual(content);
    expect(messageToCamel(row).content).toEqual(publicContent);
    expect(tapWindowBroadcast).toHaveBeenCalledWith('local-db:messages:created',
      expect.objectContaining({ message: expect.objectContaining({ clientId: 'app-card', content: publicContent }) }));
    vi.mocked(tapWindowBroadcast).mockClear();
    broadcastMessageRow('s1', { ...created, content });
    expect(tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:messages:created',
      expect.objectContaining({ message: expect.objectContaining({ content: publicContent }) }));
    expect(content.mcpApp.result._meta).toEqual({ private: 'view-only' });
  });

  it.each([false, true])('publishes only after the post-write guard succeeds (revoked=%s)', async revoked => {
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    const { onMessageCreated } = await import('../../../embedders/chat-history-embedder');
    const { recordPrRefsForMessage } = await import('../../../git-context/prRefsStore');
    vi.mocked(tapWindowBroadcast).mockClear();
    vi.mocked(onMessageCreated).mockClear();
    vi.mocked(recordPrRefsForMessage).mockClear();
    const beforePublish = vi.fn(async () => {
      const published = beforePublish.mock.calls.length === 2;
      expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(published ? 1 : 0);
      expect(h.sqlite!.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(published ? 0 : 1);
      expect(tapWindowBroadcast).not.toHaveBeenCalled();
      expect(h.mediaRefCalls).toEqual([]);
      expect(onMessageCreated).not.toHaveBeenCalled();
      expect(recordPrRefsForMessage).not.toHaveBeenCalled();
      if (revoked) throw new Error('revoked at server');
    });
    const sending = createMessage('s1', { clientId: 'private-message', role: 'assistant', content: 'Private result' }, { beforePublish });
    if (revoked) {
      await expect(sending).rejects.toThrow('revoked at server');
      expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(0);
      expect(tapWindowBroadcast).not.toHaveBeenCalled();
      expect(h.mediaRefCalls).toEqual([]);
      expect(onMessageCreated).not.toHaveBeenCalled();
      expect(recordPrRefsForMessage).not.toHaveBeenCalled();
    } else {
      await expect(sending).resolves.toMatchObject({ clientId: 'private-message', content: 'Private result' });
      expect(h.sqlite!.prepare('SELECT client_id, rewind_at FROM messages').get()).toEqual({ client_id: 'private-message', rewind_at: null });
      expect(tapWindowBroadcast).toHaveBeenCalledWith('local-db:messages:created', expect.anything());
      expect(h.mediaRefCalls).toHaveLength(1);
      await createMessage('s1', { clientId: 'private-message', role: 'assistant', content: 'Private result' }, { beforePublish });
      expect(beforePublish).toHaveBeenCalledTimes(2);
      expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(1);
    }
    expect(h.sqlite!.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(0);
  });

  it('defers automatic attachment refs only for the Host writer that owns their guarded commit', async () => {
    const content = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    await createMessage('s1', { clientId: 'native-image', role: 'tool_result', content }, {
      beforePublish: async () => {}, deferMediaRefs: true,
    });
    expect(h.mediaRefCalls).toEqual([]);
    expect(h.sqlite!.prepare('SELECT content FROM messages WHERE client_id = ?').pluck().get('native-image'))
      .toBe(content);
    await createMessage('s1', { clientId: 'ordinary-image', role: 'tool_result', content });
    expect(h.mediaRefCalls).toEqual([{ sessionId: 's1', role: 'tool_result', content }]);
  });

  it.each([false, true])('rolls back a publication revoked during commit before delivery hooks (lostReceipt=%s)', async lostReceipt => {
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    const { onMessageCreated } = await import('../../../embedders/chat-history-embedder');
    const { recordPrRefsForMessage } = await import('../../../git-context/prRefsStore');
    vi.mocked(tapWindowBroadcast).mockClear();
    vi.mocked(onMessageCreated).mockClear();
    vi.mocked(recordPrRefsForMessage).mockClear();
    let revoked = false;
    h.client.tx.mockImplementation(async (name: string, args: { publication?: string }) => {
      const result = runInprocTx(h.sqlite!, { name, args });
      if (args.publication === 'publish') {
        revoked = true;
        if (lostReceipt) throw new Error('Publication receipt lost');
      }
      return result;
    });
    const beforePublish = vi.fn(async () => {
      if (revoked) throw new Error('revoked during commit');
    });
    const body = { clientId: 'revoked-publication', role: 'assistant' as const, content: 'Private result' };
    await expect(createMessage('s1', body, { beforePublish })).rejects.toThrow('revoked during commit');
    expect(beforePublish).toHaveBeenCalledTimes(2);
    expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(0);
    expect(h.sqlite!.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(0);
    expect(tapWindowBroadcast).not.toHaveBeenCalled();
    expect(h.mediaRefCalls).toEqual([]);
    expect(onMessageCreated).not.toHaveBeenCalled();
    expect(recordPrRefsForMessage).not.toHaveBeenCalled();
    h.client.tx.mockImplementation(async (name: string, args: unknown) => runInprocTx(h.sqlite!, { name, args }));
    revoked = false;
    await expect(createMessage('s1', body, { beforePublish })).resolves.toMatchObject(body);
    expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(1);
    expect(onMessageCreated).toHaveBeenCalledOnce();
  });

  it.each([false, true])('runs the pre-publication check before committing the handoff (rejected=%s)', async rejected => {
    const order: string[] = [];
    const beforePublish = async () => {
      order.push('beforePublish');
      expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(0);
      if (rejected) throw new Error('handoff revoked before publication');
    };
    const onPublished = () => {
      order.push('onPublished');
      expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(1);
    };
    const writing = createMessage('s1', { clientId: 'handoff', role: 'agent_switch', content: {} }, { beforePublish, onPublished });
    if (rejected) await expect(writing).rejects.toThrow('handoff revoked before publication');
    else await writing;
    expect(order).toEqual(rejected ? ['beforePublish'] : ['beforePublish', 'onPublished']);
    expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(rejected ? 0 : 1);
    expect(h.sqlite!.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(0);
  });

  it.each((['before', 'after'] as const).flatMap(point =>
    (['missing', 'deleted', 'archived', 'native', 'clear'] as const).map(change => ({ point, change })),
  ))('keeps the handoff unpublished after $change changes $point the publish transaction', async ({ point, change }) => {
    const sqlite = h.sqlite!;
    sqlite.prepare("UPDATE sessions SET sdk_session_id = 'replacement' WHERE id = 's1'").run();
    const mutation = {
      missing: "DELETE FROM sessions WHERE id = 's1'",
      deleted: "UPDATE sessions SET status = 'deleted' WHERE id = 's1'",
      archived: "UPDATE sessions SET status = 'archived' WHERE id = 's1'",
      native: "UPDATE sessions SET sdk_session_id = 'newer' WHERE id = 's1'",
      clear: "UPDATE sessions SET cleared_at = 123 WHERE id = 's1'",
    }[change];
    const onPublished = vi.fn();
    let countAfterTransaction: unknown;
    h.client.tx.mockImplementation(async (name: string, args: { publication?: string }) => {
      if (args.publication !== 'publish') return runInprocTx(sqlite, { name, args });
      if (point === 'before') sqlite.exec(mutation);
      const result = runInprocTx(sqlite, { name, args });
      countAfterTransaction = sqlite.prepare('SELECT count(*) FROM messages').pluck().get();
      if (point === 'after') sqlite.exec(mutation);
      return result;
    });
    await expect(createMessage('s1', { clientId: 'stale-handoff', role: 'agent_switch', content: {} }, {
      beforePublish: async () => {},
      onPublished,
      publicationGuard: { sdkSessionId: 'replacement', clearedAt: null },
    })).rejects.toThrow();
    expect(countAfterTransaction).toBe(point === 'before' ? 0 : 1);
    expect(onPublished).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(0);
    expect(sqlite.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(0);
  });

  it.each(['committed', 'not-committed', 'mismatched'] as const)('recovers only an exact committed publication after a lost receipt: %s', async outcome => {
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    const { onMessageCreated } = await import('../../../embedders/chat-history-embedder');
    const { recordPrRefsForMessage } = await import('../../../git-context/prRefsStore');
    vi.mocked(tapWindowBroadcast).mockClear();
    vi.mocked(onMessageCreated).mockClear();
    vi.mocked(recordPrRefsForMessage).mockClear();
    h.client.tx.mockImplementation(async (name: string, args: { publication?: string }) => {
      if (args.publication !== 'publish') return runInprocTx(h.sqlite!, { name, args });
      if (outcome !== 'not-committed') {
        runInprocTx(h.sqlite!, { name, args });
        if (outcome === 'mismatched') h.sqlite!.prepare("UPDATE messages SET content='Different result'").run();
      }
      throw new Error('Publication receipt lost');
    });
    const beforePublish = vi.fn(async () => {});
    const body = { clientId: 'lost-receipt', role: 'assistant' as const, content: 'Private result' };
    const sending = createMessage('s1', body, { beforePublish });
    if (outcome === 'committed') {
      const receipt = await sending;
      expect(receipt).toMatchObject(body);
      expect(await createMessage('s1', body, { beforePublish })).toEqual(receipt);
      expect(beforePublish).toHaveBeenCalledTimes(2);
      expect(vi.mocked(tapWindowBroadcast).mock.calls.filter(([channel]) => channel === 'local-db:messages:created')).toHaveLength(1);
      expect(h.mediaRefCalls).toHaveLength(1);
      expect(onMessageCreated).toHaveBeenCalledOnce();
      expect(recordPrRefsForMessage).toHaveBeenCalledOnce();
    } else {
      await expect(sending).rejects.toThrow('Publication receipt lost');
      expect(tapWindowBroadcast).not.toHaveBeenCalled();
      expect(h.mediaRefCalls).toEqual([]);
      expect(onMessageCreated).not.toHaveBeenCalled();
      expect(recordPrRefsForMessage).not.toHaveBeenCalled();
    }
    expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(outcome === 'not-committed' ? 0 : 1);
    expect(h.sqlite!.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(0);
  });

  describe('createMessage happy path', () => {
    it('issues no SELECT after the INSERT and returns the inserted row', async () => {
      const msg = await createMessage('s1', {
        clientId: 'c1',
        role: 'tool_result',
        content: 'big tool output',
        toolUseId: 'tu1',
        createdAt: 1000,
      });

      const insertIdx = h.queries.findIndex((q) => /^insert into ["`]?messages["`]?\s/i.test(q));
      expect(insertIdx).toBeGreaterThanOrEqual(0);
      expect(
        h.queries.slice(insertIdx + 1).filter((q) => /\bfrom ["`]?messages["`]?\b/i.test(q)),
      ).toEqual([]);

      expect(msg.clientId).toBe('c1');
      expect(msg.content).toBe('big tool output');
      expect(msg.toolUseId).toBe('tu1');
      expect(msg.createdAt).toBe(new Date(1000).toISOString());
      const stored = h.sqlite!
        .prepare('SELECT content, rewind_at FROM messages WHERE client_id = ?')
        .get('c1') as { content: string; rewind_at: number | null };
      expect(stored).toEqual({ content: 'big tool output', rewind_at: null });
    });

    it('keeps messageToCamel parse semantics on the constructed return value', async () => {
      const numericLike = await createMessage('s1', {
        clientId: 'c-num',
        role: 'user',
        content: '123',
      });
      expect(numericLike.content).toBe(123);

      const objectContent = await createMessage('s1', {
        clientId: 'c-obj',
        role: 'user',
        content: { text: 'hi', files: [] },
      });
      expect(objectContent.content).toEqual({ text: 'hi', files: [] });

      const cited = await createMessage('s1', {
        clientId: 'c-cite',
        role: 'assistant',
        content: 'answerciteopaque tail',
      });
      expect(cited.content).toBe('answer tail');
    });

    it('still returns the existing row on idempotent duplicate create', async () => {
      await createMessage('s1', { clientId: 'dup', role: 'user', content: 'first' });
      const again = await createMessage('s1', { clientId: 'dup', role: 'user', content: 'second' });
      expect(again.content).toBe('first');
    });
  });

  describe('updateMessageContent narrow readback', () => {
    it('re-reads the row without the content column and backfills from the input', async () => {
      await createMessage('s1', {
        clientId: 'u1',
        role: 'tool_result',
        content: 'summary',
        toolUseId: 'tu1',
      });
      h.queries.length = 0;

      const updated = await updateMessageContent('s1', 'u1', 'full text output');
      expect(updated?.content).toBe('full text output');
      expect(updated?.role).toBe('tool_result');

      const postUpdateSelects = h.queries.filter(
        (q) => /^select\b/i.test(q) && /\bfrom ["`]?messages["`]?\b/i.test(q),
      );
      expect(postUpdateSelects.length).toBeGreaterThan(0);
      for (const q of postUpdateSelects) {
        expect(q).not.toMatch(/select[^]*\bcontent\b[^]*from ["`]?messages/i);
      }

      const stored = h.sqlite!
        .prepare('SELECT content FROM messages WHERE client_id = ?')
        .get('u1') as { content: string };
      expect(stored.content).toBe('full text output');
    });

    it('invalidates child history after backfill only for a Claude child', async () => {
      for (const [clientId, agentMeta] of [['child', { parentUuid: 'spawn' }], ['root', {}]] as const) {
        await createMessage('s1', { clientId, role: 'tool_result', agentKind: 'cc', agentMeta, content: 'Summary' });
      }
      h.subagentChange.mockClear();
      await updateMessageContent('s1', 'root', 'Parent result');
      expect(h.subagentChange).not.toHaveBeenCalled();
      await updateMessageContent('s1', 'child', 'Child result');
      expect(h.subagentChange).toHaveBeenCalledTimes(1);
      expect(h.subagentChange.mock.calls[0][0]).toBe('s1');
    });

    it('feeds the media-ref hook with the DB role and the just-written content', async () => {
      await createMessage('s1', { clientId: 'u2', role: 'tool_result', content: 'summary' });
      h.mediaRefCalls.length = 0;

      await updateMessageContent('s1', 'u2', 'full text with cindy-media url');
      expect(h.mediaRefCalls).toEqual([
        { sessionId: 's1', role: 'tool_result', content: 'full text with cindy-media url' },
      ]);
    });

    it('returns null when the row does not exist', async () => {
      const updated = await updateMessageContent('s1', 'missing', 'anything');
      expect(updated).toBeNull();
      expect(h.mediaRefCalls).toEqual([]);
    });

    it('keeps object-content serialization identical to a full readback', async () => {
      await createMessage('s1', { clientId: 'u3', role: 'ask_user', content: { status: 'pending' } });
      const updated = await updateMessageContent('s1', 'u3', { status: 'answered', answers: { q: 'a' } });
      expect(updated?.content).toEqual({ status: 'answered', answers: { q: 'a' } });
      const stored = h.sqlite!
        .prepare('SELECT content FROM messages WHERE client_id = ?')
        .get('u3') as { content: string };
      expect(JSON.parse(stored.content)).toEqual({ status: 'answered', answers: { q: 'a' } });
    });
  });
});
