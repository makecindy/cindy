import { mkdtemp, open, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type { TaskMoveHost } from '../../task-migration/service.js';
import { createTransportIngress } from '../deviceTransportIngressCore.js';
import { settlePeerReply, readPeerBlock, writePeerBlock } from '../filePeerIngressCore.js';
import { readFileVersion } from '../fileVersion.js';
import { startDeviceTerminal, writeDeviceTerminal, resizeDeviceTerminal } from '../../device-terminal-window/deviceTerminalCommandsCore.js';

it('binds both RTC counters and delivery to their registered producer', () => {
  const registry = createTransportIngress<object>();
  const original = {};
  const next = {};
  let current = original;
  const a = vi.fn();
  const b = vi.fn();
  const capture = (producer: object, record: typeof a) => () => ({record, check() {
    if (producer !== current) throw new Error('stale');
  }});
  registry.register(original, capture(original, a));
  registry.traffic(original, 'deviceLink', 7, 4);
  registry.register(original, capture(original, a));
  registry.traffic(original, 'deviceLink', 7, 4);
  registry.traffic(original, 'deviceLink', 6, 3);
  current = next;
  registry.register(next, capture(next, b));
  const deliver = vi.fn();
  expect(() => registry.receive(original, deliver)).toThrow('stale');
  expect(() => registry.traffic(original, 'agentNet', 3, 4)).toThrow('stale');
  registry.receive(next, deliver);
  registry.takeFinal(original)!.deviceLink(9, 5);
  expect(a.mock.calls).toEqual([['device-link',7,4],['device-link',0,0],['device-link',2,1]]);
  expect(b).not.toHaveBeenCalled();
  expect(deliver).toHaveBeenCalledTimes(1);
});

it('pins file checks to the original handle through a version read and write', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'device-block-'));
  const filename = path.join(dir, 'file');
  const file = await open(filename, 'w+');
  try {
    await file.writeFile('abc');
    const version = (await readFileVersion(file, filename, await file.stat())).version;
    let valid = true;
    const check = () => { if (!valid) throw new Error('retired'); };
    const source = { file, fileSize: 3, size: 3, offset: 0, absPath: filename, version, start: 0 };
    const reading = readPeerBlock(source, 3, check);
    valid = false;
    await expect(reading).rejects.toThrow('retired');
    const sink = {file, size: 3, offset: 0, busy: false};
    await expect(writePeerBlock(sink, 0, 'eA==', check)).rejects.toThrow('retired');
    expect(sink.offset).toBe(0);
    valid = true;
    expect((await readPeerBlock(source, 3, check)).toString()).toBe('abc');
    await writePeerBlock(sink, 0, 'eA==', check);
    const output = Buffer.alloc(3);
    await file.read(output, 0, 3, 0);
    expect(output.toString()).toBe('xbc');
    expect(sink.offset).toBe(1);
  } finally { await file.close(); await rm(dir, {recursive:true, force:true}); }
});

it('an expired reply cannot settle another connection or repeat settlement', () => {
  vi.useFakeTimers();
  const timer = setTimeout(() => {}, 1000);
  try {
    const valid = {timer, resolve: vi.fn(), reject: vi.fn(), current: () => true};
    const replies = new Map([['current', valid]]);
    settlePeerReply(replies, 'expired', true, 'old');
    expect(valid.resolve).not.toHaveBeenCalled();
    settlePeerReply(replies, 'current', true, 'ok');
    settlePeerReply(replies, 'current', true, 'late');
    expect(valid.resolve).toHaveBeenCalledExactlyOnceWith('ok');
  } finally { clearTimeout(timer); vi.useRealTimers(); }
});

it('retiring a target during alias lookup prevents PTY start, input and resize', async () => {
  const entry = {generation: 1, ptyId: 'fixture'};
  const end = vi.fn(), create = vi.fn(), write = vi.fn(), resize = vi.fn();
  const start = () => {
    const initial = entry.generation;
    return startDeviceTerminal(80, 24, () => { if (initial !== entry.generation) throw new Error('retired'); },
      async () => 'fixture', alias => alias, end, create);
  };
  const work = start();
  entry.generation++;
  await expect(work).rejects.toThrow('retired');
  writeDeviceTerminal(entry, 1, 'x', write);
  resizeDeviceTerminal(entry, 1, 70, 20, resize);
  for (const port of [end, create, write, resize]) expect(port).not.toHaveBeenCalled();
  await start();
  writeDeviceTerminal(entry, 2, 'x', write);
  resizeDeviceTerminal(entry, 2, 70, 20, resize);
  for (const port of [end, create, write, resize]) expect(port).toHaveBeenCalledTimes(1);
});

it('keeps the original lease through the identity backup lock', async () => {
  const { mkdir, readdir, writeFile, readFile } = await import('node:fs/promises');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'device-identity-'));
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.doMock('../linkWebSocket.desktop.js', () => ({ openLinkWebSocket: vi.fn() }));
  vi.doMock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: vi.fn() }));
  vi.doMock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: vi.fn() }));
  vi.doMock('../../authManager.js', () => ({ getCurrentUserId: () => 'fixture', getActiveAuthRealm: () => 'global' }));
  vi.doMock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'fixture:1', isAppSessionBoundaryPending: () => false }));
  vi.doMock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'fixture' }));
  vi.doMock('../selfHostedRelayRouting.js', () => ({ activeSelfHostedRelay: () => null }));
  vi.doMock('../selfHostedRelayConfig.js', () => ({
    relayDataPath: (...parts: string[]) => path.join(dir, ...parts), secureStorageAvailable: () => true,
    readRelaySecrets: () => null, invalidateRelayConfigCache: vi.fn(),
  }));
  vi.doMock('../crossProcessLock.js', () => ({
    withCrossProcessLock: async (_file: string, _opts: unknown, run: (s: {held: true}) => Promise<boolean>) => {
      entered.resolve();
      await resume.promise;
      return run({held: true});
    },
  }));
  try {
    const { backupUnreadableOfficialAgentNetIdentity, officialAgentNetSlot } = await import('../agentNetOfficial.js');
    const secrets = path.join(dir, 'secrets');
    await mkdir(secrets);
    const fileName = officialAgentNetSlot() + '.enc';
    await writeFile(path.join(secrets, fileName), 'synthetic');
    let live = true;
    const pending = backupUnreadableOfficialAgentNetIdentity(() => { if (!live) throw new Error('retired'); });
    await entered.promise;
    live = false;
    resume.resolve();
    await expect(pending).rejects.toThrow('retired');
    expect(await readdir(secrets)).toEqual([fileName]);
    const valid = vi.fn();
    expect(await backupUnreadableOfficialAgentNetIdentity(valid)).toBe(true);
    const files = await readdir(secrets);
    expect(files).toHaveLength(1);
    expect(files[0].endsWith('.bak')).toBe(true);
    expect(await readFile(path.join(secrets, files[0]), 'utf8')).toBe('synthetic');
  } finally { await rm(dir, {recursive: true, force: true}); }
});

describe('device operation SQLite write boundaries', () => {
  let client: DbClient;
  let dir: string;
  let host: TaskMoveHost;
  const owner = 'device-ops-fixture';

  beforeAll(async () => {
    vi.doUnmock('../../appSessionState.js');
    vi.doUnmock('../../authManager.js');
    vi.doUnmock('../crossProcessLock.js');
    dir = await mkdtemp(path.join(os.tmpdir(), 'device-ops-db-'));
    vi.doMock('electron', () => ({
      app: { getPath: () => dir, once: vi.fn(), on: vi.fn() },
      BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle: vi.fn() },
    }));
    vi.doMock('../../maker-ipc/register', () => ({
      continueMovedTask: vi.fn(), onSessionDispatchIdle: vi.fn(), stopSessionTurnExplicitly: vi.fn(),
    }));
    vi.doMock('../../task-migration/service', () => ({ setTaskMoveHost: (ports: TaskMoveHost) => { host = ports; } }));
    vi.doMock('../../maker-host', () => ({ getMakerIfReady: () => null }));
    vi.doMock('../../maker-ipc/schedule', () => ({ scheduleHostAccess: { list: async () => [] } }));
    vi.doMock('../../goal-host', () => ({ getGoalController: () => null }));
    vi.doMock('../../hook-control/taskCards', () => ({ hasOfficialBoundTask: () => false }));
    vi.doMock('../../im/shared/taskMoveNotice', () => ({ taskMoveImNotice: () => null }));
    vi.doMock('../../im/shared/orchestrator', () => ({ getImOrchestrator: () => null }));
    vi.doMock('../../device-link', () => ({ getControllerName: vi.fn(), getLocalDeviceDisplayName: vi.fn() }));
    vi.doMock('../../device-link/sharedTaskRuntime', () => ({ closeSharedTaskForTask: vi.fn() }));
    vi.doMock('../../localDb/index.js', () => ({}));
    vi.doMock('../../cindy-make/manager.js', () => ({ cindyMakeManager: {} }));
    const { createDbClient } = await import('../../localDb/client/DbClient.js');
    const { getTableConfig } = await import('drizzle-orm/sqlite-core');
    const schema = await import('../../localDb/schema.js');
    client = await createDbClient({ useInlineWorker: true, betterSqliteModulePath: require.resolve('better-sqlite3') });
    for (const table of [schema.sessions, schema.messages, schema.sharedTaskEvents, schema.imBindings, schema.pluginTaskRequests,
      schema.orcaTeams, schema.orcaWorkers, schema.botProfiles, schema.botSessionLinks, schema.taskTags, schema.sessionTaskTags]) {
      const { name, columns } = getTableConfig(table);
      const fields = columns.map(c => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}`);
      await client.exec(`CREATE TABLE "${name}" (${fields.join(', ')})`);
    }
    await client.exec('CREATE UNIQUE INDEX session_message_key ON messages(session_id, client_id)');
    (await import('../../localDb/client/current.js')).setCurrentDbClient(client, owner);
    (await import('../../task-migration/moveHost.desktop.js')).installTaskMoveHost();
  }, 180000);

  afterAll(async () => {
    if (client) {
      (await import('../../localDb/client/current.js')).clearCurrentDbClient(client);
      await client.dispose();
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function verifyWrites(kind: string, sql: string, run: (id: string, check: () => void, boundary: () => void) => Promise<unknown>) {
    for (const revoke of [false, true]) {
      const id = kind + '-' + crypto.randomUUID();
      await client.exec("INSERT INTO sessions(id, status, source, title, workspace_kind, created_at, updated_at) VALUES(?, 'archived', 'desktop', 'fixture', 'project', 1, 1)", [id]);
      let current = true;
      let waits = 0;
      const check = () => { if (!current) throw Object.assign(new Error('[PRECONDITION_FAILED] retired'), { code: 'PRECONDITION_FAILED' }); };
      const boundary = () => { waits++; if (revoke) current = false; };
      try {
        const outcome = await run(id, check, boundary).then(() => null, (error: Error) => error);
        expect(waits, outcome?.message).toBe(1);
        expect((await client.queryOne<{ writes: number }>(sql, [id]))?.writes).toBe(revoke ? 0 : 1);
        if (revoke) expect(outcome?.message).toContain('retired');
        else expect(outcome).toBeNull();
      } finally { vi.restoreAllMocks(); }
    }
  }

  it('restore retains the lease in the worker dispatch queue', async () => {
    const { WorkerThreadTransport } = await import('../../localDb/client/WorkerThreadTransport.js');
    const { patchSessionMetaInDb } = await import('../../localDb/ipc/sessions.js');
    await verifyWrites('restore', "SELECT COUNT(*) AS writes FROM sessions WHERE id=? AND status='active'", (id, check, boundary) => {
      const transport = WorkerThreadTransport.prototype;
      vi.spyOn(transport as unknown as { maxInFlightRpcs: number }, 'maxInFlightRpcs', 'get').mockReturnValue(1);
      const send = transport.send;
      vi.spyOn(transport, 'send').mockImplementation(function (this: typeof transport, ...args: Parameters<typeof send>) {
        if (args[0] !== 'tx' || (args[1] as { name: string }).name !== 'sessions.setStatus') return send.apply(this, args);
        const busy = send.call(this, 'queryOne', { sql: 'SELECT 1', params: [] });
        const queued = send.apply(this, args);
        boundary();
        return Promise.all([busy, queued]).then(([, result]) => result);
      });
      return patchSessionMetaInDb(id, { status: 'active' }, { routeLockHeld: true, beforeWrite: check, preserveFiles: true });
    });
  });

  it('detach retains the lease behind a pending binding mutation', async () => {
    const { bindingStore } = await import('../../im/binding.js');
    const { selectBindingWinners } = await import('../../im/bindingSnapshot.js');
    const { withDeviceOperation } = await import('../../commands/remoteTaskCommandsCore.js');
    await verifyWrites('detach', 'SELECT NOT EXISTS(SELECT 1 FROM im_bindings WHERE target_session_id=?) AS writes', async (id, check, boundary) => {
      const snapshot = selectBindingWinners([{ targetSessionId: id, userId: id, channel: 'feishu',
        botContextId: 'bot', attachedAt: 1, attachedViaCardMessageId: null, scopeKey: '' }]);
      await client.exec("INSERT INTO im_bindings(channel, bot_context_id, user_id, scope_key, target_session_id, attached_at) VALUES('feishu','bot',?,'',?,1)", [id, id]);
      await bindingStore.reloadFromSnapshot(() => snapshot);
      const detach = bindingStore.detachIfTarget.bind(bindingStore);
      vi.spyOn(bindingStore, 'detachIfTarget').mockImplementationOnce((...args) => {
        void bindingStore.reloadFromSnapshot(() => { boundary(); return snapshot; });
        return detach(...args);
      });
      return withDeviceOperation(check, () => host.bindings.settle([id], undefined, undefined));
    });
  });

  it('divider retains the lease while its duplicate lookup is outstanding', async () => {
    const { WorkerThreadTransport } = await import('../../localDb/client/WorkerThreadTransport.js');
    const { withDeviceOperation } = await import('../../commands/remoteTaskCommandsCore.js');
    await verifyWrites('divider', 'SELECT COUNT(*) AS writes FROM messages WHERE session_id=?', (id, check, boundary) => {
      const transport = WorkerThreadTransport.prototype;
      const send = transport.send;
      let seenLookup = false;
      vi.spyOn(transport, 'send').mockImplementation(function (this: typeof transport, ...args: Parameters<typeof send>) {
        const result = send.apply(this, args);
        if (!seenLookup && args[0] === 'rawAll' && (args[1] as { sql: string }).sql.includes('from "messages"')) {
          seenLookup = true;
          boundary();
        }
        return result;
      });
      return withDeviceOperation(check, () => host.writeDivider(id, 'divider', { direction: 'out', from: 'a', to: 'b' }));
    });
  });
});
