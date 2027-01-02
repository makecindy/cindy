import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildAttachmentOssRef, parseAttachmentOssRef, TASK_MIGRATION_CHANNEL } from '@cindy/device-link';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { commitVolatileAppSession, getActiveAppSession } from '../../appSessionState';
import { withCrossProcessLock } from '../../device-link/crossProcessLock';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import * as schema from '../../localDb/schema';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath';
import { migrationScope } from '../journal';
import { createTaskMigrationService, type TaskMigrationAdmission } from '../serviceCore';

function unexpected(): never {
  throw new Error('Unexpected external operation');
}

const previousDir = getUserDataDir();
const previousSession = getActiveAppSession();
const id = randomUUID();
const cancel = { action: 'cancel-receive', id, sourceSessionId: 'source' };
const packet = Buffer.from('{}');
const integrity = { size: packet.length, sha256: createHash('sha256').update(packet).digest('hex') };
const file = { ...integrity, ref: buildAttachmentOssRef({ ...integrity, ossKey: 'manifest' }) };
const receive = {
  ...cancel, action: 'receive', targetProject: null,
  files: { manifest: file, session: file, workspace: file },
};

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'migration-core-'));
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', 'alice');
  const db = new Database(path.join(dir, 'fixture.sqlite'));
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT); CREATE TABLE recent_workdirs(path TEXT, last_used_at INTEGER)');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'alice');
  const journal = migrationScope();
  const events = {
    held: false, leased: true, document: true, controller: true,
    afterQuery: () => {}, afterPacket: () => {}, onView: () => {},
    beforeWrite: () => {}, afterWrite: () => {},
  };
  const query = client.queryOne;
  client.queryOne = async <T>(sql: string, params?: unknown[]) => {
    const result = await query<T>(sql, params);
    events.afterQuery();
    return result;
  };
  const service = createTaskMigrationService({
    fs, getPath: () => dir,
    getSelfDeviceId() { events.onView(); return 'receiver'; },
    readDeviceLinkSettings: () => ({ remoteControlEnabled: events.controller, revokedControllers: [] }),
    parseRemoteAttachmentRef: parseAttachmentOssRef,
    async materializeRemoteAttachment(ref, destination) {
      expect(ref.ossKey).toBe('manifest');
      await fs.writeFile(destination, packet, { flag: 'wx' });
      events.afterPacket();
    },
    upsertRecentWorkdir: unexpected, emitSessionCreated: unexpected, remoteInvoke: unexpected,
    tryUploadPeerAttachment: unexpected, uploadLocalFile: unexpected, removeRemote: unexpected,
    maxMediaBytes: 1024, captureMediaRefCompensationScope: unexpected, exportSessionShare: unexpected,
    commitShareImport: unexpected, inspectShareFile: unexpected, cancelShareDraft: unexpected,
    getMakerIfReady: unexpected, getProviderService: unexpected, deviceOffersModel: unexpected, createWorktree: unexpected,
    getWorktreeForSession: unexpected, removeWorktreeForSession: unexpected,
  });
  service.configure(async (sessionId, workingDir, preSend) => {
    events.beforeWrite();
    await client.exec('INSERT INTO sessions (id, working_dir) VALUES (?, ?)', [sessionId, workingDir], preSend);
    events.afterWrite();
    return { ok: true, sessionId, workingDir, projectDir: workingDir, workspaceKind: 'project' };
  }, { isBusy: unexpected, drain: unexpected });
  const checkLease = () => {
    if (!events.leased) throw new Error('lease lost');
  };
  const admission: TaskMigrationAdmission = {
    assertWritable() {
      checkLease();
      if (events.held) throw new Error('profile held');
    },
    assertDelivery: checkLease,
  };
  const invoke = (request: unknown) => runDeviceLinkInvokeContext(
    { controllerDeviceId: 'sender', channel: TASK_MIGRATION_CHANNEL },
    () => service.requestTaskMigration(request, () => {
      if (!events.document) throw new Error('document retired');
    }, admission),
  );
  return {
    events, invoke, root: journal.root,
    move: () => invoke({ action: 'move-project', sessionId: 'source', workingDir: dir }),
    rows: () => db.prepare('SELECT id FROM sessions').all(),
    async close() {
      clearCurrentDbClient(client);
      await client.dispose();
      db.close();
      commitVolatileAppSession(previousSession.mode, previousSession.dataOwnerId);
      configureUserDataDir(previousDir);
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

let fixture: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => { fixture = await setup(); });
afterEach(async () => { await fixture.close(); });

type Events = typeof fixture.events;
const changes: Array<[string, (events: Events) => void, RegExp]> = [
  ['lease', state => { state.leased = false; }, /lease lost/],
  ['account', () => { commitVolatileAppSession('cloud', 'bob'); }, /MIGRATION_OWNER_CHANGED/],
  ['document', state => { state.document = false; }, /document retired/],
  ['controller', state => { state.controller = false; }, /MIGRATION_ACCESS_REVOKED/],
];
const writeChanges: typeof changes = [...changes, ['hold', state => { state.held = true; }, /profile held/]];

it.each(writeChanges)('rejects %s after SQLite lookup before recording cancellation', async (_, change, error) => {
  const { events, root, invoke } = fixture;
  events.afterQuery = () => change(events);
  await expect(invoke(cancel)).rejects.toThrow(error);
  expect(await fs.readdir(root)).toEqual([]);
});

it.each(writeChanges)('cleans incoming files when %s changes during materialization', async (_, change, error) => {
  const { events, root, invoke } = fixture;
  events.afterPacket = () => change(events);
  await expect(invoke(receive)).rejects.toThrow(error);
  expect(await fs.readdir(path.join(root, 'incoming'))).toEqual([]);
  expect(await fs.readdir(root)).toEqual(['incoming']);
});

async function receipt() {
  return JSON.parse(await fs.readFile(path.join(fixture.root, 'receipts', id + '.json'), 'utf8'));
}

it('delivers a committed cancellation through a later hold without rewriting the receipt', async () => {
  const { events, invoke, root } = fixture;
  events.onView = () => { events.held = true; };
  await expect(invoke(cancel)).resolves.toMatchObject({ stage: 'cancelled', deviceId: 'receiver' });
  expect(events.held).toBe(true);
  expect(await receipt()).toMatchObject({ id, stage: 'cancelled' });
  events.held = false;
  await expect(invoke(cancel)).resolves.toMatchObject({ stage: 'cancelled' });
  expect(await fs.readdir(path.join(root, 'receipts'))).toEqual([id + '.json']);
});

it.each(changes)('rejects delivery after %s changes without losing the committed receipt', async (_, change, error) => {
  const { events, invoke } = fixture;
  events.onView = () => change(events);
  await expect(invoke(cancel)).rejects.toThrow(error);
  expect(await receipt()).toMatchObject({ id, stage: 'cancelled' });
});

it('keeps a competing receiver out until the original lock is released', async () => {
  const { root, invoke } = fixture;
  await fs.mkdir(root, { recursive: true });
  await withCrossProcessLock(path.join(root, id + '.lock'), { label: 'competing-copy' }, async lock => {
    expect(lock.held).toBe(true);
    await expect(invoke(cancel)).rejects.toThrow('MIGRATION_TARGET_BUSY');
    await expect(receipt()).rejects.toMatchObject({ code: 'ENOENT' });
  });
  await expect(invoke(cancel)).resolves.toMatchObject({ stage: 'cancelled' });
});

it.each(writeChanges)('checks %s at the SQLite write boundary', async (_, change, error) => {
  const { events, move, rows } = fixture;
  events.beforeWrite = () => change(events);
  await expect(move()).rejects.toThrow(error);
  expect(rows()).toEqual([]);
});

it('delivers a project move committed before hold and does not retry the insert', async () => {
  const { events, move, rows } = fixture;
  events.afterWrite = () => { events.held = true; };
  await expect(move()).resolves.toMatchObject({ projectMove: { sessionId: 'source' } });
  expect(events.held).toBe(true);
  expect(rows()).toEqual([{ id: 'source' }]);
});
