import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { WebSocket, WebSocketServer } from 'ws';
import { DeviceLinkClient, ORCA_MEMBER_WRITE_V1, PROTOCOL_VERSION } from '@cindy/device-link';
import { expect, vi } from 'vitest';
import { createDbClient } from '../../localDb/client/DbClient.js';
import { getCurrentDbClientSnapshot, setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import { buildDbWorkerBundle } from '../../localDb/__tests__/dbWorkerTestUtils.js';
import { getWorkerLink, listWorkersByLead, setWorkerFocus, updateWorkerIdentity } from '../../localDb/orcaTeamStore.js';
import { createOrcaTeamService } from '../../maker-ipc/orcaTeamService.js';
import { registerOrcaTeamUiHandlers } from '../../maker-ipc/orcaTeamUiHandlers.js';
import { registerOrcaWorkerControlHandlers } from '../../maker-ipc/orcaWorkerControlHandlers.js';
import { persistEmbeddedMemberRole } from '../../maker-ipc/orcaEmbeddedMemberRole.js';
import { getDeviceLinkInvokeContext } from '../invoke-context.js';
import { wireInboundDispatch } from '../dispatch.desktop.js';
import { __testing as registry } from '../invoke-registry.js';
import { bumpDeviceAccessGeneration } from '../remoteControlAccess.js';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { sessions, orcaWorkers, orcaTeams, botProfiles, botSessionLinks } from '../../localDb/schema.js';

export async function runEmbeddedMemberLoopback() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'embedded-orca-'));
  const dbPath = path.join(dir, 'members.db');
  const drizzleDir = path.join(dir, 'migrations');
  await mkdir(drizzleDir);
  const client = await createDbClient({ dbPath, drizzleDir, workerScriptPath: await buildDbWorkerBundle(path.join(dir, 'build')),
    betterSqliteModulePath: require.resolve('better-sqlite3') });
  const locker = new Database(dbPath);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const sockets = new Map<string, WebSocket>();
  let advertise = true;
  server.on('connection', (socket, request) => {
    const id = request.url!.slice(1);
    sockets.set(id, socket);
    socket.on('message', bytes => {
      const msg = JSON.parse(bytes.toString());
      if (msg.kind === 'hello') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
        payload: { deviceId: id, userId: 'test-user', serverProtocolVersion: PROTOCOL_VERSION } }));
      else if (msg.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else {
        if (!advertise && msg.kind === 'link-accept') msg.payload.capabilities = msg.payload.capabilities.filter((c: string) => c !== ORCA_MEMBER_WRITE_V1);
        sockets.get(msg.dst)?.send(JSON.stringify({ ...msg, src: id }));
      }
    });
  });
  const make = (id: string) => new DeviceLinkClient({
    getWsUrl: () => 'ws://127.0.0.1:' + (server.address() as { port: number }).port + '/' + id,
    getToken: async () => 'fixture', getHello: () => ({ deviceName: id, platform: 'darwin', appVersion: 'test', remoteControlEnabled: true, busy: false }),
    createWebSocket: url => new WebSocket(url) as never,
  });
  const target = make('target'), control = make('controller');
  const unwire = wireInboundDispatch(target);
  const offer = { controllerName: 'controller', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] };
  const invoke = (channel: string, ...args: unknown[]) => control.invoke('target', { channel, args }, 2000);
  try {
    await client.query('SELECT 1');
    for (const table of [sessions, orcaTeams, orcaWorkers, botProfiles, botSessionLinks]) {
      const columns = Object.values(getTableColumns(table)).map(col => col.name + ' ' + col.getSQLType());
      locker.exec('CREATE TABLE ' + getTableName(table) + '(' + columns.join(',') + ')');
    }
    locker.exec(`INSERT INTO sessions(id,status,source,title) VALUES ('lead','active','desktop','lead'),('member','active','desktop','member');
      INSERT INTO orca_teams(id,lead_session_id,status) VALUES ('team','lead','active');
      INSERT INTO orca_workers(id,team_id,session_id,role,status) VALUES ('w','team','member','developer','running')`);
    setCurrentDbClient(client, 'test-user');
    const team = createOrcaTeamService({ listWorkersByLead, updateWorkerIdentity,
      getWorkerLinkByWorkerId: (workerId: string) => getWorkerLink({ workerId }),
      getWorkerLinkBySessionId: (workerSessionId: string) => getWorkerLink({ workerSessionId }),
      broadcastOrcaWorkerChanged: () => {},
    } as unknown as Parameters<typeof createOrcaTeamService>[0]);
    const check = () => getDeviceLinkInvokeContext()!.assertOrcaMemberAccess!;
    const ipc = { handle: registry.register } as Parameters<typeof registerOrcaTeamUiHandlers>[0];
    registerOrcaTeamUiHandlers(ipc, { listWorkersByLead, setWorkerFocus, broadcastWorkerChanged: () => {} } as unknown as Parameters<typeof registerOrcaTeamUiHandlers>[1]);
    registerOrcaWorkerControlHandlers(ipc, { updateWorker: (params: Parameters<typeof team.updateWorker>[0]) => team.updateWorker(params, check()), logInfo: () => {} } as unknown as Parameters<typeof registerOrcaWorkerControlHandlers>[1]);
    registry.register('maker:mark-orca-role', (_event, id, role) =>
      persistEmbeddedMemberRole(getCurrentDbClientSnapshot()!, String(id), role as 'worker', check(), () => {}));
    target.start(); control.start();
    await vi.waitFor(() => expect([target.getStatus(), control.getStatus()]).toEqual(['online','online']));
    await control.openLink('target', offer);
    expect(await invoke('maker:worker:switch-focus', { leadSessionId: 'lead', workerIdOrLabel: 'w' })).toMatchObject({ ok: true });
    expect(await invoke('maker:worker:update', { leadSessionId: 'lead', workerId: 'w', label: 'review' })).toMatchObject({ ok: true });
    expect(await invoke('maker:mark-orca-role', 'member','worker')).toMatchObject({ ok: true });
    expect(locker.prepare('SELECT focused,label FROM orca_workers').get()).toEqual({ focused: 1, label: 'review' });
    expect(locker.prepare("SELECT orca_role FROM sessions WHERE id='member'").get()).toEqual({ orca_role: 'worker' });
    for (const revoke of [false, true]) {
      locker.exec("UPDATE sessions SET orca_role=NULL; BEGIN IMMEDIATE");
      const posted = Promise.withResolvers<void>();
      const original = Worker.prototype.postMessage;
      const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, ...args) {
        original.apply(this, args);
        if (args[0]?.args?.name === 'orca.markMemberRole') posted.resolve();
      });
      try {
        const pending = invoke('maker:mark-orca-role', 'member', 'worker').catch(() => ({ ok: false }));
        await Promise.race([posted.promise, pending.then(res => { throw new Error(JSON.stringify(res)); })]);
        if (revoke) bumpDeviceAccessGeneration('controller');
        locker.exec('COMMIT');
        await client.query('SELECT 1');
        expect(locker.prepare("SELECT orca_role FROM sessions WHERE id='member'").get())
          .toEqual({ orca_role: revoke ? null : 'worker' });
        if (revoke) control.closeLink('target', 'user');
        expect((await pending).ok).toBe(!revoke);
      } finally {
        spy.mockRestore();
        if (locker.inTransaction) locker.exec('ROLLBACK');
      }
    }
    advertise = false;
    await control.openLink('target', offer);
    expect(await invoke('maker:mark-orca-role', 'member','worker')).toMatchObject({ ok: false, error: { message: expect.stringContaining('UNSUPPORTED_CAPABILITY') } });
  } finally {
    unwire(); target.stop(); control.stop(); registry.reset(); clearCurrentDbClient(client);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    locker.close(); await client.dispose(); await rm(dir, { recursive: true, force: true });
  }
}
