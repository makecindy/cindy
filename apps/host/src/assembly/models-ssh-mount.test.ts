import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CC_MGR_BUNDLE_VERSION, PROTOCOL_VERSION } from '@cindy/maker-cc-manager/protocol';
import { readSshConfigDetailed } from '@cindy/maker-remote-ssh';
import { setImmediate } from 'node:timers/promises';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { CLOSED_REMOTE_SSH_MANAGEMENT_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/closedRemoteSshManagement.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createHostSshRuntime } from '../ssh/runtime.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { modelsSshMountFamily } from './models-ssh-mount.js';
import { hostAssemblySources } from './wiring/index.js';
import { createSessionControlAdmission } from './wiring/services.js';

test('mounted SSH uses the pinned runtime once, and an old document cannot reach remote execution', async t => {
  const homeDir = await realpath(await mkdtemp(path.join(tmpdir(), 'mount-ssh-')));
  const profileDir = path.join(homeDir, 'profile');
  await mkdir(profileDir);
  const occupancy = await acquireHostAdmission(profileDir, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  const owner = { dataOwnerId: 'fixture', ownerGeneration: 1 };
  const db = { userId: owner.dataOwnerId };
  const stamp = () => owner;
  let held = false;
  const lease = occupancy.admission!;
  const admission = { ...lease, assertDeliveryCurrent: lease.assertCurrent, assertCurrent() {
    lease.assertCurrent();
    assert.ok(!held, 'profile held');
  } };
  const session = createSessionControlAdmission(admission, stamp, () => () => {});
  const logger = { debug() {}, warn() {}, info() {}, error() {} };
  const configFiles = { user: path.join(homeDir, 'config'), managed: path.join(homeDir, 'managed') };
  await writeFile(configFiles.user, 'Host isolated\n HostName fixture.invalid\n');
  const bundle = path.join(homeDir, 'fixture.mjs');
  await writeFile(bundle, 'export {};');
  const runtime = createHostSshRuntime({ profileDir, owner: stamp, db: () => db, logger, configFiles,
    isOwnerBoundaryPending: () => false, profileHold: () => null, holdGeneration: () => 0,
    requestWindow: async () => { throw Error('Unexpected SSH window'); },
  }, { profileDir, homeDir, deviceRecord: path.join(profileDir, 'devices'), maker: () => ({ listActiveSessions: () => [] }) as never, gateway: () => ({ credential: 'fixture', endpoint: 'https://fixture.invalid' }),
    busy: () => false, controlDisabled: () => true, publish() {}, logger, bundle: { cc: bundle, pi: '' } });
  t.after(async () => {
    try { await runtime.close(); }
    finally { session?.dispose(); occupancy.release(); await rm(homeDir, { recursive: true, force: true }); }
  });
  const wired = { profileDir, admission: admission as typeof admission | null, sessionControlAdmission: session, hostSsh: runtime,
    ownerBoundary: { onStop: () => () => {} },
    taskWriteAdmission: { readOwnerStamp: stamp, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {} },
  };
  const unused = new Proxy(function () {}, { get: () => unused });
  const sources = hostAssemblySources(new Proxy(wired, { get: (target, key) => Reflect.has(target, key) ? Reflect.get(target, key) : unused }) as never);
  const table = modelsSshMountFamily.bind(testAssemblyContext({ sshManagement: sources.sshManagement }));
  const ctx: HostIpcHandlerContext = { caller: 'local', callerDocument: 'ssh', signal: new AbortController().signal, owner };
  const run = (name: string, args: unknown[] = [], caller = ctx) => Promise.resolve().then(() => table['maker:remote-ssh:' + name](args, caller));
  const reference = CLOSED_REMOTE_SSH_MANAGEMENT_IPC.filter(row => !row.channel.endsWith(':cc-mgr-dismiss-pending-upgrade'));
  assert.deepEqual(HOST_IPC_FAMILIES['models-ssh-mount'], reference.sort((a, b) => a.channel.localeCompare(b.channel)));
  assert.deepEqual(Object.keys(table).sort(), reference.map(row => row.channel).sort());
  wired.admission = null;
  await assert.rejects(run('list'), { code: 'PRECONDITION_FAILED' });
  assert.equal(runtime.management, undefined);
  wired.admission = admission;
  await assert.rejects(run('list', [], { ...ctx, callerDocument: undefined }), { code: 'PERMISSION_DENIED' });
  const directory = runtime.pool.directory;
  directory.hydrate((await readSshConfigDetailed(configFiles.user, { managedConfigPath: configFiles.managed })).hosts, () => {});
  const host = runtime.pool.get('isolated')!;
  const snapshot = host.snapshot.bind(host);
  const readySnapshot = t.mock.method(host, 'snapshot', () => ({ ...snapshot(), status: 'ready' }));
  const firstKey = Promise.withResolvers<void>();
  const resumeFirstKey = Promise.withResolvers<void>();
  let first = true;
  const before = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pause = false;
  const executions: string[] = [];
  t.mock.method(host, 'getStatus', () => 'ready');
  t.mock.method(host, 'captureReadyHostKey', async () => {
    if (first) { first = false; firstKey.resolve(); await resumeFirstKey.promise; }
    if (pause) { before.resolve(); await resume.promise; }
    return { fingerprint: 'fixture', assertCurrent() {} };
  });
  t.mock.method(host, 'exec', async (_command: string, opts: { label: string; beforeDispatch?(): void }) => {
    opts.beforeDispatch?.();
    executions.push(opts.label);
    let stdout = 'INSTALL_DIR /fixture\nREADY 1\n';
    if (opts.label === 'cc-manager-probe') stdout = 'NODE_READY 22\nMGR_READY ' + JSON.stringify({ managerVersion: CC_MGR_BUNDLE_VERSION, protocolVersion: PROTOCOL_VERSION });
    if (opts.label === 'cc-mgr-probe') stdout = 'RUNNING';
    return { stdout, stderr: '', exitCode: 0, signal: null };
  });
  const firstDocument = new AbortController();
  assert.deepEqual(await run('cc-mgr-list-pending-upgrades', [], { ...ctx, signal: firstDocument.signal }), { pending: [] });
  await firstKey.promise;
  firstDocument.abort();
  resumeFirstKey.resolve();
  await setImmediate();
  assert.deepEqual(executions, []);
  readySnapshot.mock.restore();
  assert.deepEqual(await run('cc-mgr-list-pending-upgrades'), { pending: [] });
  const list = await run('reload-config') as { hosts: { config: { id: string } }[] };
  assert.deepEqual(list.hosts.map(row => row.config.id), ['isolated']);
  assert.deepEqual(await run('list'), list);
  const params = [{ id: 'isolated', agentKind: 'codex' }];
  await run('probe-agent', params);
  assert.equal(executions.length, 1);
  const replies: (() => boolean)[] = [];
  const callerWithReply = { ...ctx, registerReplyCheck: (guard: () => boolean) => replies.push(guard) };
  held = true;
  await assert.rejects(run('uninstall-agent', params), /profile held/);
  assert.equal(executions.length, 1);
  held = false;
  assert.deepEqual(await run('uninstall-agent', params, callerWithReply), { ok: true });
  held = true;
  assert.equal(replies.length, 1);
  assert.equal(replies[0](), true);
  held = false;
  await run('run-agent-one-shot', [{ ...params[0], agentKind: 'claude-code', prompt: 'fixture' }]);
  assert.equal(executions.filter(label => label === 'claude-code one-shot').length, 1);
  assert.deepEqual(await run('cc-mgr-force-upgrade', [{ hostId: 'isolated', agent: 'cc' }]), { ok: true, daemonReady: true });
  assert.equal(executions.filter(label => label === 'cc-manager-upload').length, 1);
  const completed = [...executions];
  for (const name of ['uninstall-agent', 'run-agent-one-shot', 'cc-mgr-force-upgrade']) {
    await assert.rejects(run(name, [{ ...params[0], hostId: 'isolated', prompt: 'fixture' }], { ...ctx, owner: { ...owner, ownerGeneration: 0 } }));
  }
  pause = true;
  const abort = new AbortController();
  const late = run('probe-agent', params, { ...ctx, signal: abort.signal });
  await before.promise;
  abort.abort();
  resume.resolve();
  await assert.rejects(late);
  occupancy.release();
  await assert.rejects(run('cc-mgr-list-pending-upgrades'));
  assert.deepEqual(executions, completed);
});
