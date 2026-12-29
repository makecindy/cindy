import * as environment from '../projectEnvironmentCore.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildAttachmentOssRef, uploadPeerAttachment, parseAttachmentOssRef, TASK_MIGRATION_CHANNEL } from '@cindy/device-link';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commitVolatileAppSession, getActiveAppSession } from '../../appSessionState';
import { withCrossProcessLock } from '../../device-link/crossProcessLock';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import * as schema from '../../localDb/schema';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath';
import { migrationScope } from '../journal';
import { createTaskMigrationService, type TaskMigrationAdmission, type TaskMigrationPorts } from '../serviceCore';

import { createPeerAttachmentStore } from '../../device-link/peerAttachmentStoreCore';

vi.mock('../../worktree/recoveryArchiveWorkerClient', async () => {
  const { executeRecoveryArchiveTask } = await import('../../worktree/recoveryArchiveTask');
  return { runRecoveryArchiveTask: executeRecoveryArchiveTask };
});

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
    getMakerIfReady: unexpected, getProviderService: unexpected, createWorktree: unexpected,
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
    events, invoke, root: journal.root, db, dir,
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

it('refuses receiver-local project decisions from a remote controller', async () => {
  await expect(
    fixture.invoke({ action: 'project-preview', deviceId: 'sender', source: '/project', target: null }),
  ).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  await expect(fixture.invoke({ action: 'project-apply', token: id, resolution: 'keep' })).rejects.toThrow(
    'MIGRATION_ACCESS_REVOKED',
  );
  expect(fixture.rows()).toEqual([]);
});

it('rejects a remote attempt to choose local destinations for a batch', async () => {
  await expect(
    fixture.invoke({
      action: 'project-batch',
      deviceId: 'sender',
      choices: [{ source: '/project', target: 'auto' }],
    }),
  ).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
  expect(fixture.rows()).toEqual([]);
});

it.each([
  { pull: false, interrupt: false },
  { pull: false, interrupt: true },
  { pull: true, interrupt: false },
  { pull: true, interrupt: true },
])(
  'routes two projects with one approval per batch (receiver pulls $pull, lost reply $interrupt)',
  async ({ pull, interrupt }) => {
    const extra = randomBytes(1536 * 1024);
    let disconnected = false;
    const writes: number[] = [];

    const { dir, db } = fixture;
    const root = await fs.realpath(dir);
    const sources = ['alpha', 'beta'].map((name) => path.join(root, 'old', 'dev', name));
    db.exec(`
    ALTER TABLE sessions ADD COLUMN status TEXT;
    ALTER TABLE sessions ADD COLUMN workspace_kind TEXT;
    ALTER TABLE sessions ADD COLUMN orca_role TEXT;
    ALTER TABLE sessions ADD COLUMN updated_at INTEGER;
    ALTER TABLE sessions ADD COLUMN project_dir TEXT;
    ALTER TABLE sessions ADD COLUMN agent_kind TEXT;
    ALTER TABLE sessions ADD COLUMN model TEXT;
    ALTER TABLE sessions ADD COLUMN remote_host_id TEXT;
    ALTER TABLE sessions ADD COLUMN agent_device_id TEXT;
    ALTER TABLE sessions ADD COLUMN source TEXT;
    CREATE TABLE bot_session_links (session_id TEXT);
  `);
    for (const source of sources) {
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, 'app'), path.basename(source));
      db.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(source);
    }
    if (interrupt) await fs.writeFile(path.join(sources[0], 'app'), extra);
    const inbox = createPeerAttachmentStore(() => ({ root: path.join(root, 'peer'), current: () => true }));
    const reads: number[] = [];
    const subsets: string[] = [];
    const uploaded = new Set<unknown>();
    const approve = vi.fn(async () => true);
    const confirmMove = vi.fn(async () => true);
    const trashProject = vi.fn(async () => {});
    const devices = new Map<string, ReturnType<typeof createTaskMigrationService>>();
    const register = vi.fn(async () => true);
    for (const name of ['old', 'new']) {
      const service = createTaskMigrationService({
        fs,
        getPath: () => path.join(root, name),
        getSelfDeviceId: () => name,
        projectCopy: {
          approve, confirmMove, trashProject,
          companion: async (botId, check) => {
            expect(botId).toBe('qa-actor');
            check();
            return {
              links: [{ path: sources[0] }, { path: '/hidden' }, { path: sources[1], deviceId: 'other' }],
              workspace: false, connectionCount: 2, mcp: ['QA MCP'],
            };
          },
          ...(pull && { pull: {
            access: () => 'test-epoch',
            path: () => disconnected ? 'relay' as const : 'direct' as const,
            store: async (...args: Parameters<typeof inbox.handlePeerAttachment>) => {
              const [peer, request] = args;
              expect(name).toBe('new');
              expect(peer).toBe('old');
              const reply = await inbox.handlePeerAttachment(...args);
              if (request.op === 'begin' && Number(request.size) > 1024 * 1024)
                uploaded.add((reply as {ticket: string}).ticket);
              if (request.op === 'write' && uploaded.has(request.ticket)) {
                writes.push(Number(request.offset));
                if (!disconnected) {
                  disconnected = true;
                  throw new Error('MIGRATION_DIRECT_UNAVAILABLE');
                }
              }
              return reply;
            },
          } }),
          destination: unexpected,
          take: inbox.takePeerAttachment,
          discard: inbox.discardPeerAttachment,
        },
        remoteInvoke: async (device, channel, args, options) => {
          expect(channel).toBe(TASK_MIGRATION_CHANNEL);
          if (pull) {
            expect(name).toBe('new');
            expect(device).toBe('old');
            const call = args[0] as { action: string; offset?: number };
            if (call.action === 'project-read') {
              expect(options?.noResultCache).toBe(true);
              expect(options?.onResponsePath).toBeTypeOf('function');
              if (!interrupt) options?.onResponsePath?.('relay');
              reads.push(call.offset!);
            } else expect(options?.onResponsePath).toBeUndefined();
            if (call.action === 'project-offers') expect(args[0]).toMatchObject({ pull: true, projectDelta: true, projectReplay: true });
            if (call.action === 'project-delta') subsets.push((args[0] as { mask: string }).mask);
          }
          if ((args[0] as { action?: string }).action === 'project-offers')
            expect(args[0]).toMatchObject({ projectHistory: true });
          options?.preSend?.();
          const result = await runDeviceLinkInvokeContext({ controllerDeviceId: name, channel }, () =>
            devices.get(device)!.requestTaskMigration(args[0]),
          );
          return { ok: true, result };
        },
        readDeviceLinkSettings: () => ({ remoteControlEnabled: !pull || name === 'old', revokedControllers: [] }),
        getProviderService: () => ({ listProviders: async () => [] }),
        getMakerIfReady: () =>
          ({ makerMemory: { getStore: async () => undefined } }) as unknown as ReturnType<
            TaskMigrationPorts['getMakerIfReady']
          >,
        tryUploadPeerAttachment: async (
          device,
          file,
          _mime,
          _invoke,
          progress,
          _signal,
          purpose,
          checkpoint,
        ) => {
          expect(pull).toBe(false);
          expect(device).toBe('new');
          expect(purpose).toBe('task-copy');
          const data = await fs.readFile(file);
          const meta = { size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
          return uploadPeerAttachment(
            meta,
            async (offset, length) => data.subarray(offset, offset + length).toString('base64'),
            async (request) => {
              const result = await inbox.handlePeerAttachment(name, request);
              if (meta.size > 1024 * 1024 && request.op === 'write') {
                writes.push(Number(request.offset));
                if (!disconnected) {
                  disconnected = true;
                  throw new Error('MIGRATION_DIRECT_UNAVAILABLE');
                }
              }
              return result;
            },
            () => {},
            progress,
            false,
            undefined,
            checkpoint,
          );
        },
        maxMediaBytes: 4 * 1024 * 1024,
        upsertRecentWorkdir: register,
        captureMediaRefCompensationScope: () =>
          ({}) as ReturnType<TaskMigrationPorts['captureMediaRefCompensationScope']>,
        uploadLocalFile: unexpected,
        removeRemote: unexpected,
        materializeRemoteAttachment: unexpected,
        parseRemoteAttachmentRef: unexpected,
        exportSessionShare: unexpected,
        emitSessionCreated: unexpected,
        commitShareImport: unexpected,
        inspectShareFile: unexpected,
        cancelShareDraft: unexpected,
        createWorktree: unexpected,
        getWorktreeForSession: unexpected,
        removeWorktreeForSession: unexpected,
      });
      service.configure(unexpected, { isBusy: () => false, drain: async () => {} });
      devices.set(name, service);
    }
    const receiver = devices.get('new')!;
    const dependency = await devices.get('old')!.route({
      action: 'caps', projectCompanion: 'qa-actor',
    }, null, () => {});
    expect(dependency.projectCompanion).toEqual({
      botId: 'qa-actor', projects: [sources[0]], unavailable: 2, workspace: false,
      connectionCount: 2, mcp: ['QA MCP'],
    });
    const choices = sources.map((source) => ({ source, target: 'auto' }));
    const blocked = path.join(root, 'old', 'dev', 'blocked');
    await fs.mkdir(path.join(blocked, '.git'), { recursive: true });
    db.prepare('INSERT INTO recent_workdirs VALUES (?, 1)').run(blocked);
    const probe = vi.spyOn(environment, 'canUseProjectGit').mockResolvedValue(false);
    try {
      if (interrupt) probe.mockResolvedValueOnce(true);
      const refused = await receiver.route({
        action: 'project-batch', deviceId: 'old', choices: [{ source: blocked, target: 'auto' }],
      }, null, () => {});
      expect(refused.comparisons).toEqual([{
        source: blocked, error: interrupt ? 'MIGRATION_SOURCE_GIT_REQUIRED' : 'MIGRATION_GIT_REQUIRED',
      }]);
      expect(writes).toEqual([]);
      expect(approve).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
    }
    const ids = sources.map(() => randomUUID());
    const preview = await receiver.route(
      { action: 'project-batch', deviceId: 'old', choices, ...(interrupt ? { transferIds: ids } : {}) },
      null,
      () => {},
    );
    expect(approve).toHaveBeenCalledExactlyOnceWith('new', sources.map(source => ({ source, worktrees: [] })));
    if (interrupt) {
      expect(preview.comparisons?.[0].error).toBe('MIGRATION_DIRECT_UNAVAILABLE');
      expect(writes).toEqual([0]);
      await fs.writeFile(path.join(sources[0], 'app'), 'edited-after-interruption');
      const retry = await receiver.route(
        { action: 'project-batch', deviceId: 'old', choices: [choices[0]], transferIds: [ids[0]] },
        null,
        () => {},
      );
      expect(approve).toHaveBeenLastCalledWith('new', [{ source: sources[0], worktrees: [] }]);
      expect(retry.comparisons?.[0].report?.transfer?.resumedBytes).toBe(1024 * 1024);
      if (pull) {
        expect(retry.comparisons?.[0].report?.transfer?.paths).toEqual(['direct', 'relay']);
        expect(reads.filter(offset => offset === 512 * 1024)).toHaveLength(1);
      }
      expect(writes).toEqual([0, 1024 * 1024]);
      preview.comparisons![0] = retry.comparisons![0];
    }
    expect(preview.comparisons).toMatchObject(sources.map((source) => ({ source, report: { missing: 1 } })));
    if (pull) expect(reads.length).toBeGreaterThan(2);
    await expect(fs.stat(path.join(root, 'new', 'dev'))).rejects.toMatchObject({ code: 'ENOENT' });
    for (const { source, report } of preview.comparisons!) {
      expect(report!.canMove).toBe(interrupt ? true : undefined);
      const apply = { action: 'project-apply', token: report!.token!, resolution: 'keep',
        ...(interrupt && {moveFiles:true as const}) } as const;
      const result = await receiver.route(apply, null, () => {});
      expect(result.projectReport).toMatchObject({
        complete: true, added: 1, verification: 'verified', checkedEntries: 1, totalEntries: 1,
        checkedSessions: 0, matchedWorkers: 0, matchedNotes: 0,
      });
      expect(result.projectReport?.transfer).toEqual(report!.transfer);
      if (pull && !interrupt) expect(result.projectReport?.transfer?.paths).toEqual(['relay']);
      expect(result.projectReport?.sourceFiles).toBe(interrupt ? (source===sources[0]?'kept':'trashed') : undefined);
      const copied = await fs.readFile(path.join(root, 'new', 'dev', path.basename(source), 'app'));
      expect(
        copied.equals(interrupt && source === sources[0] ? extra : Buffer.from(path.basename(source))),
      ).toBe(true);
      await expect(receiver.route(apply, null, () => {})).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
    }
    expect(confirmMove).toHaveBeenCalledTimes(interrupt ? 1 : 0);
    expect(trashProject).toHaveBeenCalledTimes(interrupt ? 1 : 0);
    if (interrupt) expect(trashProject).toHaveBeenCalledWith(sources[1]);
    expect(register).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenCalledTimes(interrupt ? 2 : 1);
    const tools = vi.spyOn(environment, 'missingProjectTools').mockResolvedValue(['pnpm']);
    try {
      if (interrupt) tools.mockResolvedValueOnce([]);
      const source = sources[1];
      await fs.writeFile(path.join(source, 'pnpm-lock.yaml'), 'lockfileVersion: 9');
      const next = await receiver.route({
        action: 'project-batch', deviceId: 'old', choices: [choices[1]], transferIds: [randomUUID()],
      }, null, () => {});
      const report = next.comparisons![0].report!;
      if (pull) {
        expect(report.transfer?.manifestOnly).toBe(true);
        expect(subsets).toHaveLength(0);
      }
      expect(report.missingTools).toEqual(interrupt ? undefined : ['pnpm']);
      expect(report.canMove).toBe(interrupt ? true : undefined);
      const result = await receiver.route({
        action: 'project-apply', token: report.token!, resolution: 'keep', moveFiles: true,
      }, null, () => {});
      expect(result.projectReport).toMatchObject({
        complete: true, missingTools: ['pnpm'], sourceFiles: 'kept',
      });
      expect(await fs.readFile(path.join(report.destination, 'pnpm-lock.yaml'), 'utf8')).toBe('lockfileVersion: 9');
      if (pull) {
        expect(subsets).toEqual(['Ag==']);
        expect(result.projectReport?.transfer?.payloadBytes).toBeGreaterThan(0);
      }
      expect(confirmMove).toHaveBeenCalledTimes(interrupt ? 1 : 0);
      expect(trashProject).toHaveBeenCalledTimes(interrupt ? 1 : 0);
      tools.mockResolvedValue([]);
      if (pull && interrupt) {
        const stable = randomBytes(4 * 1024 * 1024);
        const dest = report.destination;
        for (const dir of [source, dest]) await fs.writeFile(path.join(dir, 'steady'), stable);
        await fs.mkdir(path.join(source, 'lib'));
        await fs.writeFile(path.join(source, 'lib', 'gap'), extra);
        const changed = await receiver.route({
          action: 'project-batch', deviceId: 'old', choices: [choices[1]], transferIds: [randomUUID()],
        }, null, () => {});
        const receipt = changed.comparisons![0].report!;
        expect(receipt).toMatchObject({ missing: 2, identical: 3, transfer: { manifestOnly: true } });
        await fs.writeFile(path.join(source, 'lib', 'gap'), 'changed after approval');
        const apply = { action: 'project-apply', token: receipt.token!, resolution: 'keep' } as const;
        disconnected = false;
        writes.length = 0;
        await expect(receiver.route(apply, null, () => {})).rejects.toThrow('MIGRATION_TRANSFER_INTERRUPTED');
        await expect(fs.stat(path.join(dest, 'lib'))).rejects.toMatchObject({ code: 'ENOENT' });
        const finished = (await receiver.route(apply, null, () => {})).projectReport!;
        expect(finished).toMatchObject({ complete: true, added: 2, checkedEntries: 5,
          transfer: { paths: ['direct','relay'], resumedBytes: 1024 * 1024 } });
        expect(finished.transfer?.payloadBytes).toBeLessThan(600 * 1024);
        expect(finished.transfer?.avoidedBytes).toBeGreaterThan(4_000_000);
        expect(writes).toEqual([0, 1024 * 1024]);
        expect((await fs.readFile(path.join(dest, 'lib','gap'))).equals(extra)).toBe(true);
        expect((await fs.readFile(path.join(dest,'steady'))).equals(stable)).toBe(true);
        expect(subsets).toHaveLength(3);
        expect(subsets[1]).toBe(subsets[2]);
        await fs.writeFile(path.join(source,'lib','gap'),extra);
      }
      const comparedSubsets = subsets.length;
      const compareAgain = await receiver.route({
        action: 'project-batch', deviceId: 'old', choices: [choices[1]], transferIds: [randomUUID()],
      }, null, () => {});
      const verified = compareAgain.comparisons![0].report!;
      expect(verified.canMove).toBe(true);
      const destination = verified.destination;
      const changeDuringConfirmation = vi.fn(async () => {
        expect(await fs.readFile(path.join(destination, 'app'), 'utf8')).toBe('beta');
        if (interrupt) await fs.rename(destination, destination + '-moved');
        else await fs.writeFile(path.join(destination, 'app'), 'edited-during-approval');
        return true;
      });
      confirmMove.mockImplementationOnce(changeDuringConfirmation);
      const retryApply = { action: 'project-apply', token: verified.token!, resolution: 'keep', moveFiles: true } as const;
      const changed = await receiver.route(retryApply, null, () => {});
      expect(changeDuringConfirmation).toHaveBeenCalledOnce();
      if (pull) {
        expect(changed.projectReport?.transfer?.payloadBytes).toBe(0);
        expect(subsets).toHaveLength(comparedSubsets);
      }
      expect(changed.projectReport).toMatchObject({
        complete: false, verification: 'changed', sourceFiles: 'kept', moveProblem: 'targetChanged',
      });
      expect(trashProject).toHaveBeenCalledTimes(interrupt ? 1 : 0);
      expect(await fs.readFile(path.join(source, 'app'), 'utf8')).toBe('beta');
      await expect(receiver.route(retryApply, null, () => {})).rejects.toThrow('MIGRATION_ACCESS_REVOKED');
    } finally {
      tools.mockRestore();
    }
    expect(await fs.readdir(path.join(root, 'peer'))).toEqual([]);
  },
);
