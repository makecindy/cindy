import { createCodexRestarts } from '../ssh/codex-restarts.ts';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { resolveHostRegion } from '../profile-path.mjs';
import { captureSshKeySelection, createSshKeyOperations } from '../../../desktop/src/main/remote-ssh/sshKeyOperationsCore.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { MANAGED_CONFIG_MARKER, readSshConfigDetailed } from '@cindy/maker-remote-ssh';
import { assembleSshDirectoryOperations } from './ssh-directory-operations-stage5.ts';
import { updateSshAccessRecord } from '../../../desktop/src/main/ssh-access/sshAccessRecord.ts';
import { createSshAccessController } from '../../../desktop/src/main/ssh-access/sshAccessController.ts';
import { emptySshDeviceTarget, updateSshDeviceAccessRecord } from '../../../desktop/src/main/ssh-access/sshDeviceAccessRecord.ts';
import { readAuthorizedKeys, writeAuthorizedKeys, authorizedKeysTarget } from '../../../desktop/src/main/ssh-access/authorizedKeysFile.ts';
import { createSessionTerminator } from '../../../desktop/src/main/ssh-access/sessionTerminator.ts';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ssh-directory-actions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const homeDir = await fs.realpath(dir);
  const profileDir = path.join(homeDir, 'profile');
  const ssh = path.join(homeDir, '.ssh');
  await Promise.all([profileDir, ssh, path.join(homeDir, '.cindy', '.locks')].map(p => mkdir(p, { recursive: true })));
  const file = path.join(ssh, 'cindy.conf');
  const configuration = MANAGED_CONFIG_MARKER + '\nHost fixture\n    HostName fixture.invalid\n    User someuser\n';
  await writeFile(file, configuration);
  const config = path.join(ssh, 'config');
  await writeFile(config, 'Include cindy.conf\n');
  const parsed = await readSshConfigDetailed(config, { managedConfigPath: file });
  const state = { current: true, target: true, references: false, granted: '/project', connects: 0, exec: 0, reloads: 0 };
  const check = () => assert.ok(state.current, 'retired');
  const original = { id: 'fixture', getStatus: () => 'ready', config: parsed.hosts[0],
    captureReadyHostKey: async () => ({ fingerprint: 'fixture', assertCurrent() { assert.ok(state.target, 'connection retired'); } }),
    async exec(_, options) {
      options.beforeDispatch?.();
      state.exec++;
      return { stdout: 'dir /project\n', stderr: '', exitCode: 0 };
    } };
  const document = { source: 'local', current: () => state.current };
  const ports = {
    directory: { homeDir, profileDir, accountInfo: () => ({ homedir: homeDir }), captureWriteAdmission: () => check,
      captureLaunchFence: () => ({ profileDirs: [profileDir], assertCurrent: check }) },
    pool: { get: id => id === 'fixture' ? original : undefined, captureActionTarget: async () => check,
      connect() { state.connects++; throw Error('unexpected dial'); } },
    noSessionReferences() { assert.equal(state.references, false, 'session added'); },
    async refreshAfterEdit() { state.reloads++; return { config: original.config }; },
    authorizedDirectory: (_, id, value) => id === original.id && value === state.granted,
    git: { findProjects: async () => ['/project', '/other'].map(workingDir => ({ remoteHostId: 'fixture', workingDir })), isCurrentOwner: () => state.current },
    accessController: () => null, accessTarget: () => null,
    loadModel: async () => async () => ({ ok: true, text: 'draft branch' }),
  };
  const capture = assembleSshDirectoryOperations(ports, { profile: profileDir, assertCurrent: check });
  return { api: capture(document, new AbortController().signal), capture, ports, original, document, state, ssh, file, configuration };
}

test('session references discovered inside the OS directory lock prevent all three config mutations', async t => {
  for (const operation of ['add', 'update', 'remove']) {
    const f = await fixture(t);
    const root = path.join(f.ssh, 'config');
    const before = await readFile(root, 'utf8');
    const capture = f.ports.directory.captureLaunchFence;
    f.ports.directory.captureLaunchFence = (...args) => { f.state.references = true; return capture(...args); };
    const id = operation === 'add' ? 'new-alias' : 'fixture';
    await assert.rejects(f.api[operation]({ id, hostname: 'edited.invalid', user: 'someuser' }), /session added/);
    assert.equal(await readFile(f.file, 'utf8'), f.configuration);
    assert.equal(await readFile(root, 'utf8'), before);
    assert.equal(f.state.reloads, 0);
    f.state.references = false;
    f.ports.directory.captureLaunchFence = capture;
    await f.api[operation]({ id, hostname: 'edited.invalid', user: 'someuser' });
    assert.notEqual(await readFile(f.file, 'utf8'), f.configuration);
    assert.equal(f.state.reloads, 1);
  }
});

function sameFile(a, b) {
  return process.platform === 'win32'
    ? path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase()
    : String(a) === String(b);
}

test('a different managed configuration published after the initial disk read wins for add, update and remove', async t => {
  for (const operation of ['add', 'update', 'remove']) {
    const f = await fixture(t);
    const read = fs.readFile.bind(fs);
    const changed = f.configuration.replace('fixture.invalid', 'replacement.invalid');
    let replaced = false;
    const mock = t.mock.method(fs, 'readFile', async (dest, ...args) => {
      const value = await read(dest, ...args);
      if (!replaced && sameFile(dest, f.file)) {
        replaced = true;
        await writeFile(f.file, changed);
      }
      return value;
    });
    try {
      const id = operation === 'add' ? 'new-alias' : 'fixture';
      await assert.rejects(f.api[operation]({ id, hostname: 'edited.invalid', user: 'someuser' }), /PRECONDITION_FAILED|SSH_CONFIG_CONCURRENT_MODIFICATION/);
      assert.equal(replaced, true);
      assert.equal(await read(f.file, 'utf8'), changed);
      assert.equal(f.state.reloads, 0);
    } finally { mock.mock.restore(); }
  }
});

test('stale ready connection, redirected path and offline host disclose no directory; none initiates a connection', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.api.pathRead('stat', 'fixture', '/project'), { kind: 'dir', resolvedPath: '/project' });
  f.original.exec = async () => ({ stdout: 'dir /elsewhere\n', stderr: '', exitCode: 0 });
  await assert.rejects(f.api.pathRead('stat', 'fixture', '/project'), /PERMISSION_DENIED/);
  f.original.exec = async () => {
    f.state.target = false;
    return { stdout: 'dir /project\n', stderr: '', exitCode: 0 };
  };
  await assert.rejects(f.api.pathRead('stat', 'fixture', '/project'), /connection retired/);
  f.original.getStatus = () => 'disconnected';
  await assert.rejects(f.api.pathRead('list', 'fixture', '/project'), /SSH_NOT_CONNECTED/);
  assert.equal(await f.api.draftGit({ remoteHostId: 'fixture', workingDir: '/project' }), null);
  assert.equal(f.state.connects, 0);
});

test('directory creation stays inside the selected inode even if the listed child is replaced by a link', {
  skip: process.platform === 'win32' && 'requires a POSIX fixture for the remote filesystem',
}, async t => {
  const f = await fixture(t);
  const selected = path.join(f.ssh, 'selected');
  const outside = path.join(f.ssh, 'outside');
  const child = path.join(selected, 'child');
  await Promise.all([mkdir(child, { recursive: true }), mkdir(outside)]);
  const inode = await fs.stat(selected, { bigint: true });
  f.ports.selectedRoot = () => ({ root: selected, dev: String(inode.dev), ino: String(inode.ino) });
  let dispatches = 0, loseReceipt = false;
  f.original.exec = async (command, options) => {
    options.beforeDispatch();
    dispatches++;
    try { await promisify(execFile)('/bin/sh', ['-c', command]); }
    catch { return { exitCode: 1 }; }
    if (loseReceipt) { loseReceipt = false; throw Error('receipt lost'); }
    return { exitCode: 0 };
  };
  const created = path.join(child, 'local');
  assert.deepEqual(await f.api.mkdir('fixture', created), { resolvedPath: created });
  assert.equal((await fs.stat(created)).isDirectory(), true);
  loseReceipt = true;
  const recovered = path.join(child, 'recovered');
  assert.deepEqual(await f.api.mkdir('fixture', recovered), { resolvedPath: recovered });
  assert.equal((await fs.stat(recovered)).isDirectory(), true);
  await fs.rename(child, child + '-original');
  await fs.symlink(outside, child);
  await assert.rejects(f.api.mkdir('fixture', path.join(child, 'escape')), /SSH_EXEC_FAILED/);
  assert.deepEqual(await fs.readdir(outside), []);
  await fs.rename(selected, selected + '-original');
  await mkdir(selected);
  await assert.rejects(f.api.mkdir('fixture', path.join(selected, 'other')), /SSH_EXEC_FAILED/);
  assert.deepEqual(await fs.readdir(selected), []);
  await assert.rejects(f.api.mkdir('fixture', path.join(outside, 'other')), /PERMISSION_DENIED/);
  assert.equal(dispatches, 5);
});

test('draft and model output belong to one document until delivery', async t => {
  const f = await fixture(t);
  const draft = { remoteHostId: 'fixture', workingDir: '/project' };
  assert.equal(await f.api.draftGit({ ...draft, workingDir: '/other' }), null);
  assert.equal(f.state.exec, 0);
  let gitCalls = 0;
  f.original.exec = async () => { gitCalls++; return { stdout: 'branch:fixture\n' }; };
  assert.equal((await f.api.draftGit(draft)).branch, 'fixture');
  assert.equal(gitCalls, 1);
  f.original.exec = async () => { f.state.current = false; return { stdout: 'branch:old\n' }; };
  assert.equal(await f.api.draftGit(draft), null);
  f.state.current = true;
  assert.throws(() => f.capture({ ...f.document, source: 'device' }, new AbortController().signal), /PERMISSION_DENIED/);
  assert.equal((await f.api.generateName({ taskText: 'fixture' })).name, 'draft-branch');
  let calls = 0;
  f.ports.loadModel = async () => async () => { calls++; f.state.current = false; return { ok: true, text: 'old' }; };
  await assert.rejects(f.api.generateName({ taskText: 'fixture' }), /PERMISSION_DENIED|retired/);
  assert.equal(calls, 1);
});

test('revocation while staging a local access record or derived authorization file leaves its original bytes intact', async t => {
  const f = await fixture(t);
  for (const [name, update] of Object.entries({target: updateSshAccessRecord, controller: updateSshDeviceAccessRecord})) {
    const file = path.join(f.ssh, name + '.json');
    let active = true;
    const check = () => assert.ok(active, 'retired');
    const write = fs.writeFile.bind(fs);
    const mock = t.mock.method(fs, 'writeFile', async (dest, ...args) => {
      await write(dest, ...args);
      if (String(dest).startsWith(file + '.') && String(dest).endsWith('.tmp')) active = false;
    });
    try {
      await assert.rejects(update(file, value => value, check), /retired/);
      await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    } finally { mock.mock.restore(); }
    active = true;
    await update(file, value => value, check);
    assert.equal(typeof JSON.parse(await readFile(file, 'utf8')), 'object');
  }
  const target = authorizedKeysTarget(path.dirname(f.ssh), 'user');
  const snapshot = await readAuthorizedKeys(target, 'fixture');
  let active = true;
  const chmod = fs.chmod.bind(fs);
  t.mock.method(fs, 'chmod', async (...args) => { await chmod(...args); active = false; });
  await assert.rejects(writeAuthorizedKeys(snapshot, '# fixture\n', () => assert.ok(active, 'retired')), /retired/);
  await assert.rejects(fs.stat(target.filePath), { code: 'ENOENT' });
});

test('restore on the original controller cannot alter either account after a switch before record publication', async t => {
  const f = await fixture(t);
  let owner = 'first';
  let invocations = 0;
  const fileFor = id => path.join(f.ssh, id + '.json');
  const initial = JSON.stringify({ version: 1, keyDeviceId: null,
    targets: { desktop: { ...emptySshDeviceTarget(1), userDeleted: true } } });
  for (const id of ['first', 'second']) await writeFile(fileFor(id), initial);
  const controller = createSshAccessController({
    ownerScope: () => owner, recordPath: () => fileFor(owner), keyDir: () => null,
    invoke: async () => { invocations++; throw Error('unexpected refresh'); },
    tunnels: { ensure: async () => 0, port: () => null, retain() {} },
    log: { warn() {}, info() {} },
  });
  f.ports.accessController = () => controller;
  controller.activate();
  try {
    const [item] = await f.api.deviceHosts({ operation: 'read' });
    assert.equal(item.state, 'user-deleted');
    const write = fs.writeFile.bind(fs);
    t.mock.method(fs, 'writeFile', async (dest, ...args) => {
      await write(dest, ...args);
      if (String(dest).startsWith(fileFor('first') + '.') && String(dest).endsWith('.tmp')) owner = 'second';
    });
    await assert.rejects(f.api.deviceHosts({ operation: 'restore', deviceId: 'desktop' }));
    assert.equal(owner, 'second');
    for (const id of ['first', 'second']) assert.equal(await readFile(fileFor(id), 'utf8'), initial);
    assert.equal(invocations, 0);
  } finally { controller.deactivate(); }
});

test('committed Host restore settles cached state and schedules refresh when the calling document closes, unless admission revokes', async t => {
  for (const mode of ['document-closed', 'admission-revoked']) {
    const f = await fixture(t);
    const file = path.join(f.ssh, 'first.json');
    const initial = JSON.stringify({ version: 1, keyDeviceId: null,
      targets: { desktop: { ...emptySshDeviceTarget(1), userDeleted: true } } });
    await writeFile(file, initial);
    let refreshProbes = 0;
    let changes = 0;
    const controller = createSshAccessController({
      ownerScope: () => 'first', recordPath: () => file, keyDir: () => null,
      selfDeviceId: () => 'self-device',
      peer: () => ({ desktop: true, name: 'Desktop' }),
      controlDisabled: () => { refreshProbes++; return true; },
      invoke: async () => { throw Error('unexpected invoke'); },
      tunnels: { ensure: async () => 0, port: () => null, retain() {} },
      onChanged: () => { changes++; },
      log: { warn() {}, info() {} },
    });
    f.ports.accessController = () => controller;
    controller.activate();
    const abort = new AbortController();
    let docAlive = true;
    const api = f.capture({ source: 'local', current: () => docAlive }, abort.signal);
    const rename = fs.rename.bind(fs);
    let triggered = false;
    const mock = t.mock.method(fs, 'rename', async (src, dest) => {
      await rename(src, dest);
      if (!triggered && sameFile(dest, file)) {
        triggered = true;
        if (mode === 'document-closed') {
          docAlive = false;
          abort.abort();
        } else {
          f.state.current = false;
        }
      }
    });
    try {
      const [before] = await f.api.deviceHosts({ operation: 'read' });
      assert.equal(before.state, 'user-deleted');
      await assert.rejects(api.deviceHosts({ operation: 'restore', deviceId: 'desktop' }));
      assert.equal(triggered, true);
      await controller.idle();
      if (mode === 'document-closed') {
        const [after] = await f.api.deviceHosts({ operation: 'read' });
        assert.notEqual(after.state, 'user-deleted');
        assert.ok(changes >= 1);
        assert.equal(refreshProbes, 1);
      } else {
        assert.equal(refreshProbes, 0);
      }
    } finally {
      mock.mock.restore();
      controller.deactivate();
    }
  }
});

test('committed Host update and remove finish disconnect and preference cleanup even if the caller closes mid-flight', async t => {
  for (const operation of ['update', 'remove']) {
    const f = await fixture(t);
    const controller = new AbortController();
    let docAlive = true;
    const doc = { source: 'local', current: () => docAlive };
    const api = f.capture(doc, controller.signal);
    const rename = fs.rename.bind(fs);
    let closedAfterRename = false;
    const mock = t.mock.method(fs, 'rename', async (src, dest) => {
      await rename(src, dest);
      if (!closedAfterRename && sameFile(dest, f.file)) {
        closedAfterRename = true;
        docAlive = false;
        controller.abort();
      }
    });
    try {
      await assert.rejects(
        api[operation]({ id: 'fixture', hostname: 'edited.invalid', user: 'someuser' }),
        /AbortError|PERMISSION_DENIED/,
      );
      assert.equal(closedAfterRename, true);
      assert.equal(f.state.reloads, 1);
      assert.notEqual(await readFile(f.file, 'utf8'), f.configuration);
    } finally {
      mock.mock.restore();
    }
  }

  const f = await fixture(t);
  f.ports.refreshAfterEdit = async () => { f.state.reloads++; throw Error('refresh failed'); };
  await assert.rejects(
    f.api.update({ id: 'fixture', hostname: 'edited.invalid', user: 'someuser' }),
    /SSH_CONFIG_RELOAD_REQUIRED/,
  );
  assert.equal(f.state.reloads, 1);

  const g = await fixture(t);
  const rootConfig = path.join(g.ssh, 'config');
  await writeFile(rootConfig, '');
  const controller = new AbortController();
  let docAlive = true;
  const doc = { source: 'local', current: () => docAlive };
  const api = g.capture(doc, controller.signal);
  const rename = fs.rename.bind(fs);
  let closedAfterManaged = false;
  const mock = t.mock.method(fs, 'rename', async (src, dest) => {
    await rename(src, dest);
    if (!closedAfterManaged && sameFile(dest, g.file)) {
      closedAfterManaged = true;
      docAlive = false;
      controller.abort();
    }
  });
  try {
    await assert.rejects(
      api.add({ id: 'new-rolled-back', hostname: 'new.invalid', user: 'someuser' }),
      /AbortError|PERMISSION_DENIED/,
    );
    assert.equal(closedAfterManaged, true);
    assert.equal(await readFile(g.file, 'utf8'), g.configuration);
    assert.equal(await readFile(rootConfig, 'utf8'), '');
    assert.equal(g.state.reloads, 0);
  } finally {
    mock.mock.restore();
  }
});

test('revocation during the last session enumeration or grace period stops the next signal', async () => {
  for (const retireAt of [2, 3, 4]) {
    let polls = 0;
    const sent = [];
    const terminator = createSessionTerminator({
      platform: 'darwin', uid: 501, user: 'fixture', selfPid: 90,
      listProcesses: async () => { polls++; return [{ pid: 41, ppid: 40, uid: 501, command: 'sshd: fixture@pts/0' }]; },
      kill: (_, signal) => { sent.push(signal); }, wait: async () => {},
    });
    const result = terminator.terminateAll(() => assert.ok(polls < retireAt, 'retired'));
    if (retireAt < 4) await assert.rejects(result, /retired/);
    else assert.equal((await result).terminated, 1);
    assert.deepEqual(sent, ['SIGTERM', 'SIGKILL'].slice(0, retireAt - 2));
  }
});

function authFixture(f, scenario) {
  const sent = [];
  const attempts = [];
  let changedSource = false;
  const oldHost = f.original;
  const replacement = { ...oldHost, async exec() { sent.push('foreign'); throw Error('wrong instance'); } };
  oldHost.exec = async (op, options) => {
    attempts.push(op);
    if (op === 'publish') {
      if (scenario === 'revoked') f.state.current = false;
      if (scenario === 'source-changed') changedSource = true;
    }
    options?.beforeDispatch?.();
    if (op === 'publish' && scenario === 'retired-before-input') f.state.current = false;
    options?.beforeInput?.();
    sent.push(op);
    if (op === 'inspect' && scenario === 'close-before-delivery') f.state.current = false;
    if (op === 'publish' && scenario.startsWith('lost')) {
      if (scenario === 'lost-replaced') f.ports.pool.get = () => replacement;
      throw Error('receipt unavailable');
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  f.ports.codexAuth = {
    async select(current) {
      current();
      return { current() { assert.equal(changedSource, false, 'source changed'); },
        async publish(host) { await host.exec('publish'); } };
    },
    async inspect(host) {
      await host.exec('inspect');
      return { remoteExists: true, remoteMtime: null };
    },
    async restart(host) {
      await host.exec('restart');
      return scenario === 'restart-failed' ? { ok: false, reason: 'pkill_failed', detail: 'private diagnostic' } : { ok: true };
    },
  };
  return { sent, attempts };
}

test('SSH login uses only the admitted connection and separates publication from daemon refresh', async t => {
  for (const scenario of ['healthy', 'restart-failed', 'lost-original', 'lost-replaced', 'retired-before-input', 'revoked', 'source-changed']) {
    const f = await fixture(t);
    const { sent, attempts } = authFixture(f, scenario);
    const result = f.api.syncCodexAuth(f.original.id);
    if (scenario === 'healthy' || scenario === 'restart-failed') {
      assert.deepEqual(await result, { ok: true, daemonRestart: scenario === 'healthy' ? { ok: true } : { ok: false, reason: 'pkill_failed' } });
      assert.deepEqual(sent, ['publish', 'restart']);
    } else if (scenario === 'retired-before-input') {
      await assert.rejects(result, /RESULT_UNKNOWN/);
      assert.deepEqual(sent, []);
    } else if (scenario.startsWith('lost')) {
      await assert.rejects(result, /RESULT_UNKNOWN/);
      assert.deepEqual(sent, scenario === 'lost-original' ? ['publish', 'inspect'] : ['publish']);
    } else {
      await assert.rejects(result, scenario === 'revoked' ? /PERMISSION_DENIED/ : /source changed/);
      assert.deepEqual(sent, []);
      assert.deepEqual(attempts, ['publish']);
    }
    assert.equal(f.state.connects, 0);
  }
});

test('SSH login status delivers only metadata to the original local document', async t => {
  const f = await fixture(t);
  const { sent } = authFixture(f, 'healthy');
  assert.deepEqual(await f.api.checkCodexAuth(f.original.id), { localExists: true, remoteExists: true, remoteMtime: null });
  assert.deepEqual(sent, ['inspect']);
  assert.throws(() => f.capture({ source: 'device', current: () => true }, new AbortController().signal), /PERMISSION_DENIED/);
  f.ports.codexAuth.inspect = async () => { throw Error('private transport diagnostic'); };
  await assert.rejects(f.api.checkCodexAuth(f.original.id), error => error.code === 'SSH_EXEC_FAILED' && !error.message.includes('private'));
  authFixture(f, 'close-before-delivery');
  await assert.rejects(f.api.checkCodexAuth(f.original.id), /PERMISSION_DENIED|retired/);
});

test('the closed SSH key executor retains the original document, file pair, agent and profile lease', async t => {
  const f = await fixture(t);
  const priv = path.join(f.ssh, 'fixture');
  const pub = priv + '.pub';
  let loads = 0, generates = 0, agent = 0;
  let beforeLoad = () => {};
  const generate = async () => {
    generates++;
    await writeFile(priv, 'inert fixture');
    await writeFile(pub, 'ssh-ed25519 AAAA sample');
    return { privateKeyPath: priv, pubkeyPath: pub, pubkeyContent: 'ssh-ed25519 AAAA sample', fingerprintSha256: null };
  };
  f.ports.localKeys = createSshKeyOperations({
    directory: f.ssh, captureAgent() { const initial = agent; return () => assert.equal(agent, initial, 'agent changed'); },
    async generate(_, admit) { admit(); return generate(); },
    async load(_, admit) { beforeLoad(); admit(); loads++; return { success: true, failureReason: null, errorHint: null, stderr: '' }; },
    async list(options) { options.selected(captureSshKeySelection(f.ssh, pub)); return []; },
  });
  const generated = await f.api.generateKey({ name: 'fixture' });
  assert.equal(generated.agentLoaded, true);
  await f.api.listLocalKeys();
  assert.equal((await f.api.readPubkey(pub)).content, 'ssh-ed25519 AAAA sample');
  assert.match(f.api.buildInstallCommand('fixture', pub).command, /ssh-copy-id/);
  assert.equal(f.state.exec, 0);
  const other = f.capture({ ...f.document }, new AbortController().signal);
  await assert.rejects(other.readPubkey(pub), /PRECONDITION_FAILED/);
  await fs.rename(pub, pub + '.old');
  await writeFile(pub, 'ssh-ed25519 BBBB sample');
  await assert.rejects(f.api.readPubkey(pub), /PRECONDITION_FAILED/);
  await f.api.listLocalKeys();
  agent++;
  await assert.rejects(f.api.addKeyToAgent({ privateKeyPath: priv }), /agent changed/);
  await f.api.listLocalKeys();
  beforeLoad = () => { f.state.current = false; };
  await assert.rejects(f.api.addKeyToAgent({ privateKeyPath: priv }), /PERMISSION_DENIED/);
  assert.deepEqual([generates, loads, f.state.connects], [1, 1, 0]);
});

test('worktree names keep the original document and lease across dispatch and delivery', async t => {
  const f = await fixture(t);
  const root = f.ports.directory.homeDir;
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  await mkdir(profile, { recursive: true });
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = root;
  let held = false;
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource: f.ports.directory.profileDir, assertCurrent() {},
    async verifyRetirement(profile) {
      return { profile, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => held);
  try {
    const lease = occupancy.admission;
    assert.ok(lease);
    f.ports.directory.profileDir = profile;
    f.ports.directory.captureWriteAdmission = () => lease.assertCurrent;
    async function request(change, point = 'result', admission = lease) {
      const caller = new AbortController();
      let owner = 'A', generation = 1, live = true, calls = 0;
      const changeState = () => {
        if (change === 'hold') held = true;
        if (change === 'owner') owner = 'B';
        if (change === 'generation') generation++;
        if (change === 'document') live = false;
        if (change === 'abort') caller.abort();
        if (change === 'release') occupancy.release();
      };
      f.ports.loadModel = async () => {
        if (point === 'load') changeState();
        return async () => {
          calls++;
          if (point === 'result') changeState();
          return { ok: true, text: 'update handbook' };
        };
      };
      const document = { source: 'local', current: () => owner === 'A' && generation === 1 && live };
      const api = assembleSshDirectoryOperations(f.ports, admission)(document, caller.signal);
      try {
        const response = api.generateName({ taskText: 'update handbook' });
        if (change === 'hold' && point === 'result' && admission === lease) {
          assert.deepEqual(await response, { name: 'update-handbook' });
        } else {
          await assert.rejects(response, /WRITER_STILL_RUNNING|PERMISSION_DENIED|AbortError|HANDOVER_UNVERIFIED/);
        }
        assert.equal(calls, point === 'load' ? 0 : 1);
      } finally { held = false; }
    }
    await request('hold', 'load');
    await request('hold');
    await request('hold', 'result', { profile, assertCurrent: lease.assertCurrent });
    for (const change of ['owner', 'generation', 'document', 'abort', 'release']) await request(change);
  } finally {
    occupancy.release();
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
  }
});

test('removing a managed SSH alias invalidates its deferred Codex restart before reuse', async t => {
  const f = await fixture(t);
  const { profileDir, homeDir } = f.ports.directory;
  const login = createCodexRestarts(profileDir, homeDir, () => 'fixture-account');
  login.save(f.original, 'fixture-target', 'a'.repeat(64), () => {});
  assert.ok(login.read('fixture'));
  await f.api.remove({ id: 'fixture' });
  assert.equal(login.read('fixture'), null);
});
