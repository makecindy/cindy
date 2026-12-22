import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { readSshConfigDetailed } from '@cindy/maker-remote-ssh';
import { createHostSshPool } from '../../ssh/pool.js';
import { createSshKeyReadOwner } from './sshKeyReadOwner.js';

const list = 'maker:remote-ssh:list-local-keys';
const read = 'maker:remote-ssh:read-pubkey';
const display = 'maker:remote-ssh:build-install-cmd';
const sample = 'invalid Zml4dHVyZQ== sample';

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'k1-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const homeDir = path.join(root, 'user');
  const ssh = path.join(homeDir, '.ssh');
  const importSource = path.join(root, 'source');
  const env = ['CINDY_HOST_APP_DATA_DIR', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSH_ASKPASS', 'PATH'] as const;
  const restore = env.map(key => [key, process.env[key]] as const);
  for (const key of env) delete process.env[key];
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  process.env.PATH = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    for (const [key, value] of restore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  for (const dir of [profile, importSource, ssh]) fs.mkdirSync(dir, { recursive: true });
  const state = { held: false, epoch: 0, live: true, authorized: true, uid: 101 };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.live); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'k1.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const configFiles = { user: path.join(ssh, 'config'), managed: path.join(ssh, 'cindy.conf') };
  fs.writeFileSync(configFiles.user, 'Host isolated\n  HostName example.invalid\n  User fixture\n  Port 2222\n');
  const file = path.join(ssh, 'pair');
  const pubkeyPath = file + '.pub';
  fs.writeFileSync(file, 'not a key');
  fs.writeFileSync(pubkeyPath, sample + '\n');
  const unexpected = () => assert.fail('Unexpected SSH side effect');
  const pool = createHostSshPool({
    configFiles, owner: getActiveDataOwnerPushStamp, profileDir: profile,
    db: getCurrentDbClientSnapshot, isOwnerBoundaryPending: () => false,
    profileHold: () => null, holdGeneration: () => state.epoch,
    logger: { info: unexpected, warn: unexpected, debug: unexpected, error: unexpected },
    requestWindow: unexpected,
  });
  cleanup.push(() => pool.close());
  const catalog = await readSshConfigDetailed(configFiles.user, { managedConfigPath: configFiles.managed });
  pool.directory.hydrate(catalog.hosts, lease.assertCurrent);
  const ports = {
    admission: () => lease, holdGeneration: () => state.epoch,
    homeDir, pool: () => pool, accountInfo: () => ({ uid: state.uid, username: 'fixture', homedir: homeDir }),
  };
  const bind = createSshKeyReadOwner(ports);
  const registry = createRequestDocumentRegistry();
  function window(document: string) {
    const lifetime = new AbortController();
    const registration = { owner, document, connection: Symbol(), signal: lifetime.signal };
    function request() {
      const stream = new AbortController();
      const checks: Array<() => boolean> = [];
      const finished: Array<() => void> = [];
      const ctx: HostIpcHandlerContext = {
        caller: 'local', callerDocument: document, nativeHostInstance: 'native', signal: stream.signal, owner,
        assertCallerAuthorized() { assert.ok(state.authorized); },
        registerReplyCheck: check => checks.push(check), onReplyFinished: close => finished.push(close),
      };
      registry.bindAuthenticatedRequest(ctx, registration);
      const grant = registry.capture(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease!.assertDeliveryCurrent })!;
      assert.ok(grant);
      const epoch = state.epoch;
      const scope = { ...grant, assertBeforeCommit() {
        grant.assertCurrent();
        lease!.assertCurrent();
        assert.equal(epoch, state.epoch);
      } };
      return {
        ctx, scope, stream, operation: (name: string) => bind(name, ctx, scope),
        reply: () => checks.every(check => check()), finish: () => finished.forEach(close => close()),
      };
    }
    async function call(name: string, input: unknown = { pubkeyPath, id: 'isolated' }) {
      const req = request();
      try {
        const result = await req.operation(name)!(input);
        assert.ok(req.reply());
        return result;
      } finally {
        req.finish();
        assert.ok(req.scope.signal.aborted);
      }
    }
    return { request, call, lifetime };
  }
  return { root, file, pubkeyPath, config: configFiles.user, pool, client, state, ports, window, cleanup,
    hold() { state.held = true; state.epoch++; } };
}

test('三读沿用原登记，上一请求结束后仍可读取和生成展示文本，同名新流不能复用', async t => {
  const f = await fixture(t);
  const a = f.window('main');
  const result = await a.call(list);
  assert.ok('keys' in result);
  assert.equal(result.agentAvailable, false);
  assert.deepEqual(result.keys.map(k => k.pubkeyPath), [f.pubkeyPath]);
  assert.deepEqual(await a.call(read), { content: sample });
  const command = await a.call(display);
  assert.ok(typeof command.command === 'string');
  assert.match(command.command, /ssh-copy-id -p 2222 .*pair\.pub.*fixture@example\.invalid/);
  assert.equal(command.platform, process.platform);
  assert.equal(f.pool.get('isolated')?.getStatus(), 'disconnected');
  for (const b of [f.window('secondary'), f.window('main')]) {
    await assert.rejects(b.call(read));
    await assert.rejects(b.call(display));
  }
  const req = a.request();
  for (const other of ['generate-key', 'add-key-to-agent', 'build-install-cmd-inline'])
    assert.equal(req.operation('maker:remote-ssh:' + other), null);
  const run = req.operation(read)!;
  await run({ pubkeyPath: f.pubkeyPath });
  await assert.rejects(run({ pubkeyPath: f.pubkeyPath }));
  req.finish();
});

for (const part of ['file', 'pubkeyPath'] as const) {
  test('原路径同字节换文件拒交且必须重新选择 ' + part, async t => {
    const f = await fixture(t);
    const a = f.window('main');
    await a.call(list);
    const pending = a.request();
    await pending.operation(read)!({ pubkeyPath: f.pubkeyPath });
    const target = f[part];
    fs.renameSync(target, target + '.old');
    fs.copyFileSync(target + '.old', target);
    assert.equal(pending.reply(), false);
    await assert.rejects(a.call(read));
    await assert.rejects(a.call(display));
    await a.call(list);
    assert.deepEqual(await a.call(read), { content: sample });
  });
}

test('展示文本复核原池与磁盘配置，配置变化不外发旧结果', async t => {
  const f = await fixture(t);
  const a = f.window('main');
  await a.call(list);
  const req = a.request();
  await req.operation(display)!({ pubkeyPath: f.pubkeyPath, id: 'isolated' });
  fs.writeFileSync(f.config, 'Host isolated\n  HostName changed.invalid\n  User fixture\n');
  assert.equal(req.reply(), false);
  await assert.rejects(a.call(display));
  assert.deepEqual(await a.call(read), { content: sample });
  await f.pool.close();
  await assert.rejects(a.call(read));
});

test('并发重列淘汰迟到清单，另一窗重列互不影响', async t => {
  const f = await fixture(t);
  const a = f.window('main');
  const b = f.window('secondary');
  const old = a.call(list);
  await Promise.all([assert.rejects(old), a.call(list), b.call(list)]);
  const pending = a.request();
  await pending.operation(read)!({ pubkeyPath: f.pubkeyPath });
  await b.call(list);
  assert.ok(pending.reply());
  await a.call(list);
  assert.equal(pending.reply(), false);
});

test('请求入场检查暂停，完成后仅暂停保留交付，撤权与原文档退役拒交', async t => {
  const f = await fixture(t);
  const a = f.window('main');
  await a.call(list);
  const first = a.request();
  const second = a.request();
  for (const req of [first, second]) await req.operation(read)!({ pubkeyPath: f.pubkeyPath });
  const queued = a.request().operation(list)!;
  const stale = a.request().operation(list)!;
  f.hold();
  assert.ok(first.reply());
  await assert.rejects(queued());
  f.state.held = false;
  await assert.rejects(stale());
  first.stream.abort();
  assert.equal(first.reply(), false);
  assert.ok(second.reply());
  f.state.authorized = false;
  assert.equal(second.reply(), false);
  f.state.authorized = true;
  a.lifetime.abort();
  assert.equal(second.reply(), false);
});

test('非原生请求、换系统用户、换租约与换库均不能复用原选择', async t => {
  const f = await fixture(t);
  const a = f.window('main');
  await a.call(list);
  const req = a.request();
  const pending = req.operation(read)!;
  Reflect.deleteProperty(req.ctx, 'nativeHostInstance');
  await assert.rejects(pending({ pubkeyPath: f.pubkeyPath }));
  f.state.uid++;
  await assert.rejects(a.call(read));
  f.state.uid--;
  const original = f.ports.admission();
  const replacement = { ...original };
  f.ports.admission = () => replacement;
  await assert.rejects(a.call(read));
  f.ports.admission = () => original;
  const last = a.request();
  await last.operation(read)!({ pubkeyPath: f.pubkeyPath });
  f.state.live = false;
  assert.equal(last.reply(), false);
  f.state.live = true;
  setCurrentDbClient(f.client, 'A');
  assert.equal(last.reply(), false);
  await assert.rejects(a.call(read));
});

test('回包前切号或原连接退出均失效', async t => {
  const f = await fixture(t);
  const a = f.window('main');
  const b = f.window('secondary');
  const x = a.request();
  const y = b.request();
  await Promise.all([x.operation(list)!(), y.operation(list)!()]);
  a.lifetime.abort();
  assert.equal(x.reply(), false);
  assert.ok(y.reply());
  commitVolatileAppSession('cloud', 'B', true);
  assert.equal(y.reply(), false);
});

test('仅临时代理的可见指纹可用，探测中换会话即使底层返回空列表也拒交', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t);
  const address = path.join(f.root, 'sock');
  const server = createServer(() => assert.fail('Unexpected socket connection'));
  server.listen(address);
  await once(server, 'listening');
  f.cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  process.env.SSH_AUTH_SOCK = address;
  const fingerprint = createHash('sha256').update('fixture').digest('base64').replace(/=+$/, '');
  const executable = path.join(f.root, 'ssh-add');
  const stub = (body: string) => fs.writeFileSync(executable,
    '#!/bin/sh\n[ "$1" = "-l" ] || exit 9\n' + body + '\nprintf "SHA256:' + fingerprint + '\\n"\n', { mode: 0o700 });
  stub('true');
  const a = f.window('main');
  const result = await a.call(list);
  assert.ok('keys' in result && result.agentAvailable && result.keys[0]?.inAgent);
  stub('exit 1');
  const failed = await a.call(list);
  assert.ok('keys' in failed && !failed.agentAvailable);
  stub('exec "' + process.execPath + '" -e \'require("node:fs").unlinkSync(process.env.SSH_AUTH_SOCK)\'');
  await assert.rejects(a.call(list));
  assert.equal(fs.existsSync(address), false);
  await assert.rejects(a.call(read));
});
