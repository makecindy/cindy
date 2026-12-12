import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import type { RelayCommand, RelayOperations, RelayResult } from '../../../desktop/src/main/device-link/relayCommandExecutorCore.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { deriveLinuxOsCryptKey } from '../credentials/oscrypt.mjs';
import { createSelfHostedRelayExecutor, type RelayExecutorPorts } from './self-hosted-relay-executor.js';

const relay = 'a1111111-1111-1111-1111-111111111111';
const request = 'b2222222-2222-2222-2222-222222222222';
const peer = 'device-b';
const sshHostId = 'relay-host';
const result: RelayResult = { state: {
  available: true, mode: 'official', relay: null, issue: null,
  host: { enabled: false, running: false, error: null, port: 47820, listenAll: false, externalUrl: null, suggestedUrls: [] },
  deployments: [], deployJob: null, bundledRelayVersion: null, joinLink: null, pendingRequests: [], join: {status: 'idle'},
} };
type Effects = Parameters<RelayExecutorPorts['operations']>[0];
type Scope = NonNullable<ReturnType<RelayExecutorPorts['document']>>;
type Target = NonNullable<ReturnType<RelayExecutorPorts['target']>>;

async function fixture(t: TestContext) {
  const profileDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'host-relay-command-'));
  t.after(() => fs.promises.rm(profileDir, { recursive: true, force: true }));
  const file = ownerScopedPath(profileDir, 'owner-a', 'device-link-relay', 'secrets', relay + '.enc');
  const key = deriveLinuxOsCryptKey('test-only-relay-keyring');
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  const previous = JSON.stringify({ seed: 'fixture-seed', credential: 'fixture-old' });
  const legacy = Buffer.concat([Buffer.from('v11'), cipher.update(previous, 'utf8'), cipher.final()]).toString('base64');
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, legacy, { mode: 0o600 });
  const store = await createPreparedLinuxCredentialStore({ userDataDir: profileDir, keyPromise: Promise.resolve(key) });
  const calls: unknown[][] = [];
  const events: string[] = [];
  const mark = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); return result; };
  let doc: Scope | null = { document: 'settings', documentGeneration: 1, owner: 'owner-a', ownerGeneration: 4 };
  const target: Target = { relayId: relay, revision: 'one', member: peer, memberKey: 'key-a', requestId: request, verified: true, sshHostId };
  let beforeCommit = () => {};
  const writer = { store, assertCompatibleWriter() {
    if (fs.readdirSync(path.dirname(file)).some(name => name.includes('.tmp-'))) beforeCommit();
  } };
  let atTransport = () => {};
  let afterDispatch = () => {};
  const host = {
    config: {id: sshHostId}, getStatus: () => 'ready',
    captureReadyHostKey: async () => ({ assertCurrent() {} }),
    async exec(_command: string, options: {beforeDispatch(): void; beforeInput(): void; input?: string}) {
      atTransport();
      options.beforeDispatch();
      if (options.input) options.beforeInput();
      events.push('SSH');
      afterDispatch();
      return {stdout: '', stderr: '', exitCode: 0}; },
  };
  const pool = {
    get: (id: string) => id === sshHostId ? host : null, assertReplyIdentity() {},
    captureAdmission: () => () => {}, captureActionTarget: async () => () => {},
  };
  const ops: RelayOperations = {
    state: () => result.state,
    resetCredentials: () => mark('reset'), setEncryption: v => mark('encryption', v), setAgentNet: v => mark('net', v),
    async peerAgentNet(id, r) { mark('peer-net', id, r); return {ok: true, result: id}; },
    async peerAppUpdate(id, r) { mark('peer-update', id, r); return {ok: true, result: id}; },
    async selfAppUpdate(r) { mark('self-update', r); return {ok: true, result: 'self'}; },
    enableHost: c => mark('enable', c), useOfficial: () => mark('official'), createJoinLink: v => mark('invite', v),
    decide: (id, yes) => mark('decide', id, yes), join: link => mark('join', link), async refresh() { mark('refresh'); },
    revokeTenant: id => mark('revoke', id), joinAccount: (id, relayId) => mark('account', id, relayId), cancelJoin: () => { mark('cancel'); },
    deploy: () => assert.fail(), upgrade: () => assert.fail(), uninstall: () => assert.fail(),
    forget: id => mark('forget', id), use: id => mark('use', id), rename: (id, name) => mark('rename', id, name),
    checkServer: id => mark('check', id), dismiss: () => { mark('dismiss'); }, status: id => mark('status', id),
  };
  let effects!: Effects;
  let work!: () => Promise<void>;
  const ports: RelayExecutorPorts = {
    remote: () => false, document: () => doc, captureAdmission: () => () => {}, profileDir,
    credentials: () => writer, target: () => target,
    pool: () => pool as unknown as ReturnType<RelayExecutorPorts['pool']>,
    operations: e => { effects = e; return ops; }, changed: () => { events.push('changed'); },
    deployments: {
      snapshot: () => result,
      start(c, reconcile, e) { effects = e; work = reconcile; return mark('start', c); },
      async inspect() { return 'needed'; },
      async apply(_c, e) { await e.ssh('fixture command'); e.publish(() => events.push('progress')); },
    },
  };
  return { run: createSelfHostedRelayExecutor(ports), ports, writer, store, file, legacy, calls, events, target, ops,
    atTransport: (f: () => void) => { atTransport = f; }, afterDispatch: (f: () => void) => { afterDispatch = f; }, work: () => work(), effects: () => effects, setDoc: (next: Scope | null) => { doc = next; },
    doc: () => ({ ...doc! }), beforeCommit: (f: () => void) => { beforeCommit = f; } };
}

test('dispatches every local settings action once with legacy arguments and notification counts', async t => {
  const f = await fixture(t);
  const status = { action: 'status' } as const;
  const enable = {type: 'enable-host', port: 5000, listenAll: false, externalUrl: null} as const;
  const deploy = {type: 'deploy', sshHostId, name: 'Relay', address: '203.0.113.10', replaceExisting: false} as const;
  const upgrade = {type: 'upgrade-deployment', relayId: relay} as const;
  const uninstall = {type: 'uninstall-deployment', relayId: relay, removeData: true} as const;
  const cases: [RelayCommand, unknown[], number][] = [
    [{type: 'state'}, [], 0], [{type: 'set-agent-net', enabled: true}, ['net', true], 1],
    [{type: 'set-agent-net-encryption', enabled: false}, ['encryption', false], 1],
    [{type: 'reset-unreadable-agent-net-credentials'}, ['reset'], 1],
    [{type: 'peer-agent-net', deviceId: peer, request: status}, ['peer-net', peer, status], 0],
    [{type: 'peer-app-update', deviceId: peer, request: status}, ['peer-update', peer, status], 0],
    [{type: 'self-app-update', request: status}, ['self-update', status], 0],
    [enable, ['enable', enable], 1], [{type: 'disable-host'}, ['official'], 1], [{type: 'use-official'}, ['official'], 1],
    [{type: 'create-join-link'}, ['invite', false], 1],
    [{type: 'decide', requestId: request, approve: false}, ['decide', request, false], 1],
    [{type: 'join', link: 'fixture'}, ['join', 'fixture'], 1], [{type: 'refresh-account-relays'}, ['refresh'], 0],
    [{type: 'join-account-relay', relayId: relay, ownerDeviceId: peer}, ['account', peer, relay], 1],
    [{type: 'revoke-tenant', tenantId: relay}, ['revoke', relay], 1], [{type: 'cancel-join'}, ['cancel'], 1],
    [deploy, ['start', deploy], 1], [upgrade, ['start', upgrade], 1], [uninstall, ['start', uninstall], 1],
    [{type: 'forget-deployment', relayId: relay}, ['forget', relay], 1], [{type: 'use-deployment', relayId: relay}, ['use', relay], 1],
    [{type: 'rename-deployment', relayId: relay, name: 'Name'}, ['rename', relay, 'Name'], 1],
    [{type: 'check-server', sshHostId}, ['check', sshHostId], 0], [{type: 'dismiss-deploy-job'}, ['dismiss'], 1],
    [{type: 'deployment-status', relayId: relay}, ['status', relay], 0],
  ];
  assert.equal(new Set(cases.map(([c]) => c.type)).size, 26);
  for (const [command, expected, notifications] of cases) {
    f.target.member = command.type === 'revoke-tenant' ? relay : peer;
    const reply = await f.run(command);
    assert.equal(reply.state, result.state);
    assert.deepEqual(f.calls.splice(0), expected.length ? [expected] : [], command.type);
    assert.deepEqual(f.events.splice(0), Array(notifications).fill('changed'), command.type);
    if (expected[0] === 'start') { await f.work(); f.events.length = 0; }
  }
});

test('rejects device calls before inspecting the document, original record or SSH pool', async t => {
  const f = await fixture(t);
  const reads: string[] = [];
  f.ports.remote = () => true;
  f.ports.document = () => { reads.push('document'); return null; };
  f.ports.credentials = () => { reads.push('credentials'); return null; };
  f.ports.pool = () => { reads.push('pool'); return null; };
  await assert.rejects(f.run({ type: 'peer-app-update', deviceId: peer, request: {action: 'status'} }), /local only/);
  assert.deepEqual(reads, []);
  f.ports.remote = () => false;
  await assert.rejects(f.run({ type: 'state' }), /document required/);
  assert.deepEqual(reads, ['document']);
});

test('navigation, account ABA and withdrawal during a send suppress the original reply and notification', async t => {
  const f = await fixture(t);
  for (const boundary of ['document', 'owner', 'admission', 'target']) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let valid = true;
    f.ports.captureAdmission = () => () => { if (!valid) throw Error('lease lost'); };
    f.ops.createJoinLink = async () => { entered.resolve(); await release.promise; return result; };
    const pending = f.run({ type: 'create-join-link' });
    await entered.promise;
    const scope = f.doc();
    if (boundary === 'document') f.setDoc({...scope, documentGeneration: scope.documentGeneration + 1});
    if (boundary === 'owner') f.setDoc({...scope, ownerGeneration: scope.ownerGeneration + 2});
    if (boundary === 'admission') valid = false;
    if (boundary === 'target') f.target.revision += '-new';
    release.resolve();
    await assert.rejects(pending, /changed|lease lost|replaced/);
    assert.deepEqual(f.events, []);
  }
});

test('only the compatible original writer can commit a replacement of the captured legacy ciphertext', async t => {
  const f = await fixture(t);
  f.ops.decide = () => {
    f.effects().updateCredential(old => JSON.stringify({...JSON.parse(old), credential: 'fixture-new'}));
    f.events.push('commit');
    return result;
  };
  const command = {type: 'decide', requestId: request, approve: true};
  f.ports.credentials = () => null;
  await assert.rejects(f.run(command), /credential writer/);
  f.ports.credentials = () => f.writer;
  await fs.promises.writeFile(f.file, 'unreadable original');
  await assert.rejects(f.run(command), /credential writer/);
  assert.equal(await fs.promises.readFile(f.file, 'utf8'), 'unreadable original');
  await fs.promises.writeFile(f.file, f.legacy);
  f.beforeCommit(() => { f.target.revision = 'replaced'; });
  await assert.rejects(f.run(command), /replaced/);
  assert.equal(await fs.promises.readFile(f.file, 'utf8'), f.legacy);
  assert.deepEqual(f.events, []);
  f.beforeCommit(() => {});
  await f.run(command);
  assert.deepEqual(f.events, ['commit', 'changed']);
  const raw = await fs.promises.readFile(f.file, 'utf8');
  assert.ok(!raw.includes('fixture-new'));
  assert.deepEqual(JSON.parse(f.store.decrypt(raw)), {seed:'fixture-seed', credential:'fixture-new'});
  assert.equal(fs.existsSync(path.join(f.ports.profileDir, 'safe-storage', relay + '.enc')), false);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), [relay + '.enc']);
  const record = await f.store.relayRecord('owner-a', relay, () => {}, f.ports.profileDir);
  assert.throws(() => record.write(JSON.stringify({ seed: 'replacement', credential: 'bad' })));
  await assert.rejects(f.store.relayRecord('owner-a', '../escape', () => {}, f.ports.profileDir));
  await assert.rejects(f.store.relayRecord('owner-a', relay, () => {}, path.dirname(f.ports.profileDir)), /credential writer/);
  f.ops.revokeTenant = () => {
    assert.equal(JSON.parse(f.effects().readCredential()).credential, 'fixture-new');
    f.effects().removeCredential();
    return result;
  };
  f.target.member = relay;
  await f.run({ type: 'revoke-tenant', tenantId: relay });
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), []);
});

test('binds an invitation to the verified relay, request and member at signing and final HTTP send', async t => {
  const f = await fixture(t);
  for (const replaceAt of ['sign', 'network']) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const writes: string[] = [];
    f.ops.decide = async () => {
      const e = f.effects();
      if (replaceAt === 'sign') { entered.resolve(); await release.promise; }
      e.sign(() => writes.push('certificate'));
      await e.send(async beforeSend => {
        if (replaceAt === 'network') { entered.resolve(); await release.promise; }
        beforeSend();
        writes.push('HTTP');
      });
      return result;
    };
    const pending = f.run({type:'decide', requestId:request, approve:true});
    await entered.promise;
    f.target.memberKey += '-new';
    release.resolve();
    await assert.rejects(pending, /replaced/);
    assert.deepEqual(writes, replaceAt === 'sign' ? [] : ['certificate']);
    assert.deepEqual(f.events, []);
  }
});

test('rejects a changed SSH pool at the final send and refuses deployment without a pinned host', async t => {
  const f = await fixture(t);
  const original = f.ports.pool();
  const check = {type:'check-server', sshHostId};
  f.ports.pool = () => null;
  await assert.rejects(f.run(check), /connected SSH/);
  assert.deepEqual(f.calls, []);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let live = original;
  f.ports.pool = () => live;
  f.ops.checkServer = async () => {
    entered.resolve();
    await release.promise;
    await f.effects().ssh('fixture command');
    return result;
  };
  const pending = f.run(check);
  await entered.promise;
  f.atTransport(() => { live = null; });
  release.resolve();
  await assert.rejects(pending, /SSH host or pool changed/);
  assert.deepEqual(f.events, []);
});

test('reconciles interrupted deployment, suppresses duplicate changes and retires the progress publisher', async t => {
  const f = await fixture(t);
  const d = f.ports.deployments!;
  const cmd = {type:'uninstall-deployment', relayId:relay, removeData:true};
  let removed = false;
  d.inspect = async () => removed ? 'satisfied' : 'needed';
  d.apply = async (_c, e) => {
    await e.ssh('fixture uninstall');
    removed = true;
    throw Error('interrupted after remote change');
  };
  await f.run(cmd);
  const first = f.work();
  await assert.rejects(first, /interrupted/);
  const old = f.effects();
  await f.run(cmd);
  const busy = await f.run(cmd);
  assert.equal(busy.error, 'BUSY');
  await f.work();
  assert.equal(f.events.filter(x => x === 'SSH').length, 1);
  assert.throws(() => old.publish(() => f.events.push('stale progress')), /retired/);
  assert.ok(!f.events.includes('stale progress'));
  d.inspect = async () => 'unknown';
  await f.run(cmd);
  await assert.rejects(f.work(), /verify remote/);
  assert.equal(f.events.filter(x => x === 'SSH').length, 1);
});

test('keeps a completed SSH result when the pool changes in flight and still blocks any subsequent send', async t => {
  const f = await fixture(t);
  let live = f.ports.pool();
  f.ports.pool = () => live;
  f.afterDispatch(() => { live = null; });
  const cmd = {type: 'deploy', sshHostId, name: 'Relay', address: '203.0.113.10', replaceExisting: false} as const;
  await f.run(cmd);
  await f.work();
  assert.deepEqual(f.events, ['changed', 'SSH', 'progress']);
  let sent = 0;
  const f2 = await fixture(t);
  let live2 = f2.ports.pool();
  f2.ports.pool = () => live2;
  f2.afterDispatch(() => { live2 = null; });
  f2.ports.deployments!.apply = async (_c, e) => {
    const first = await e.ssh('step-1');
    assert.equal(first.exitCode, 0);
    sent += 1;
    await e.ssh('step-2');
    sent += 1;
  };
  await f2.run(cmd);
  await assert.rejects(f2.work(), /SSH host or pool changed/);
  assert.equal(sent, 1);
  assert.equal(f2.events.filter(x => x === 'SSH').length, 1);
});
