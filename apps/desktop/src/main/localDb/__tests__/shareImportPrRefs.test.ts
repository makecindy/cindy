import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { patchSessionMetaInDb, setSessionWorktreeRecycle } from '../ipc/sessions.js';
import { queueSessionWorktreeRecycle } from '../../worktree/recycleQueue.js';
import { removeSessionRefsIfDeleted } from '../../cindy-media/ledger.js';
import { bindProjectAliasOwner, listProjectAliases, upsertProjectAlias } from '../ipc/projectAliasesCore.js';
import { createBotProjectNamer, prepareBotProjectWorkspace } from '../../maker-ipc/botProjectMode.js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../client/DbClient';
import * as currentDb from '../client/current.js';
import { reconcileUpdatedMessagePrRefs } from '../messagePrRefs';
import { tx } from '../worker/opHandlers/tx';
import { ghostCards, mcpAppViewStates, messages, migrationMeta, orcaTeams, orcaWorkers, sessionImports, sessionPrRefs, sessions, projectAliases, botSessionLinks, botProfiles, sessionTaskTags, taskTags, sharedTaskEvents, pluginTaskRequests } from '../schema';
import { createShareDraftAuthority } from '../../session-share/shareDraftAuthorityCore';
import { DB_TRANSPORT_OUTCOME_UNKNOWN } from '../client/DbTransport';
import { commitShareImport, createShareImportExecutors, inspectShareFile } from '../../session-share/sessionShareImport';
import { buildPlainFile } from '../../session-share/xdtshareCrypto';
import {
  ensurePrRefsBackfill, listPrRefs, managePrRefs, recordPrRefsForImportedMessages,
  setPrRefsChangedListener,
} from '../../git-context/prRefsStore';

const h = vi.hoisted(() => ({
  client: null as unknown,
  afterCommit: null as (() => void) | null,
  changed: vi.fn(), close: vi.fn(async (_id: string) => {}), closeSharedTask: vi.fn(async () => {}), recycle: vi.fn(async () => {}),
}));
vi.mock('../client/current', () => ({
  getDbClient: () => h.client,
  getCurrentDbClientSnapshot: () => null,
  tryGetDbClient: () => h.client,
  getCurrentDbClientUserId: () => 'share-fixture',
}));
vi.mock('../../maker-ipc/register.js', () => ({ getHandoffProvisioningService: () => undefined }));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: () => ({ closeSession: h.close }) }));
vi.mock('../../device-link/sharedTaskRuntime.js', () => ({ closeSharedTaskForTask: h.closeSharedTask }));
vi.mock('../../cindy-make/manager.js', () => ({ cindyMakeManager: { settleTasksForSession: async () => {} } }));
vi.mock('../../worktree/sessionRemovalRecycle.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../worktree/sessionRemovalRecycle.js')>(),
  hasRegisteredWorktreeForSession: () => false, recycleWorktreeForRemovedSession: h.recycle,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }) }));
vi.mock('../../maker-host/model-route-guard-live.js', () => ({
  resolveNewTaskDefaultModelRoute: async () => ({ model: 'fixture', providerId: null }),
}));
vi.mock('../../maker-host/codex-local-sessions.js', () => ({ importSharedCodexThread: vi.fn(), removeSharedCodexThread: vi.fn() }));
vi.mock('../../worktree/WorktreeManager.js', () => ({ createWorktree: vi.fn(), detectCwd: vi.fn(), removeWorktreeForSession: vi.fn(), suggestName: vi.fn() }));
vi.mock('../../cindy-media/ingest.js', () => ({ ingestMedia: vi.fn() }));
vi.mock('../../cindy-media/ledger.js', () => ({ removeSessionRefs: vi.fn(), removeSessionRefsIfDeleted: vi.fn() }));
vi.mock('../../imageCacheStore.desktop.js', () => ({ getCacheRoot: vi.fn(), getSessionDir: vi.fn(), removeSession: vi.fn(), resolveSafe: vi.fn() }));
vi.mock('../../videoCacheStore.js', () => ({ resolveSafe: vi.fn() }));
vi.mock('../../modelCacheStore.js', () => ({ resolveSafe: vi.fn() }));
vi.mock('../dialogueWorkspace.js', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));

const root = mkdtempSync(path.join(os.tmpdir(), 'share-pr-refs-'));
const sqlite = new Database(':memory:');
const db = drizzle(sqlite);
for (const table of [sessions, messages, sessionImports, sessionPrRefs, migrationMeta, orcaTeams, orcaWorkers, ghostCards, mcpAppViewStates, projectAliases, botSessionLinks, botProfiles, sessionTaskTags, taskTags, sharedTaskEvents, pluginTaskRequests] as SQLiteTable[]) {
  const config = getTableConfig(table);
  sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(c => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
}
sqlite.exec(
  'CREATE UNIQUE INDEX pr_identity ON session_pr_refs(session_id,provider,host,owner,repo,pr_number)',
);
sqlite.exec('CREATE UNIQUE INDEX uniq_session_imports_source ON session_imports(source,source_session_id)');
sqlite.exec('CREATE UNIQUE INDEX shared_identity ON shared_task_events(shared_task_id,kind,revision)');
sqlite.exec('CREATE UNIQUE INDEX message_identity ON messages(session_id,client_id)');
const client = {
  drizzle: db,
  query: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params),
  queryOne: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).get(...params),
  exec: async (sql: string, params: unknown[] = [], preSend?: () => void) => {
    preSend?.();
    return sqlite.prepare(sql).run(...params);
  },
  tx: async (name: string, args: unknown) => {
    const result = tx(sqlite, { name, args });
    h.afterCommit?.();
    return result;
  },
} as unknown as DbClient;
const assertStillValid = () => {
  if (h.client !== client) throw Object.assign(new Error('Account changed'), { code: 'PERMISSION_DENIED' });
};
const scope = {
  dbClient: client,
  assertStillValid,
  refCompensationScope: { journalDir: path.join(root, 'journal'), ownerStorageKey: 'a'.repeat(20), assertStillValid },
};
const url = (n: number) => `https://github.com/example/repo/pull/${n}`;
function row(n: number, overrides: Record<string, unknown> = {}) {
  return { id: `m${n}`, clientId: `c${n}`, role: 'assistant', content: JSON.stringify(url(n)),
    createdAt: 20, rewindAt: null, toolUseId: null, agentMeta: null, ...overrides };
}
const visibleAndHiddenRows = (base: number) => [
  row(base, { role: 'user' }), row(base + 1),
  row(base + 2, { createdAt: 10 }),
  row(base + 3, { rewindAt: 30 }),
  row(base + 4, { role: 'tool_result' }),
  row(base + 5, { agentMeta: JSON.stringify({ mcpApp: true }), content: JSON.stringify({ mcpApp: {
    version: 1, serverId: 'fixture', serverRevision: '1', resourceUri: 'ui://fixture/app',
    tool: { name: 'save', inputSchema: { type: 'object' } }, arguments: { secret: url(base + 6) },
    result: { content: [{ type: 'text', text: url(base + 5) }],
      structuredContent: { secret: url(base + 7) }, _meta: { secret: url(base + 8) } },
  } }) }),
];

async function bundle(brokenWorker = false, activeSdkSessionId: string | null = null) {
  const zip = new JSZip();
  const leadRows = visibleAndHiddenRows(100);
  const workerRows = visibleAndHiddenRows(200);
  if (brokenWorker) workerRows.push(workerRows[0]);
  zip.file('session.json', JSON.stringify({ clearedAt: 10 }));
  zip.file('messages.jsonl', leadRows.map(r => JSON.stringify(r)).join('\n'));
  zip.file('orca/workers/0/session.json', JSON.stringify({ clearedAt: 10 }));
  zip.file('orca/workers/0/messages.jsonl', workerRows.map(r => JSON.stringify(r)).join('\n'));
  zip.file('manifest.json', JSON.stringify({
    formatVersion: 2, minReaderVersion: 2, appVersion: '9.9.9', platform: 'darwin',
    exportedAt: '2026-11-03T00:00:00.000Z', agentKind: 'cc', title: 'PR import fixture',
    workspaceKind: 'project', originalWorkingDir: null,
    sdkSessionIds: activeSdkSessionId ? [activeSdkSessionId] : [],
    activeSdkSessionId,
    exportFidelity: 'db-only', counts: { messages: leadRows.length, media: 0 }, entries: [], transcripts: [],
    orca: { teamStatus: 'active', workers: [{ index: 0, agentKind: 'cc', title: 'Worker', role: 'developer',
      label: 'fixture', status: 'done', focused: false, sdkSessionIds: [], activeSdkSessionId: null,
      counts: { messages: workerRows.length }, transcripts: [] }] },
  }));
  const file = path.join(root, 'fixture.xdtshare');
  writeFileSync(file, buildPlainFile(await zip.generateAsync({ type: 'nodebuffer' })));
  return inspectShareFile(file);
}
function commit(draftId: string) {
  return commitShareImport({ draftId, workingDir: root, projectsRootOverride: path.join(root, 'claude'),
    sharedMediaRootOverride: path.join(root, 'media'), piSessionsRootOverride: path.join(root, 'pi') }, scope);
}
const numbers = async (id: string) => (await listPrRefs(id)).map(r => r.prNumber).sort((a, b) => a - b);

beforeEach(() => {
  sqlite.exec('DELETE FROM session_imports; DELETE FROM sessions; DELETE FROM messages; DELETE FROM session_pr_refs; DELETE FROM migration_meta; DELETE FROM orca_teams; DELETE FROM orca_workers;');
  db.insert(migrationMeta).values({ key: 'git_context_pr_refs_backfill_v2', value: 'done' }).run();
  h.client = client;
  h.afterCommit = null;
  h.changed.mockReset();
  h.closeSharedTask.mockReset();
  setPrRefsChangedListener(h.changed);
});
afterAll(() => { sqlite.close(); rmSync(root, { recursive: true, force: true }); });

describe('share import PR associations', () => {
  it('publishes only persisted public lead and worker mentions after backfill is complete', async () => {
    const draft = await bundle();
    const result = await commit(draft.draftId);
    const worker = db.select().from(orcaWorkers).get()!;
    expect(await numbers(result.sessionId)).toEqual([100, 101, 105]);
    expect(await numbers(worker.sessionId)).toEqual([200, 201, 205]);
    expect(h.changed.mock.calls.map(([id]) => id).sort()).toEqual([result.sessionId, worker.sessionId].sort());
    await ensurePrRefsBackfill();
    expect(db.select().from(sessionPrRefs).all()).toHaveLength(6);
    await expect(commit(draft.draftId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(db.select().from(sessions).all()).toHaveLength(2);
  });

  it('reconciles an acknowledged-by-SQLite import with its original document and never imports twice', async ({ onTestFinished }) => {
    db.insert(sessions).values({
      id: 'replaced-session', title: 'Previous', workingDir: root, workspaceKind: 'project',
      status: 'active', sdkSessionId: 'sdk-conflict-1', agentKind: 'cc', createdAt: 1, updatedAt: 1,
    }).run();
    const { draftId } = await bundle(false, 'sdk-conflict-1');
    const finalizedReplaced: Array<Array<{ id: string; status: 'active' | 'archived' }>> = [];
    let failFinalizeOnce = true;
    const finalizeHost = vi.fn(async (replaced: Array<{ id: string; status: 'active' | 'archived' }>, check: () => void) => {
      check();
      finalizedReplaced.push(replaced);
      if (failFinalizeOnce) {
        failFinalizeOnce = false;
        throw new Error('transient host cleanup failure');
      }
    });
    const submit = vi.fn<Parameters<typeof createShareImportExecutors>[1]>((options, guard, onSubmitting) =>
      commitShareImport(
        {
          ...options,
          projectsRootOverride: path.join(root, 'claude'),
          sharedMediaRootOverride: path.join(root, 'media'),
        },
        {
          ...scope,
          assertStillValid: guard,
          onSubmitting: (submission) => {
            onSubmitting(submission, (check) => finalizeHost(submission.receipt.replacedSessions, check));
          },
        },
      ));
    const authority = createShareDraftAuthority(createShareImportExecutors(client, submit), () => Date.now());
    let writeAllowed = true;
    const assertWriteAllowed = () => {
      assertStillValid();
      if (!writeAllowed) throw Object.assign(new Error('write held'), { code: 'PERMISSION_DENIED' });
    };
    const issuer = { document: {}, origin: 'document' as const, read: assertStillValid, write: assertWriteAllowed };
    authority.bindInspected(draftId, issuer);
    const clock = vi.spyOn(Date, 'now');
    onTestFinished(() => clock.mockRestore());
    const afterTimeout = Date.now() + 11 * 60_000;
    h.afterCommit = () => {
      clock.mockReturnValue(afterTimeout);
      throw Object.assign(new Error('lost reply'), { code: DB_TRANSPORT_OUTCOME_UNKNOWN });
    };
    const choices = { workingDir: root, overwrite: true };
    await expect(authority.commit(issuer, draftId, choices)).rejects.toMatchObject({ code: DB_TRANSPORT_OUTCOME_UNKNOWN });
    expect(db.select().from(sessionPrRefs).all()).toHaveLength(0);
    clock.mockReturnValue(afterTimeout + 10 * 60_000 - 1);
    await expect(authority.commit({ ...issuer, document: {} }, draftId, choices)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(authority.commit(issuer, draftId, { workingDir: null, overwrite: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    writeAllowed = false;
    await expect(authority.commit(issuer, draftId, choices)).rejects.toThrow('write held');
    expect(h.closeSharedTask).not.toHaveBeenCalled();
    expect(db.select().from(sessionPrRefs).all()).toHaveLength(0);
    expect(finalizeHost).not.toHaveBeenCalled();
    await expect(commit(draftId)).rejects.toMatchObject({ code: 'SHARE_IMPORT_FAILED' });
    expect(submit).toHaveBeenCalledTimes(1);
    writeAllowed = true;
    await expect(authority.commit(issuer, draftId, choices)).rejects.toThrow('transient host cleanup failure');
    expect(h.closeSharedTask).toHaveBeenCalledWith('replaced-session', client);
    expect(db.select().from(sessionPrRefs).all()).toHaveLength(6);
    expect(finalizedReplaced).toEqual([[{ id: 'replaced-session', status: 'active' }]]);
    await expect(commit(draftId)).rejects.toMatchObject({ code: 'SHARE_IMPORT_FAILED' });
    expect(submit).toHaveBeenCalledTimes(1);
    const receipt = await authority.commit(issuer, draftId, choices);
    expect(receipt.orcaWorkers).toBe(1);
    expect('replacedSessions' in receipt).toBe(false);
    expect(finalizeHost).toHaveBeenCalledTimes(2);
    expect(db.select().from(sessionImports).all()).toMatchObject([
      { sessionId: receipt.sessionId, source: 'shared', mode: 'handoff', status: 'ready' },
    ]);
    expect(db.select().from(sessionPrRefs).all()).toHaveLength(6);
    const activeSessions = db.select().from(sessions).all().filter((row) => row.status !== 'deleted');
    expect(activeSessions.map((row) => row.id)).toContain(receipt.sessionId);
    expect(activeSessions).toHaveLength(2);
    await expect(commit(draftId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(authority.commit(issuer, draftId, choices)).resolves.toEqual(receipt);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('reconciles an embedded lost reply after commit without duplicating sessions and blocks unknown retries', async () => {
    const committedBundle = await bundle();
    let txCalls = 0;
    const lostAfterCommitClient: DbClient = {
      ...client,
      tx: async <R,>(name: string, args?: unknown, transfer?: unknown[], guard?: () => void): Promise<R> => {
        txCalls += 1;
        await client.tx<R>(name, args, transfer, guard);
        throw Object.assign(new Error('lost reply'), { code: DB_TRANSPORT_OUTCOME_UNKNOWN });
      },
    } as unknown as DbClient;
    const runEmbedded = (
      draftId: string,
      dbClient: DbClient,
      workingDir: string | null = root,
      assertValid = scope.assertStillValid,
    ) =>
      commitShareImport(
        {
          draftId,
          workingDir,
          projectsRootOverride: path.join(root, 'claude'),
          sharedMediaRootOverride: path.join(root, 'media'),
          piSessionsRootOverride: path.join(root, 'pi'),
        },
        { ...scope, dbClient, assertStillValid: assertValid },
      );

    await expect(runEmbedded(committedBundle.draftId, lostAfterCommitClient)).rejects.toMatchObject({
      code: DB_TRANSPORT_OUTCOME_UNKNOWN,
    });
    await expect(runEmbedded(committedBundle.draftId, client)).rejects.toMatchObject({
      code: 'SHARE_IMPORT_FAILED',
    });
    await expect(runEmbedded(committedBundle.draftId, lostAfterCommitClient, null)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    let checks = 0;
    await expect(
      runEmbedded(committedBundle.draftId, lostAfterCommitClient, root, () => {
        checks += 1;
        if (checks === 4) throw Object.assign(new Error('transient lease interruption'), { code: 'PERMISSION_DENIED' });
        scope.assertStillValid();
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const recovered = await runEmbedded(committedBundle.draftId, lostAfterCommitClient);
    expect(txCalls).toBe(1);
    expect(db.select().from(sessions).all()).toHaveLength(2);
    expect(db.select().from(sessions).all().map((row) => row.id)).toContain(recovered.sessionId);
    await expect(runEmbedded(committedBundle.draftId, lostAfterCommitClient)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    const uncommittedBundle = await bundle();
    let uncommittedTxCalls = 0;
    const lostBeforeCommitClient: DbClient = {
      ...client,
      tx: async (): Promise<never> => {
        uncommittedTxCalls += 1;
        throw Object.assign(new Error('lost reply'), { code: DB_TRANSPORT_OUTCOME_UNKNOWN });
      },
    } as unknown as DbClient;
    await expect(runEmbedded(uncommittedBundle.draftId, lostBeforeCommitClient)).rejects.toMatchObject({
      code: DB_TRANSPORT_OUTCOME_UNKNOWN,
    });
    await expect(runEmbedded(uncommittedBundle.draftId, lostBeforeCommitClient)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(uncommittedTxCalls).toBe(1);
    expect(db.select().from(sessions).all()).toHaveLength(2);

    const definiteFailBundle = await bundle();
    let failOnce = true;
    const definiteFailClient: DbClient = {
      ...client,
      tx: async <R,>(name: string, args?: unknown, transfer?: unknown[], guard?: () => void): Promise<R> => {
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error('sqlite busy'), { code: 'SQLITE_BUSY' });
        }
        return client.tx<R>(name, args, transfer, guard);
      },
    } as unknown as DbClient;
    await expect(runEmbedded(definiteFailBundle.draftId, definiteFailClient)).rejects.toMatchObject({
      code: 'SQLITE_BUSY',
    });
    const retried = await runEmbedded(definiteFailBundle.draftId, definiteFailClient);
    expect(db.select().from(sessions).all().map((row) => row.id)).toContain(retried.sessionId);
  });

  it('rechecks the lease at SQLite dispatch when pruning obsolete message references', async () => {
    const { sessionId } = await commit((await bundle()).draftId);
    sqlite.prepare("UPDATE messages SET content = 'edited' WHERE session_id = ?").run(sessionId);
    const before = await numbers(sessionId);
    let admitted = true;
    const calls: string[] = [];
    const guardedClient: DbClient = { ...client, async exec(sql, params = [], preSend) {
      calls.push(sql);
      admitted = false;
      preSend?.();
      return sqlite.prepare(sql).run(...params);
    } };
    const guard = () => { if (!admitted) throw Error('lease retired'); };
    await expect(reconcileUpdatedMessagePrRefs(guardedClient, sessionId, 'edited', () => true, guard)).rejects.toThrow('lease retired');
    expect(calls).toHaveLength(1);
    expect(await numbers(sessionId)).toEqual(before);
  });

  it('keeps manual removals hidden and repeated import reconciliation idempotent', async () => {
    const result = await commit((await bundle()).draftId);
    const [ref] = await listPrRefs(result.sessionId);
    await managePrRefs(result.sessionId, { action: 'remove', id: ref.id }, async () => undefined);
    await recordPrRefsForImportedMessages(result.sessionId);
    await recordPrRefsForImportedMessages(result.sessionId);
    expect(await numbers(result.sessionId)).toEqual([100, 101, 105].filter(n => n !== ref.prNumber));
    expect(db.select().from(sessionPrRefs).all()).toHaveLength(6);
  });

  it('rolls back the graph and emits no associations when a worker insert fails, then allows retry', async () => {
    await expect(commit((await bundle(true)).draftId)).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_UNIQUE' });
    expect(db.select().from(sessions).all()).toEqual([]);
    expect(db.select().from(messages).all()).toEqual([]);
    expect(db.select().from(sessionPrRefs).all()).toEqual([]);
    expect(h.changed).not.toHaveBeenCalled();
    const result = await commit((await bundle()).draftId);
    expect(await numbers(result.sessionId)).toEqual([100, 101, 105]);
  });

  it.each(['after commit', 'between tasks'])('stops publication on account invalidation %s', async (when) => {
    const invalidate = () => { h.client = { drizzle: db }; };
    if (when === 'after commit') h.afterCommit = invalidate;
    else h.changed.mockImplementationOnce(invalidate);
    const draft = await bundle();
    await expect(commit(draft.draftId)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(db.select().from(sessions).all()).toHaveLength(2);
    expect(db.select().from(sessionPrRefs).all()).toHaveLength(when === 'after commit' ? 0 : 3);
    expect(h.changed).toHaveBeenCalledTimes(when === 'after commit' ? 0 : 1);
    h.client = client;
    await expect(commit(draft.draftId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

it('binds project rename and first project setup to the original SQLite alias transaction', async ({ onTestFinished }) => {
  const other = new Database(':memory:');
  other.exec('CREATE TABLE project_aliases(project_key TEXT PRIMARY KEY, alias TEXT, updated_at INTEGER)');
  const makeClient = (handle: Database.Database, beforeSend: () => void) => ({
    drizzle: drizzle(handle),
    tx: async (name: string, args: unknown, _transfer: unknown, guard?: () => void) => {
      beforeSend(); guard?.(); return tx(handle, { name, args });
    },
  }) as unknown as DbClient;
  const b = makeClient(other, () => {});
  const snapshot = vi.spyOn(currentDb, 'getCurrentDbClientSnapshot');
  onTestFinished(() => snapshot.mockRestore());
  try {
    for (const [mode, switchAt] of [['rename', 'list'], ['first', 'list'], ['rename', 'dispatch'], ['first', 'dispatch']]) {
      const a = makeClient(sqlite, () => { if (switchAt === 'dispatch') h.client = b; });
      h.client = a;
      const first = { client: a, userId: 'A', clientEpoch: 1 }, second = { client: b, userId: 'B', clientEpoch: 2 };
      snapshot.mockImplementation(() => h.client === a ? first : second);
      const owner = bindProjectAliasOwner({ client: a, assertCurrent() {} });
      const name = createBotProjectNamer({
        list: async bound => {
          const rows = await listProjectAliases(bound);
          if (switchAt === 'list') h.client = b;
          return rows;
        },
        upsert: upsertProjectAlias,
      });
      const changed = mode === 'rename' ? name('buddy', root, 'New', 'Old', owner) :
        prepareBotProjectWorkspace({ botId: 'buddy', displayName: 'New', ownerRoot: root,
          assertWritable: owner.assertCurrent, aliasScope: owner }, name);
      await expect(changed).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(h.client).toBe(b);
      for (const handle of [sqlite, other]) expect(handle.prepare('SELECT * FROM project_aliases').all()).toEqual([]);
    }
  } finally { h.client = client; other.close(); }
});

it('archives through a guarded writer and closes, releases media and recycles only while admitted', async ({ onTestFinished }) => {
  setSessionWorktreeRecycle(async () => {});
  onTestFinished(() => setSessionWorktreeRecycle(null));
  const media = vi.mocked(removeSessionRefsIfDeleted).mockResolvedValue(0);
  const guarded = { ...client, drizzleWithPreSend: () => drizzle(sqlite) };
  h.client = guarded;
  for (const revoke of [false, true]) {
    const id = revoke ? 'retired' : 'active-lease';
    db.insert(sessions).values({ id, title: id, workspaceKind: 'dialogue', status: 'active', createdAt: 1, updatedAt: 1 }).run();
    let admitted = true;
    const beforeWrite = () => { if (!admitted) throw Error('lease retired'); };
    const blocked = Promise.withResolvers<void>();
    const preceding = queueSessionWorktreeRecycle(() => blocked.promise);
    h.close.mockClear(); media.mockClear(); h.recycle.mockClear();
    try {
      await patchSessionMetaInDb(id, { status: 'archived' }, { beforeWrite });
      if (revoke) admitted = false;
    } finally { blocked.resolve(); await preceding; await queueSessionWorktreeRecycle(async () => {}); }
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get(id)).toBe('archived');
    for (const effect of [h.close, media, h.recycle]) expect(effect).toHaveBeenCalledTimes(revoke ? 0 : 1);
  }
});
