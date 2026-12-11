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
import { wireInboundDispatch, sameAccountCapabilities, dispatchDaemonBusinessInvoke, attachDaemonInboundBridge, noteDaemonInboundLinkAccepted } from '../dispatch.desktop.js';
import { __testing as registry } from '../invoke-registry.js';
import { bumpDeviceAccessGeneration } from '../remoteControlAccess.js';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { sessions, orcaWorkers, orcaTeams, botProfiles, botSessionLinks } from '../../localDb/schema.js';

export async function runEmbeddedMemberLoopback(scenario?: 'owner' | 'admission' | 'commit' | 'external' | 'clicks' | 'bridge-ok' | 'bridge-revoke', settings?: {
  toggle(value: boolean): Promise<void | string>;
  revoke(): Promise<void | string>;
  settingsPath: string;
  read(): boolean;
  observe(fn: () => void): () => void;
}) {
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
  let advertised: 'embedded' | 'old' | 'daemon' = 'embedded';
  server.on('connection', (socket, request) => {
    const id = request.url!.slice(1);
    sockets.set(id, socket);
    socket.on('message', bytes => {
      const msg = JSON.parse(bytes.toString());
      if (msg.kind === 'hello') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack',
        payload: { deviceId: id, userId: 'test-user', serverProtocolVersion: PROTOCOL_VERSION } }));
      else if (msg.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else {
        if (msg.kind === 'link-accept' && advertised !== 'embedded')
          msg.payload.capabilities = advertised === 'daemon' ? sameAccountCapabilities(false) : [];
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
  const daemon = scenario === 'bridge-ok' || scenario === 'bridge-revoke';
  const invoke = (channel: string, ...args: unknown[]) => daemon
    ? dispatchDaemonBusinessInvoke('controller', channel, args).then(result => ({ ok: true, result }))
    : control.invoke('target', { channel, args }, 2000);
  try {
    await client.query('SELECT 1');
    for (const table of [sessions, orcaTeams, orcaWorkers, botProfiles, botSessionLinks]) {
      const columns = Object.values(getTableColumns(table)).map(col => col.name + ' ' + col.getSQLType());
      locker.exec('CREATE TABLE ' + getTableName(table) + '(' + columns.join(',') + ')');
    }
    locker.exec(`CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO sessions(id,status,source,title) VALUES ('lead','active','desktop','lead'),('member','active','desktop','member');
      INSERT INTO orca_teams(id,lead_session_id,status) VALUES ('team','lead','active');
      INSERT INTO orca_workers(id,team_id,session_id,role,status) VALUES ('w','team','member','developer','running')`);
    setCurrentDbClient(client, 'test-user');
    let changeAfterWrite = false;
    const broadcasts: string[] = [];
    const notify = () => broadcasts.push(getCurrentDbClientSnapshot()!.userId);
    const switchAccount = <T>(value: T) => {
      if (changeAfterWrite) setCurrentDbClient(client, 'second-user');
      return value;
    };
    const team = createOrcaTeamService({ listWorkersByLead,
      updateWorkerIdentity: (...args: Parameters<typeof updateWorkerIdentity>) => updateWorkerIdentity(...args).then(switchAccount),
      getWorkerLinkByWorkerId: (workerId: string) => getWorkerLink({ workerId }),
      getWorkerLinkBySessionId: (workerSessionId: string) => getWorkerLink({ workerSessionId }),
      broadcastOrcaWorkerChanged: notify,
    } as unknown as Parameters<typeof createOrcaTeamService>[0]);
    const check = () => {
      const context = getDeviceLinkInvokeContext()!;
      if (scenario === 'bridge-ok') expect(context).toMatchObject({
        controllerDeviceId: 'controller', assertOrcaMemberAccess: expect.any(Function),
      });
      return context.assertOrcaMemberAccess!;
    };
    const ipc = { handle: registry.register } as Parameters<typeof registerOrcaTeamUiHandlers>[0];
    registerOrcaTeamUiHandlers(ipc, { listWorkersByLead, setWorkerFocus: (...args: Parameters<typeof setWorkerFocus>) => setWorkerFocus(...args).then(switchAccount), broadcastWorkerChanged: notify } as unknown as Parameters<typeof registerOrcaTeamUiHandlers>[1]);
    registerOrcaWorkerControlHandlers(ipc, { updateWorker: (params: Parameters<typeof team.updateWorker>[0]) => team.updateWorker(params, check()), logInfo: () => {} } as unknown as Parameters<typeof registerOrcaWorkerControlHandlers>[1]);
    registry.register('maker:mark-orca-role', (_event, id, role) =>
      persistEmbeddedMemberRole(getCurrentDbClientSnapshot()!, String(id), role as 'worker', check(), () => {}));
    target.start(); control.start();
    await vi.waitFor(() => expect([target.getStatus(), control.getStatus()]).toEqual(['online','online']));
    await control.openLink('target', offer);
    if (daemon) {
      attachDaemonInboundBridge({ isOnline: () => true, getConnectionEpoch: () => 1, getPeerLinkGeneration: () => 1, sendPush: () => {} });
      noteDaemonInboundLinkAccepted({ srcDeviceId: 'controller', connectionEpoch: 1, linkGeneration: 1, controllerName: 'controller', capabilities: [] });
    }
    if (scenario === 'owner') {
      changeAfterWrite = true;
      for (const [channel, args] of [
        ['maker:worker:switch-focus', { leadSessionId: 'lead', workerIdOrLabel: 'w' }],
        ['maker:worker:update', { leadSessionId: 'lead', workerId: 'w', label: 'review' }],
      ] as const) {
        setCurrentDbClient(client, 'test-user');
        await invoke(channel, args).catch(() => {});
      }
      expect(locker.prepare('SELECT focused,label FROM orca_workers').get()).toEqual({ focused: 1, label: 'review' });
      expect(broadcasts).toEqual([]);
      return;
    }
    if ((scenario === 'external' || scenario === 'bridge-revoke') && settings) {
      const { createDeviceLinkSettingsStore } = await import('../settings-store.js');
      const other = createDeviceLinkSettingsStore({ getUserDataDir: () => settings.settingsPath,
        preserveUnreadable: true, withAvailabilityPolicyMutation: (_, work) => work() });
      const held = Promise.withResolvers<() => void>();
      const post = Worker.prototype.postMessage;
      const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, ...args) {
        if (args[0]?.args?.name === 'orca.markMemberRole') held.resolve(() => post.apply(this, args));
        else post.apply(this, args);
      });
      const request = invoke('maker:mark-orca-role', 'member', 'worker').catch(() => ({ ok: false }));
      try {
        const send = await Promise.race([held.promise, request.then(res => { throw new Error(JSON.stringify(res)); })]);
        try {
          if (daemon) await settings.revoke();
          else {
            await other.writeDeviceLinkSetting('remoteControlEnabled', false);
            await other.writeDeviceLinkSetting('remoteControlEnabled', true);
          }
        } finally { send(); }
        await request;
        expect(locker.prepare("SELECT orca_role FROM sessions WHERE id='member'").pluck().get()).toBeNull();
      } finally { spy.mockRestore(); }
      return;
    }
    if (scenario === 'commit' || scenario === 'clicks') {
      const emit = Worker.prototype.emit;
      let id: number | undefined;
      const received = Promise.withResolvers<() => void>();
      const spy = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (this: Worker, event, ...args) {
        const msg = args[0];
        if (event === 'message' && id !== undefined && msg?.id === id) {
          received.resolve(() => { emit.call(this, event, ...args); });
          return true;
        }
        const handled = emit.call(this, event, ...args);
        if (event === 'message' && msg?.committing) id = msg.memberAdmission;
        return handled;
      });
      const request = invoke('maker:mark-orca-role', 'member', 'worker').catch(() => {});
      try {
        const deliver = await Promise.race([received.promise, request.then(() => { throw new Error('Missing commit receipt'); })]);
        try {
          expect(locker.prepare("SELECT orca_role FROM sessions WHERE id='member'").pluck().get()).toBe('worker');
          if (!settings) throw new Error('Missing fixture settings');
          if (scenario === 'clicks') {
            const writes: boolean[] = [];
            const stop = settings.observe(() => writes.push(settings.read()));
            const clicks = Promise.all([settings.toggle(false), settings.toggle(true)]);
            try {
              deliver();
              await clicks;
              expect(writes).toEqual([false, true]);
              expect(settings.read()).toBe(true);
            } finally { stop(); }
          } else {
            await Promise.race([settings.revoke(), new Promise((_, reject) =>
              setTimeout(() => reject(new Error('revocation blocked by worker receipt')), 1500).unref())]);
            locker.prepare("UPDATE sessions SET orca_role=NULL WHERE id='member'").run();
            await invoke('maker:mark-orca-role', 'member', 'worker').catch(() => {});
            expect(locker.prepare("SELECT orca_role FROM sessions WHERE id='member'").pluck().get()).toBeNull();
          }
        } finally { if (scenario !== 'clicks') deliver(); }
      } finally { spy.mockRestore(); await request; }
      return;
    }
    if (scenario === 'admission') {
      const emit = Worker.prototype.emit;
      let admissions = 0;
      const spy = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (this: Worker, event, ...args) {
        const result = emit.call(this, event, ...args);
        if (event === 'message' && args[0]?.memberAdmission != null && ++admissions === 1)
          bumpDeviceAccessGeneration('controller');
        return result;
      });
      try {
        await invoke('maker:mark-orca-role', 'member', 'worker').catch(() => {});
        expect(admissions).toBeGreaterThan(0);
        expect(locker.prepare("SELECT orca_role FROM sessions WHERE id='member'").get()).toEqual({ orca_role: null });
      } finally { spy.mockRestore(); }
      return;
    }
    expect(await invoke('maker:worker:switch-focus', { leadSessionId: 'lead', workerIdOrLabel: 'w' })).toMatchObject({ ok: true });
    expect(await invoke('maker:worker:update', { leadSessionId: 'lead', workerId: 'w', label: 'review' })).toMatchObject({ ok: true });
    expect(await invoke('maker:mark-orca-role', 'member','worker')).toMatchObject({ ok: true });
    expect(locker.prepare('SELECT focused,label FROM orca_workers').get()).toEqual({ focused: 1, label: 'review' });
    expect(locker.prepare("SELECT orca_role FROM sessions WHERE id='member'").get()).toEqual({ orca_role: 'worker' });
    if (daemon) return;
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
    expect(sameAccountCapabilities(false)).toContain('orca-member-daemon-route');
    expect(sameAccountCapabilities(false)).not.toContain(ORCA_MEMBER_WRITE_V1);
    expect(sameAccountCapabilities()).toContain(ORCA_MEMBER_WRITE_V1);
    advertised = 'daemon';
    await control.openLink('target', offer);
    expect(await invoke('maker:worker:update', { leadSessionId: 'lead', workerId: 'w', label: 'via-daemon' })).toMatchObject({ ok: true });
    control.closeLink('target', 'user');
    advertised = 'old';
    locker.exec("UPDATE orca_workers SET focused=0, label=NULL; UPDATE sessions SET orca_role=NULL WHERE id='member'");
    await control.openLink('target', offer);
    expect(await invoke('maker:worker:switch-focus', { leadSessionId: 'lead', workerIdOrLabel: 'w' })).toMatchObject({ ok: true });
    expect(await invoke('maker:worker:update', { leadSessionId: 'lead', workerId: 'w', label: 'legacy-target' })).toMatchObject({ ok: true });
    expect(await invoke('maker:mark-orca-role', 'member', 'worker')).toMatchObject({ ok: true });
    expect(locker.prepare('SELECT focused,label FROM orca_workers').get()).toEqual({ focused: 1, label: 'legacy-target' });
    expect(locker.prepare("SELECT orca_role FROM sessions WHERE id='member'").get()).toEqual({ orca_role: 'worker' });
  } finally {
    if (daemon) attachDaemonInboundBridge(null);
    unwire(); target.stop(); control.stop(); registry.reset(); clearCurrentDbClient(client);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    locker.close(); await client.dispose(); await rm(dir, { recursive: true, force: true });
  }
}
