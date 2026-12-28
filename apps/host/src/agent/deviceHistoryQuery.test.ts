import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PeerLinks } from '@cindy/agent-net';
import { DL_HISTORY_QUERY_CHANNEL as channel, PROTOCOL_VERSION as v, sharedTaskGuestPeer,
  type Envelope, type InvokeResultPayload } from '@cindy/device-link';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createDeviceHistoryQuery, type DispatchHistoryQuery } from './deviceHistoryQuery.js';

const ownerId = 'history-owner';
const peer = 'companion-laptop';
const input = { tool: 'list_sessions', args: {} };
const invoke = (id: string, src = peer, name: string = channel): Envelope => ({ v, kind: 'invoke', src, id, payload: { channel: name, args: [input] } });

async function database(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'device-history-')));
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: root, ownerId });
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  const install = () => setCurrentDbClient(client, ownerId);
  install();
  t.after(() => {
    clearCurrentDbClient(client);
    opened.db.close();
    configureHostOwner({ userDataDir: root, ownerId: null });
    fs.rmSync(root, { force: true, recursive: true });
  });
  return { db: opened.db, root, install };
}

function fixture(t: TestContext, dispatch?: DispatchHistoryQuery) {
  let receive: Parameters<PeerLinks['onFrame']>[0];
  let release: (peer: string) => void;
  let progress: (peer: string) => void;
  let generation = 1;
  let revoked = false;
  let queued = false;
  let jammed = 0;
  const frames: Parameters<PeerLinks['sendInvokeResult']>[] = [];
  const runtime = createDeviceHistoryQuery({
    onFrame(callback) { receive = callback; return () => {}; },
    onInboundPeerReleased(callback) { release = callback; return () => {}; },
    onPeerSendProgress(callback) { progress = callback; return () => {}; },
    hasPendingInvokeResult: () => queued,
    sendInvokeResult(...args) {
      if (jammed > 0 && jammed--) throw Error('BACKPRESSURE');
      frames.push(args);
    },
  } satisfies Pick<PeerLinks, 'onFrame' | 'onPeerSendProgress' | 'onInboundPeerReleased' | 'hasPendingInvokeResult' | 'sendInvokeResult'>,
  src => {
    const captured = generation;
    return () => { if (captured !== generation || revoked || src !== peer) throw Error('revoked'); };
  }, dispatch);
  t.after(() => runtime.dispose());
  const { transport, query } = runtime;
  const run = (value: unknown = input, controllerDeviceId = peer, name = channel as string) =>
    runDeviceLinkInvokeContext({ controllerDeviceId, channel: name }, () => query(value));
  async function frame(env: Envelope, handler: () => Promise<void>) {
    transport.onFrame(handler);
    await receive(env);
  }
  const send = (id: string, result: unknown) => {
    const payload: InvokeResultPayload = { ok: true, result };
    transport.sendInvokeResult(peer, id, payload);
    return frames.at(-1)!;
  };
  const fail = (id: string, message: string) => {
    transport.sendInvokeResult(peer, id, { ok: false, error: { code: 'IPC_ERROR', message } });
    return frames.at(-1)!;
  };
  return { run, frame, query, send, fail, frames,
    disconnect() { release(peer); }, revoke() { revoked = true; }, reconnect() { generation++; },
    queue() { queued = true; }, acknowledge() { queued = false; progress(peer); }, jam() { jammed = 1; } };
}

test('only authenticated device frames may read the four history views', async t => {
  const { db, root } = await database(t);
  const insert = db.prepare("INSERT INTO sessions(id,title,working_dir,project_dir,status,source,workspace_kind,agent_kind,created_at,updated_at) VALUES(?,?,?,?,'active',?,'project','cc',?,?)");
  const message = db.prepare("INSERT INTO messages(id,session_id,client_id,role,content,agent_meta,created_at) VALUES(?,?,'m','user',?,?,?)");
  for (const id of ['visible', 'hidden']) {
    insert.run(id, id, root, root, id === 'hidden' ? 'bot' : 'desktop', Date.now(), Date.now());
    message.run('message-' + id, id, JSON.stringify('needle ' + 'x'.repeat(2100)),
      '{"autoReviewUserText":"private-marker"}', Date.now());
  }
  const f = fixture(t);
  await assert.rejects(f.query({ ...input, controllerDeviceId: peer }), /access expired/);
  await assert.rejects(f.run(), /access expired/);
  const guest = sharedTaskGuestPeer('task-fixture', 'member-fixture', 'guest');
  await f.frame(invoke('guest', guest), async () => {
    await assert.rejects(f.run(input, guest), /access expired/);
  });
  await f.frame(invoke('wrong'), async () => {
    await assert.rejects(f.run(input, 'forged'), /access expired/);
    await assert.rejects(f.run(input, peer, 'local-db:history:messages'), /access expired/);
    await assert.rejects(f.run(input, peer, 'maker:rewind:commit'), /access expired/);
    await assert.rejects(f.run({ ...input, args: { device: 'another' } }), /cannot forward/);
  });
  for (const tool of ['list_teammates', 'list_tasks', 'list_sessions', 'search_chat_history']) {
    await f.frame(invoke(tool), async () => {
      const value = await f.run({ tool, args: { remoteVisibleOnly: false,
        ...(tool === 'search_chat_history' && { query: 'needle', context_radius: 1 }) } });
      const row = value as { ok: boolean; hits: { context: { content: string }[] }[] };
      assert.equal(row.ok, true, JSON.stringify(row).slice(0, 160));
      assert.doesNotMatch(JSON.stringify(row), /private-marker|"hidden"/);
      if (tool === 'search_chat_history') {
        assert.equal(row.hits.length, 1);
        assert.ok(row.hits[0]!.context[0]!.content.length <= 2000);
      }
      assert.equal(f.send(tool, value)[2].ok, true);
    });
  }
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.ok(slow.first.some((ms: number) => ms > 0));
    t.diagnostic('max observed ms=' + Math.max(...slow.first));
  }
});

test('a rewind frame only admits its own channel, once, and never for a guest', async t => {
  const seen: unknown[] = [];
  const f = fixture(t, async (request, args) => { request.assertCallerAuthorized(); seen.push(args); return 'done'; });
  const commit = 'maker:rewind:commit';
  await database(t);
  const guest = sharedTaskGuestPeer('task-fixture', 'member-fixture', 'guest');
  await f.frame(invoke('guest', guest, commit), async () => { await assert.rejects(f.run(['s', 'q'], guest, commit), /access expired/); });
  await f.frame(invoke('commit', peer, commit), async () => {
    for (const name of [channel, 'maker:rewind:preview']) await assert.rejects(f.run(['s', 'q'], peer, name), /access expired/);
    assert.equal(await f.run(['s', 'q'], peer, commit), 'done');
    await assert.rejects(f.run(['s', 'q'], peer, commit), /access expired/);
    assert.equal(f.send('commit', 'done')[2].ok, true);
  });
  assert.deepEqual(seen, [['s', 'q']]);
});

for (const cut of ['nothing', 'revoke', 'reconnect', 'disconnect'] as const) {
  test('a refused rewind reports its reason only while the device is still admitted: ' + cut, async t => {
    await database(t);
    const f = fixture(t, async () => { throw new Error('[SESSION_RUNNING] busy'); });
    const commit = 'maker:rewind:commit';
    await f.frame(invoke('refused', peer, commit), async () => {
      await assert.rejects(f.run(['s', 'q'], peer, commit), /SESSION_RUNNING/);
      if (cut !== 'nothing') f[cut]();
      const payload = f.fail('refused', '[SESSION_RUNNING] busy')[2];
      assert.ok(!payload.ok);
      assert.match(payload.error.message, cut === 'nothing' ? /SESSION_RUNNING/ : /PERMISSION_DENIED/);
    });
  });
}

test('device authority stays bound to the first frame until delivery settles', async t => {
  const { install } = await database(t);
  await t.test('in-flight read rejects a replaced client even for the same user', async t => {
    const f = fixture(t, async request => {
      assert.deepEqual(request.owner, getActiveDataOwnerPushStamp());
      assert.equal(request.caller, 'local');
      request.assertCallerAuthorized();
      await Promise.resolve();
      assert.equal(getDeviceLinkInvokeContext()?.controllerDeviceId, peer);
      install();
      return input;
    });
    await f.frame(invoke('db'), async () => assert.rejects(f.run(), /access expired/));
  });
  await t.test('source cancellation revokes only its matching peer and request', async t => {
    let closed = 0;
    const f = fixture(t, async request => {
      request.onReplyFinished(() => { closed++; });
      const retire = (src: string) => f.frame({ v, kind: 'invoke', id: 'next', src,
        payload: { channel: 'local-db:sessions:list', args: [], transfer: { retired: ['first'] } } }, async () => {});
      await retire('other');
      assert.equal(request.signal.aborted, false);
      await retire(peer);
      assert.equal(request.signal.aborted, true);
      return input;
    });
    await f.frame(invoke('first'), async () => assert.rejects(f.run(), /access expired/));
    assert.equal(closed, 1);
  });
  await t.test('disconnected peer loses its signal and never regains the reply', async t => {
    let closed = 0;
    const f = fixture(t, async request => {
      request.onReplyFinished(() => { closed++; });
      f.disconnect();
      assert.equal(request.signal.aborted, true);
      assert.throws(request.assertCallerAuthorized, /access expired/);
      return input;
    });
    await f.frame(invoke('lost'), async () => assert.rejects(f.run(), /access expired/));
    assert.equal(closed, 1);
  });
  for (const change of ['reconnect', 'revoke', 'db', 'check', 'owner']) {
    await t.test(change + ' after dispatch denies delivery', async t => {
      let current = true;
      const f = fixture(t, async request => {
        request.registerReplyCheck(() => current);
        return input;
      });
      await f.frame(invoke(change), async () => {
        const result = await f.run();
        if (change === 'reconnect') f.reconnect();
        if (change === 'revoke') f.revoke();
        if (change === 'db') install();
        if (change === 'check') current = false;
        if (change === 'owner') {
          commitVolatileAppSession('cloud', 'new-owner', true);
          commitVolatileAppSession('cloud', ownerId, true);
        }
        assert.equal(f.send(change, result)[2].ok, false);
      });
    });
  }
  await t.test('queued reply keeps checks until transport completion and denies replay', async t => {
    let closed = 0;
    const f = fixture(t, async request => {
      request.onReplyFinished(() => { closed++; });
      return input;
    });
    await f.frame(invoke('reply'), async () => {
      const value = await f.run();
      await assert.rejects(f.run(), /access expired/);
      assert.equal(closed, 0);
      f.queue();
      const guard = f.send('reply', value)[3]!;
      assert.equal(guard.isAuthorized(), true);
      assert.equal(closed, 0);
      f.reconnect();
      assert.equal(guard.isAuthorized(), false);
      assert.equal(closed, 0);
      f.acknowledge();
      f.acknowledge();
      assert.equal(closed, 1);
    });
    await f.frame(invoke('reply'), async () => {
      assert.equal(f.send('reply', input)[2].ok, false);
    });
  });
  await t.test('backpressured reply is rethrown and retried under its original checks', async t => {
    let closed = 0;
    const f = fixture(t, async request => {
      request.onReplyFinished(() => { closed++; });
      return input;
    });
    let value: unknown;
    await f.frame(invoke('busy'), async () => {
      value = await f.run();
      f.jam();
      assert.throws(() => f.send('busy', value), /BACKPRESSURE/);
      assert.equal(f.frames.length, 0);
      assert.equal(closed, 0);
    });
    f.queue();
    const retried = f.send('busy', value);
    assert.equal(retried[2].ok, true);
    assert.equal(retried[3]!.isAuthorized(), true);
    assert.equal(closed, 0);
    f.acknowledge();
    assert.equal(closed, 1);
    assert.equal(retried[3]!.isAuthorized(), false);
    await f.frame(invoke('stale'), async () => {
      value = await f.run();
      f.jam();
      assert.throws(() => f.send('stale', value), /BACKPRESSURE/);
    });
    f.reconnect();
    const denied = f.send('stale', value);
    assert.equal(denied[2].ok, false);
    assert.equal(denied[3], undefined);
    assert.equal(closed, 2);
  });
});
