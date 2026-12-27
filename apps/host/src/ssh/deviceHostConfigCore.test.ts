import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDeviceHostConfigCore } from './deviceHostConfigCore.js';
import { createDeviceTunnelAuthorityCore } from './deviceTunnelAuthorityCore.js';
import { sshDirectoryPaths } from './directory-write-lease.js';

async function directory(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'device-host-config-')));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const profile = join(root, 'synthetic');
  fs.mkdirSync(profile);
  fs.mkdirSync(join(root, '.ssh'));
  const files = sshDirectoryPaths(profile, root);
  const refs = new Set<string>();
  const pins: string[] = [];
  const state = { current: true, afterPin() {} };
  const check = () => assert.ok(state.current, 'revoked');
  const api = createDeviceHostConfigCore(profile, root, {
    current: check,
    referenced: id => refs.has(id),
    warn: message => assert.fail(message),
    async pin(alias, _, guard) {
      guard();
      pins.push(alias);
      state.afterPin();
      guard();
    },
  });
  const spec = {
    alias: 'cindy-old', displayName: 'Old', previousDisplayName: null,
    hostname: '127.0.0.1', port: 42700, user: 'test', identityFile: join(profile, 'identity'),
    hostKeyAlias: 'cindy-device-fixture', userKnownHostsFile: '~/.ssh/cindy_known_hosts', hostKeyFingerprint: 'fixture',
  };
  const next = { ...spec, alias: 'cindy-new', displayName: 'New' };
  assert.equal(await api.upsertHost(spec, { expectPresent: false }, check), 'created');
  const before = fs.readFileSync(files.managedConfig);
  const rename = () => api.renameHost(spec.alias, next, check);
  return { root, api, spec, next, files, refs, pins, check, state, rename, before };
}

test('managed device rename preserves the pinned alias and transfers only its preferences', async t => {
  const f = await directory(t);
  const prefs = { displayName: 'Synthetic' };
  fs.writeFileSync(f.files.preferences, JSON.stringify({ [f.spec.alias]: prefs, other: prefs }));
  assert.equal(await f.rename(), 'renamed');
  const view = await f.api.hostAliases();
  assert.equal(view.get(f.next.alias), f.spec.hostKeyAlias);
  assert.equal(view.has(f.spec.alias), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.files.preferences, 'utf8')), { [f.next.alias]: prefs, other: prefs });
});

for (const side of ['source', 'destination'] as const) {
  test('an existing session protects the ' + side + ' alias', async t => {
    const f = await directory(t);
    f.refs.add(side === 'source' ? f.spec.alias : f.next.alias);
    assert.equal(await f.rename(), 'in-use');
    assert.deepEqual(fs.readFileSync(f.files.managedConfig), f.before);
    assert.equal(f.pins.length, 1);
  });
}

for (const loss of ['reference', 'authority', 'directory'] as const) {
  test('device rename rechecks ' + loss + ' after pinning', async t => {
    const f = await directory(t);
    f.state.afterPin = () => {
      if (loss === 'reference') f.refs.add(f.spec.alias);
      if (loss === 'authority') f.state.current = false;
      if (loss === 'directory') fs.appendFileSync(f.files.userConfig, '\nHost cindy-new\n  HostName 127.0.0.1\n');
    };
    await assert.rejects(f.rename());
    assert.deepEqual(fs.readFileSync(f.files.managedConfig), f.before);
  });
}

test('foreign identity, user config and destination preferences are never overwritten', async t => {
  const f = await directory(t);
  fs.writeFileSync(f.spec.identityFile, 'synthetic');
  assert.equal(await f.api.upsertHost({ ...f.spec, identityFile: join(f.root, 'other') },
    { expectPresent: true }, f.check), 'alias-taken');
  fs.writeFileSync(f.files.preferences, JSON.stringify({ [f.next.alias]: { displayName: 'other' } }));
  assert.equal(await f.rename(), 'alias-taken');
  fs.appendFileSync(f.files.userConfig, '\nHost cindy-new\n  HostName 127.0.0.1\n');
  assert.equal(await f.api.upsertHost(f.next, { expectPresent: false }, f.check), 'alias-taken');
  assert.deepEqual(fs.readFileSync(f.files.managedConfig), f.before);
});

test('tunnel opened under a revoked peer generation cannot be reused after reauthorization', async () => {
  let epoch = 1;
  let port = 0;
  const authority = createDeviceTunnelAuthorityCore(() => {
    const expected = epoch;
    return () => assert.equal(epoch, expected);
  });
  let closed = 0;
  const tunnels = authority.bind({
    async ensure() { return port ||= 42100 + closed; },
    retain(keep) { if (port && !keep('peer', port)) { closed++; port = 0; } },
    port() { return port || null; },
  });
  assert.equal(await tunnels.ensure('peer', null), 42100);
  authority.check('peer');
  epoch++;
  assert.throws(() => authority.check('peer'));
  assert.equal(tunnels.port('peer'), null);
  assert.equal(await tunnels.ensure('peer', null), 42101);
  assert.equal(closed, 1);
  tunnels.retain(() => false);
  assert.throws(() => authority.check('peer'));
});

test('a late tunnel bind is disposed before its port can be returned', async () => {
  let valid = true;
  const authority = createDeviceTunnelAuthorityCore(() => () => assert.ok(valid));
  const bound = Promise.withResolvers<number>();
  let closed = false;
  const tunnels = authority.bind({
    ensure: () => bound.promise,
    retain(keep) { closed = !keep('peer', 42100); },
    port: () => null,
  });
  const work = tunnels.ensure('peer', null);
  valid = false;
  bound.resolve(42100);
  await assert.rejects(work);
  assert.ok(closed);
  assert.throws(() => authority.check('peer'));
});

test('display name persistence logs failure stage and allowlisted code without raw error text', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'device-host-config-warn-')));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const profile = join(root, 'synthetic');
  fs.mkdirSync(profile);
  fs.mkdirSync(join(root, '.ssh'));
  const files = sshDirectoryPaths(profile, root);
  const warnings: string[] = [];
  const check = () => {};
  const api = createDeviceHostConfigCore(profile, root, {
    current: check,
    referenced: () => false,
    warn: message => warnings.push(message),
    async pin(_alias, _fingerprint, guard) { guard(); },
  });
  const baseSpec = {
    alias: 'cindy-studio', displayName: 'Studio', previousDisplayName: null,
    hostname: '127.0.0.1', port: 42701, user: 'test', identityFile: join(profile, 'identity'),
    hostKeyAlias: 'cindy-device-studio', userKnownHostsFile: '~/.ssh/cindy_known_hosts', hostKeyFingerprint: 'fixture',
  };
  const secret = 'prefs-secret-sentinel';
  const originalOpenSync = fs.openSync;
  const originalRenameSync = fs.renameSync;

  const openMock = t.mock.method(fs, 'openSync', (target: fs.PathLike, ...rest: [fs.OpenMode, fs.Mode?]) => {
    if (String(target) === files.preferences) {
      throw Object.assign(new Error(secret), { code: 'EACCES' });
    }
    return originalOpenSync.call(fs, target, ...rest);
  });
  assert.equal(await api.upsertHost(baseSpec, { expectPresent: false }, check), 'created');
  openMock.mock.restore();
  assert.deepEqual(warnings, ['device SSH host name was not saved (stage=read, code=EACCES)']);

  warnings.length = 0;
  fs.writeFileSync(files.preferences, `{"bad": "${secret}"`);
  assert.equal(await api.upsertHost(baseSpec, { expectPresent: true }, check), 'unchanged');
  assert.deepEqual(warnings, ['device SSH host name was not saved (stage=read, code=INVALID_JSON)']);

  warnings.length = 0;
  fs.rmSync(files.preferences, { force: true });
  let commitError = Object.assign(new Error(secret), { code: 'ENOSPC' });
  const renameMock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === files.preferences) throw commitError;
    return originalRenameSync.call(fs, from, to);
  });
  assert.equal(await api.upsertHost(baseSpec, { expectPresent: true }, check), 'unchanged');
  assert.deepEqual(warnings, ['device SSH host name was not saved (stage=commit, code=ENOSPC)']);

  warnings.length = 0;
  commitError = Object.assign(new Error(secret), { code: 'UNLISTED_SECRET_CODE' });
  assert.equal(await api.upsertHost(baseSpec, { expectPresent: true }, check), 'unchanged');
  renameMock.mock.restore();
  assert.deepEqual(warnings, ['device SSH host name was not saved (stage=commit, code=UNKNOWN)']);

  for (const warning of warnings) {
    assert.equal(warning.includes(secret), false);
    assert.equal(warning.includes('UNLISTED_SECRET_CODE'), false);
  }
});
