import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { tryAcquireReviewSourceLease, releaseReviewSourceLease } from '../../reviewer/reviewSourceLease';
import { exportSessionShare } from '../../session-share/sessionShareExport';
import { openPayload } from '../../session-share/xdtshareCrypto';
import { backupDb } from '../backup';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { getMessagesForHistory } from '../chatHistoryReader';
import { createDbClient, type DbClient } from '../client/DbClient';
import { createDbClientForHandle } from '../client/createDbClientForHandle';
import { setCurrentDbClient, clearCurrentDbClient } from '../client/current';
import { writeWindowMessageAgentMeta } from '../messageMutations';
import { checkMigrationCompatibility, prepareMigrationRuntimeManifest, readSchemaVersion, runMigrationReplay } from '../migrationRunner';
import { runSchemaStartupPolicy } from '../schemaStartupPolicy';
import type { DbTxArgsByName, DbTxResultByName } from '../client/tx/types';
import * as schema from '../schema';

const desktop = path.resolve(__dirname, '../../../..');
const resources = path.join(desktop, 'drizzle');
const migration = '0177_review_start_receipts';
const owner = { instanceId: 'original', processId: 491 };
const key = { sourceSessionId: 'source', operationId: 'operation', ownerScope: 'account-a' };
const reserve = { ...key, action: 'reserve', owner, childId: 'child', messageId: 'lease', createdAt: 100 } as const;
const vecLibraries: Partial<Record<NodeJS.Platform, string>> = { win32: 'vec0.dll', darwin: 'vec0.dylib', linux: 'vec0.so' };
const vecLibrary = vecLibraries[process.platform];

function receiptTx(client: DbClient, args: DbTxArgsByName['reviewStart.receipt']) {
  return client.tx<DbTxResultByName['reviewStart.receipt']>('reviewStart.receipt', args);
}

describe.skipIf(!vecLibrary)('review startup on a shared database', () => {
  let root: string;
  let file: string;
  let db: ReturnType<typeof createBetterSqliteDatabase>;
  let client: ReturnType<typeof createDbClientForHandle>;
  let previous: string;

  function open(filePath: string) {
    const connection = createBetterSqliteDatabase(filePath);
    let ok = false;
    try {
      connection.pragma('foreign_keys = ON');
      connection.loadExtension(path.join(desktop, 'native/sqlite-vec', process.platform + '-' + process.arch,
        vecLibrary!));
      ok = true;
      return connection;
    } finally {
      if (!ok) connection.close();
    }
  }
  function start(connection: typeof db, dir: string, readOnly = false) {
    return runSchemaStartupPolicy({
      sharedPassive: false, readOnly,
      checkCompatibility: () => checkMigrationCompatibility(connection, dir, connection.name),
      checkReadOnlyInvariants: () => ({ compatible: true }),
      prepareRuntimeManifest: () => { prepareMigrationRuntimeManifest(connection.name, dir, readSchemaVersion(connection)); },
      runMigrations: async () => { runMigrationReplay(connection, { drizzleDir: dir }); },
      handleSchemaDrift: async () => {}, cleanupSchemaDdl: () => {},
    });
  }
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-start-store-'));
    previous = path.join(root, 'previous');
    fs.mkdirSync(path.join(previous, 'scripts'), { recursive: true });
    for (const folder of ['', 'scripts']) {
      for (const name of fs.readdirSync(path.join(resources, folder))) {
        if (name !== 'package.json' && (!/^\d{4}_/.test(name) || name.slice(0, 4) >= migration.slice(0, 4))) continue;
        const source = path.join(resources, folder, name);
        const target = path.join(previous, folder, name);
        try { fs.linkSync(source, target); } catch { fs.copyFileSync(source, target); }
      }
    }
    const seed = open(path.join(root, 'seed.db'));
    try {
      await start(seed, previous);
      seed.prepare('INSERT INTO sessions(id,created_at,updated_at) VALUES (?,1,1)').run(key.sourceSessionId);
    } finally { seed.close(); }
  });
  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(root, 'case-')), 'user.db');
    fs.copyFileSync(path.join(root, 'seed.db'), file);
    db = open(file);
    db.pragma('journal_mode = WAL');
    client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    setCurrentDbClient(client, 'account-a');
  });
  afterEach(() => { clearCurrentDbClient(client); if (db?.open) db.close(); });
  afterAll(async () => { if (root) await fs.promises.rm(root, { recursive: true, force: true }); });

  it('keeps an existing Desktop connection usable and rejects a cold downgrade', async () => {
    expect((await start(db, previous)).ready).toBe(true);
    expect((await start(db, previous, true)).ready).toBe(true);
    const child = fork(path.join(__dirname, 'fixtures/reviewStartLegacyWriter.ts'), [file, previous],
      { execArgv: ['--import', 'tsx'] });
    const exited = once(child, 'exit');
    const waitMessage = () => Promise.race([once(child, 'message'), exited.then(() => { throw new Error('Legacy writer exited'); })]);
    try {
      expect((await waitMessage())[0]).toEqual({ version: 176 });
      await start(db, resources);
      const response = waitMessage();
      child.send('continue');
      expect((await response)[0]).toEqual({ code: 'SQLITE_BUSY_SNAPSHOT', changes: 1, acquired: true, released: true });
      expect((await exited)[0]).toBe(0);
      expect(db.prepare('SELECT title FROM sessions WHERE id=?').pluck().get('source')).toBe('confirmed');
      db.close();
      db = open(file);
      await expect(start(db, previous)).rejects.toMatchObject({ code: 'applied-migration-missing-from-application' });
      expect((await start(db, previous, true)).ready).toBe(false);
      expect((await start(db, resources)).ready).toBe(true);
      expect((await start(db, resources, true)).ready).toBe(true);
      expect(db.prepare('SELECT COUNT(*) FROM migration_history WHERE seq=177').pluck().get()).toBe(1);
    } finally { if (child.exitCode === null) child.kill(); }
  });

  it('arbitrates with a legacy writer and rejects a stale holder before touching the card or the newer lease', async () => {
    await start(db, resources);
    const second = await createDbClient({ useInlineWorker: true, dbPath: file, drizzleDir: resources });
    try {
      const old = { sourceSessionId: 'source', runId: 'old', owner, createdAt: 102 };
      const acquire = () => receiptTx(second, reserve);
      expect(await tryAcquireReviewSourceLease(client, old)).toBe(true);
      expect(await acquire()).toBeNull();
      expect(await releaseReviewSourceLease(client, old)).toBe(true);
      const first = await acquire();
      expect(first).toMatchObject({ phase: 'reserved', revision: 0, childId: 'child' });
      expect(await acquire()).toEqual(first);
      expect(await tryAcquireReviewSourceLease(client, old)).toBe(false);
      expect(await receiptTx(second, { ...key, action: 'read', ownerScope: 'other' })).toBeNull();
      expect(await releaseReviewSourceLease(client, { ...old, runId: key.operationId })).toBe(true);
      expect(await tryAcquireReviewSourceLease(client, old)).toBe(true);
      const args = { ...key, token: first!.originalToken, revision: 0 };
      expect(await receiptTx(second, { ...args, action: 'createCard', messageId: 'card',
        targetKind: 'task', agentKind: 'cc' })).toBeNull();
      expect(await receiptTx(second, { ...args, action: 'abandonReservation' })).toBeNull();
      expect(await receiptTx(second, { ...key, action: 'read' })).toEqual(first);
      expect(db.prepare("SELECT COUNT(*) FROM messages WHERE rewind_at IS NULL").pluck().get()).toBe(0);
      expect(await releaseReviewSourceLease(client, old)).toBe(true);
    } finally { await second.dispose(); }
  });

  it('rolls back a killed writer inside reservation and card creation, then reopens the exact committed state', async () => {
    await start(db, resources);
    function crash(action: string) {
      const child = spawnSync(process.execPath, ['--import', 'tsx', path.join(__dirname, 'fixtures/reviewStartCrash.ts'),
        file, action, JSON.stringify(reserve)], { encoding: 'utf8', timeout: 30_000 });
      expect(child.error).toBeUndefined();
      expect(child.stderr, child.stderr).toContain('inside SQLite write');
      expect(child.status).not.toBe(0);
    }
    crash('reserve');
    expect(await receiptTx(client, { ...key, action: 'read' })).toBeNull();
    expect(db.prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(0);
    const held = await receiptTx(client, reserve);
    crash('createCard');
    expect(await receiptTx(client, { ...key, action: 'read' })).toEqual(held);
    expect(db.prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(1);
    const args = { ...key, action: 'createCard' as const, token: held!.originalToken, revision: 0,
      targetKind: 'task' as const, agentKind: 'cc', messageId: 'card' };
    expect(await receiptTx(client, { ...args, revision: 7 })).toBeNull();
    expect(await receiptTx(client, args)).toMatchObject({ phase: 'card-created', revision: 1 });
    expect(await receiptTx(client, args)).toBeNull();
    expect(db.prepare("SELECT client_id FROM messages WHERE rewind_at IS NULL").pluck().all()).toEqual([held!.cardId]);
  });

  it('keeps a private baseline out of share, rewound history and window metadata writes while retaining it in database backup', async () => {
    await start(db, resources);
    const held = await receiptTx(client, reserve);
    const sentinel = 'private-review-material-digest';
    db.prepare("UPDATE review_start_receipts SET publish_basis = ?").run(JSON.stringify({ version: 1, digest: sentinel }));
    await receiptTx(client, { ...key, action: 'createCard', token: held!.originalToken,
      revision: 0, messageId: 'public-card', targetKind: 'task', agentKind: 'cc' });
    const before = db.prepare('SELECT * FROM review_start_receipts').get();
    const setOutcome = db.prepare('UPDATE review_start_receipts SET outcome = ?');
    for (const invalid of ['{}', JSON.stringify({ version: 1, data: '字'.repeat(350_000) })]) {
      expect(() => setOutcome.run(invalid)).toThrow();
    }
    db.prepare("INSERT INTO messages(id,session_id,client_id,role,content,created_at,rewind_at) VALUES ('old','source',?,'user','public-history',1,2)").run(key.operationId);
    const report = await exportSessionShare({ sessionId: 'source', targetPath: file + '.xdtshare', excludeMedia: true });
    expect(report.status).toBe('ok');
    const zip = await JSZip.loadAsync(openPayload(fs.readFileSync(file + '.xdtshare')).zipBytes);
    expect(await zip.file('messages.jsonl')!.async('string')).toContain('public-history');
    for (const entry of Object.values(zip.files)) expect(await entry.async('string')).not.toContain(sentinel);
    const history = await getMessagesForHistory({ sessionIds: ['source'], workdir: null, fromMs: null, toMs: null,
      agentKind: null, roles: null, includeRewound: true, limit: 50, cursor: null, order: 'asc' });
    expect(JSON.stringify(history.items)).toContain('public-history');
    expect(JSON.stringify(history.items)).not.toContain(sentinel);
    await writeWindowMessageAgentMeta(client, 'source', held!.cardId, null);
    expect(db.prepare("SELECT agent_meta FROM messages WHERE id='public-card'").pluck().get()).toBeNull();
    expect(db.prepare('SELECT * FROM review_start_receipts').get()).toEqual(before);
    const saved = open(await backupDb(db, file) as string);
    try { expect(saved.prepare('SELECT * FROM review_start_receipts').get()).toEqual(before); }
    finally { saved.close(); }
  });

  it('retains only referenced archived routine history until the final receipt is cleared', async () => {
    await start(db, resources);
    db.exec("INSERT INTO bot_profiles(id,display_name,created_at,updated_at) VALUES ('bot','local',1,1)");
    for (const id of ['child', 'unreferenced']) {
      db.prepare("INSERT INTO sessions(id,source,status,created_at,updated_at) VALUES (?,'bot','archived',1,1)").run(id);
      db.prepare(`INSERT INTO bot_session_links(id,bot_id,session_id,role,route_key,created_at,archived_at)
        VALUES (?,'bot',?,'history',?,1,2)`).run(id, id, 'routine:' + id + ':0f8fad5b-d9cb-469f-a165-70867728950e');
    }
    await receiptTx(client, reserve);
    const prune = () => client.tx('bots.pruneEmptyLegacyRoutineHistory', { neverDispatchedSessionIds: ['child', 'unreferenced'] });
    const remaining = () => db.prepare("SELECT id FROM sessions WHERE source='bot' ORDER BY id").pluck().all();
    expect(await prune()).toEqual({ removed: 1, botIds: ['bot'] });
    expect(remaining()).toEqual(['child']);
    db.exec("UPDATE sessions SET cleared_at=99 WHERE id='source'");
    expect(await prune()).toEqual({ removed: 0, botIds: [] });
    db.exec("UPDATE sessions SET cleared_at=100 WHERE id='source'");
    expect(await receiptTx(client, { ...key, action: 'read' })).toBeNull();
    expect(await prune()).toEqual({ removed: 1, botIds: ['bot'] });
    expect(remaining()).toEqual([]);
    expect(await receiptTx(client, reserve)).toBeNull();
  });

  it('allows a fresh reservation after clearing a reserved operation', async () => {
    await start(db, resources);
    const first = await receiptTx(client, reserve);
    db.exec("UPDATE sessions SET cleared_at=101 WHERE id='source'");
    const next = await receiptTx(client, { ...reserve, operationId: 'next', childId: 'next-child',
      messageId: 'next-lease', createdAt: 102 });
    expect(next).toMatchObject({ phase: 'reserved', operationId: 'next' });
    expect(await receiptTx(client, { ...key, action: 'abandonReservation',
      token: first!.originalToken, revision: 0 })).toBeNull();
    expect(await receiptTx(client, { ...key, operationId: 'next', action: 'read' })).toEqual(next);
    expect(await releaseReviewSourceLease(client, { sourceSessionId: 'source', runId: 'next', owner })).toBe(true);
  });

  it.each(['replacement', 'card-created'])('preserves the %s lease when clearing source history', async mode => {
    await start(db, resources);
    const first = await receiptTx(client, reserve);
    const lease = { sourceSessionId: 'source', runId: key.operationId, owner, createdAt: 100 };
    if (mode === 'replacement') {
      expect(await releaseReviewSourceLease(client, lease)).toBe(true);
      lease.runId = 'other';
      expect(await tryAcquireReviewSourceLease(client, lease)).toBe(true);
    } else {
      expect(await receiptTx(client, { ...key, action: 'createCard', token: first!.originalToken,
        revision: 0, targetKind: 'task', agentKind: 'cc', messageId: 'card' })).toMatchObject({ phase: 'card-created' });
    }
    db.exec("UPDATE sessions SET cleared_at=101 WHERE id='source'");
    expect(await receiptTx(client, { ...key, action: 'read' })).toBeNull();
    expect(await releaseReviewSourceLease(client, lease)).toBe(true);
  });

  it('keeps the source list count exact when a review lease is reserved, released or interrupted', async () => {
    await start(db, resources);
    const counts = () => db.prepare(`SELECT list_message_count AS cached,
      (SELECT count(*) FROM messages WHERE session_id = 'source') AS actual FROM sessions WHERE id = 'source'`).get();
    const settle = () => db.exec("UPDATE sessions SET list_message_count = (SELECT count(*) FROM messages WHERE session_id = 'source') WHERE id = 'source'");
    settle();
    const recovered = await receiptTx(client, reserve);
    expect(counts()).toEqual({ cached: 1, actual: 1 });
    const transition = { ...key, action: 'transition' as const, token: recovered!.originalToken };
    expect(await receiptTx(client, { ...transition, revision: 0, command: { step: 'recover', completedAt: 110 } }))
      .toMatchObject({ phase: 'interrupted', holderToken: recovered!.originalToken });
    expect(await receiptTx(client, { ...transition, revision: 1, command: { step: 'release' } })).toMatchObject({ holderToken: null });
    expect(counts()).toEqual({ cached: null, actual: 0 });

    settle();
    const interrupted = await receiptTx(client, { ...reserve, operationId: 'next', childId: 'next-child', messageId: 'next-lease' });
    expect(counts()).toEqual({ cached: 1, actual: 1 });
    expect(await receiptTx(client, { ...key, operationId: 'next', action: 'transition', token: interrupted!.originalToken,
      revision: 0, command: { step: 'interrupt', completedAt: 120 } })).toMatchObject({ phase: 'failed', holderToken: null });
    expect(counts()).toEqual({ cached: null, actual: 0 });
  });

  it('abandons only a still-reserved operation and releases its exact token', async () => {
    await start(db, resources);
    const receipt = await receiptTx(client, reserve);
    const abandon = { ...key, action: 'abandonReservation' as const, revision: 0, token: receipt!.originalToken };
    expect(await receiptTx(client, { ...abandon, token: 'stale' })).toBeNull();
    expect(await receiptTx(client, abandon)).toMatchObject({ phase: 'interrupted', revision: 1, holderToken: null });
    const next = await receiptTx(client, { ...reserve, operationId: 'next', childId: 'next-child' });
    expect(next?.originalToken).not.toBe(abandon.token);
    expect(await receiptTx(client, abandon)).toBeNull();
    expect(db.prepare("SELECT content FROM messages WHERE client_id='review:source-lease:v1'").pluck().get()).toBe(next!.originalToken);
  });

  it.each(['soft', 'physical'])('invalidates receipts on %s source deletion', async mode => {
    await start(db, resources);
    const held = await receiptTx(client, reserve);
    expect(held?.phase).toBe('reserved');
    if (mode === 'soft') db.exec("UPDATE sessions SET status='deleted' WHERE id='source'");
    else db.exec("DELETE FROM sessions WHERE id='source'");
    expect(await receiptTx(client, { ...key, action: 'read' })).toBeNull();
    expect(await receiptTx(client, reserve)).toBeNull();
  });
});
