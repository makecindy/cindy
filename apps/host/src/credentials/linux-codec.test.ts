import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { createFakeLinuxDesktop } from '../test-support/linux-desktop-fixture.js';
import { AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { prepareExplicitLoginRecovery } from '../auth/unreadable-login-recovery.js';
import { LINUX_CREDENTIAL_MESSAGES } from './linux-desktop-codec.js';
import { linuxDesktopProcess } from './linux-desktop-process.js';
import { readLinuxKeyringSecret } from './linux-keyring.mjs';
import { deriveLinuxOsCryptKey, encryptOsCryptPayload } from './oscrypt.mjs';
import { createPreparedLinuxCredentialStore } from './store.mjs';

const KDE = { XDG_CURRENT_DESKTOP: 'KDE', KDE_SESSION_VERSION: '6', DISPLAY: ':0' };
const GNOME = { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', WAYLAND_DISPLAY: 'wayland-0' };
const SECRET = 'test-only-wallet-secret';
const SAVED = 'test-only-saved-sign-in';
const posix = { skip: process.platform === 'win32' };

const sealed = (value: string, secret = SECRET) => encryptOsCryptPayload(value, deriveLinuxOsCryptKey(secret));
const unavailable = (reason: keyof typeof LINUX_CREDENTIAL_MESSAGES) => (error: Error & { code?: string }) => {
  assert.equal(error.name, 'SafeStorageUnavailableError');
  assert.equal(error.code, 'CREDENTIAL_STORE_UNAVAILABLE');
  assert.equal(error.message, LINUX_CREDENTIAL_MESSAGES[reason]);
  return true;
};

function profile(t: TestContext, records: Record<string, string> = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-linux-codec-'));
  t.after(() => { fs.rmSync(userDataDir, { recursive: true, force: true }); });
  const dir = path.join(userDataDir, 'safe-storage');
  fs.mkdirSync(dir);
  for (const [name, value] of Object.entries(records)) fs.writeFileSync(path.join(dir, name + '.enc'), value);
  return { userDataDir, dir, files: () => Object.fromEntries(fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')])) };
}

function toolPath(t: TestContext, script?: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-secret-tool-'));
  const before = process.env.PATH;
  if (script !== undefined) fs.writeFileSync(path.join(directory, 'secret-tool'), '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
  process.env.PATH = directory;
  t.after(() => {
    process.env.PATH = before;
    fs.rmSync(directory, { recursive: true, force: true });
  });
}

test('a record kept from an earlier key change does not vouch for the sign-in next to it', posix, async t => {
  const desktop = createFakeLinuxDesktop(t, { secret: 'test-only-new-wallet' });
  const kept = sealed('test-only-channel');
  const place = profile(t, { 'a-channel': kept });
  fs.writeFileSync(path.join(place.dir, 'a-channel.enc.unreadable-20261201-fixture.bak'), kept);
  const open = () => createPreparedLinuxCredentialStore({ ...place, env: KDE, desktop: linuxDesktopProcess(desktop.binary) });
  (await open()).write('b-new', 'x');
  fs.unlinkSync(path.join(place.dir, 'b-new.enc'));
  fs.writeFileSync(path.join(place.dir, AUTH_SESSION_KEY + '.enc'), sealed(SAVED));
  const before = place.files();
  const store = await open();
  for (const attempt of [() => store.write(AUTH_SESSION_KEY, 'x'), () => store.write('a-channel', 'x'),
    () => store.write('absent', 'x'), () => store.encrypt('x')]) {
    assert.throws(attempt, { code: 'CREDENTIAL_STORE_UNDECRYPTABLE' });
  }
  assert.deepEqual(place.files(), before);
});

test('KDE sign-ins open through the desktop app, and what the Host saves opens in the desktop', posix, async t => {
  const desktop = createFakeLinuxDesktop(t);
  const place = profile(t, { session: sealed(SAVED) });
  const before = new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('cindy-credential-')));
  const store = await createPreparedLinuxCredentialStore({ ...place, env: { ...KDE, NODE_OPTIONS: '--no-warnings', CINDY_HOST_API: 'x' },
    desktop: linuxDesktopProcess(desktop.binary), readKey: () => assert.fail('KDE must not use secret-tool') });
  assert.equal(store.read('session'), SAVED);
  assert.equal(await store.readSnapshot('session'), SAVED);
  store.write('session', 'test-only-renewed');
  assert.equal(place.files()['session.enc'], sealed('test-only-renewed'));
  const launches = desktop.launches();
  assert.equal(launches.length, 4);
  for (const launch of launches) {
    assert.deepEqual(launch.args, ['--cindy-credential-helper', '--ozone-platform=headless', '--user-data-dir=' + launch.profile]);
    assert.equal(launch.env.NODE_OPTIONS, undefined);
    assert.equal(launch.env.CINDY_HOST_API, undefined);
    assert.equal(launch.env.KDE_SESSION_VERSION, '6');
    const visible = JSON.stringify(launch);
    for (const value of [SAVED, 'test-only-renewed', sealed(SAVED), sealed('test-only-renewed'), SECRET]) assert.ok(!visible.includes(value));
    assert.equal(before.has(path.basename(launch.profile)), false);
    assert.equal(fs.existsSync(launch.profile), false);
  }
});

test('a locked, missing, silent or hanging KDE wallet is reported and leaves saved sign-ins alone', { ...posix, timeout: 60_000 }, async t => {
  const place = profile(t, { session: sealed(SAVED) });
  const before = place.files();
  for (const [wallet, reason, helperLimitMs, helperMaxAnswer] of [
    [{ state: 'locked' }, 'kwallet'], [{ state: 'silent' }, 'kwallet'], [{ backend: 'basic_text' }, 'no-wallet'],
    [{ state: 'endless' }, 'kwallet', undefined, 1024 * 1024],
    [{ state: 'hang' }, 'kwallet', 1000],
  ] as const) {
    const desktop = createFakeLinuxDesktop(t, wallet);
    await assert.rejects(createPreparedLinuxCredentialStore({ ...place, env: KDE, desktop: linuxDesktopProcess(desktop.binary), helperLimitMs, helperMaxAnswer }),
      unavailable(reason));
    for (const launch of desktop.launches()) {
      assert.throws(() => process.kill(launch.pid, 0), { code: 'ESRCH' });
      assert.equal(fs.existsSync(launch.profile), false);
    }
  }
  const desktop = createFakeLinuxDesktop(t);
  const store = await createPreparedLinuxCredentialStore({ ...place, env: KDE, desktop: linuxDesktopProcess(desktop.binary), helperLimitMs: 3000 });
  desktop.change({ state: 'hang' });
  const asked = performance.now();
  assert.equal(store.readDetailed('session').status, 'io-error');
  assert.ok(performance.now() - asked < 45_000);
  assert.throws(() => process.kill(desktop.launches().at(-1)!.pid, 0), { code: 'ESRCH' });
  assert.deepEqual(place.files(), before);
});

test('a KDE wallet that locks or changes later never costs a saved sign-in', posix, async t => {
  const desktop = createFakeLinuxDesktop(t);
  const place = profile(t, { session: sealed(SAVED) });
  const before = place.files();
  const store = await createPreparedLinuxCredentialStore({ ...place, env: KDE, desktop: linuxDesktopProcess(desktop.binary) });
  for (const change of [{ state: 'locked' }, { state: 'open', backend: 'gnome_libsecret' }, { backend: 'basic_text' }] as const) {
    desktop.change(change);
    assert.equal(store.readDetailed('session').status, 'io-error');
    assert.equal(store.probe().ok, false);
    assert.throws(() => store.write('session', 'replacement'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' });
    assert.throws(() => store.write('other', 'new'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' });
    assert.throws(() => store.encrypt('new'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' });
    assert.deepEqual(place.files(), before);
  }
  desktop.change({ backend: 'kwallet6' });
  assert.equal(store.read('session'), SAVED);
});

test('a temporary folder that cannot be deleted changes neither what KDE answers nor why it did not', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  t.after(() => {
    for (const launch of desktop.launches()) {
      fs.chmodSync(path.join(launch.profile, 'kept'), 0o700);
      fs.rmSync(launch.profile, { recursive: true });
    }
  });
  const desktop = createFakeLinuxDesktop(t, { leavesFiles: true, state: 'locked' });
  const place = profile(t, { session: sealed(SAVED), channel: sealed('test-only-channel') });
  const before = place.files();
  const open = () => createPreparedLinuxCredentialStore({ ...place, env: KDE, desktop: linuxDesktopProcess(desktop.binary) });
  await assert.rejects(open(), unavailable('kwallet'));
  desktop.change({ state: 'open' });
  const store = await open();
  assert.equal(store.read('session'), SAVED);
  assert.equal(await store.readSnapshot('session'), SAVED);
  desktop.change({ state: 'locked' });
  assert.equal(store.readDetailed('channel').status, 'io-error');
  assert.deepEqual(place.files(), before);
  assert.deepEqual(desktop.launches().map(launch => fs.existsSync(launch.profile)), [true, true, true, true, true]);
});

test('a wallet with a different key replaces nothing until the user signs in again, and then keeps what it replaces', posix, async t => {
  const desktop = createFakeLinuxDesktop(t, { secret: 'test-only-new-wallet' });
  const place = profile(t, { [AUTH_SESSION_KEY]: sealed(SAVED), [AUTH_ACCOUNT_VAULT_KEY]: sealed('test-only-vault'), channel: sealed('test-only-channel') });
  const before = place.files();
  const store = await createPreparedLinuxCredentialStore({ ...place, env: KDE, desktop: linuxDesktopProcess(desktop.binary) });
  assert.equal(store.readDetailed(AUTH_SESSION_KEY).status, 'decrypt-failed');
  for (const attempt of [() => store.write(AUTH_SESSION_KEY, 'x'), () => store.write('absent', 'x'), () => store.encrypt('x')]) {
    assert.throws(attempt, { code: 'CREDENTIAL_STORE_UNDECRYPTABLE' });
  }
  assert.deepEqual(place.files(), before);
  const abandoned = prepareExplicitLoginRecovery(store);
  abandoned.replaceVaultAndTombstones(abandoned.baseVault);
  abandoned.rollback();
  assert.deepEqual(place.files(), before);
  assert.throws(() => store.write('absent', 'x'), { code: 'CREDENTIAL_STORE_UNDECRYPTABLE' });
  const login = prepareExplicitLoginRecovery(store);
  assert.equal(login.recovered, true);
  login.replaceVaultAndTombstones(login.baseVault);
  store.write(AUTH_SESSION_KEY, 'signed-in-again');
  store.write('channel', 'connected-again');
  store.write('absent', 'x');
  assert.equal(store.read(AUTH_SESSION_KEY), 'signed-in-again');
  assert.equal(store.read('channel'), 'connected-again');
  const kept = Object.entries(place.files()).filter(([name]) => name.includes('.unreadable-'));
  assert.deepEqual(kept.map(([, value]) => value).sort(), Object.values(before).sort());
});

test('GNOME keeps using secret-tool and only turns to the desktop app when it is not installed', posix, async t => {
  const desktop = createFakeLinuxDesktop(t, { backend: 'gnome_libsecret', secret: 'test-only-desktop-only' });
  const place = profile(t, { session: sealed(SAVED) });
  const options = { ...place, env: GNOME, desktop: linuxDesktopProcess(desktop.binary), readKey: readLinuxKeyringSecret };
  toolPath(t, `echo ${SECRET}`);
  assert.equal((await createPreparedLinuxCredentialStore(options)).read('session'), SAVED);
  toolPath(t, 'exit 1');
  await assert.rejects(createPreparedLinuxCredentialStore(options), unavailable('keyring'));
  assert.equal(desktop.launches().length, 0);
  toolPath(t);
  desktop.change({ secret: SECRET });
  const store = await createPreparedLinuxCredentialStore(options);
  assert.equal(store.read('session'), SAVED);
  store.write('session', 'renewed');
  assert.equal(place.files()['session.enc'], sealed('renewed'));
  const named = desktop.launches().length;
  await assert.rejects(createPreparedLinuxCredentialStore({ ...options, keyringApplication: 'Another' }), unavailable('needs-secret-tool'));
  assert.equal(desktop.launches().length, named);
  const locked = createFakeLinuxDesktop(t, { backend: 'gnome_libsecret', state: 'locked' });
  await assert.rejects(createPreparedLinuxCredentialStore({ ...options, desktop: linuxDesktopProcess(locked.binary) }), unavailable('keyring'));
});

test('the Host uses the keyring the desktop was started with', posix, async t => {
  toolPath(t, `echo ${SECRET}`);
  const place = profile(t, { session: sealed(SAVED) });
  const desktop = createFakeLinuxDesktop(t);
  const open = (env: NodeJS.ProcessEnv) =>
    createPreparedLinuxCredentialStore({ ...place, env, desktop: linuxDesktopProcess(desktop.binary), readKey: readLinuxKeyringSecret });
  assert.equal((await open({ ...KDE, CINDY_HOST_PASSWORD_STORE: 'gnome-libsecret' })).read('session'), SAVED);
  assert.equal(desktop.launches().length, 0);
  assert.equal((await open({ ...GNOME, CINDY_HOST_PASSWORD_STORE: 'kwallet6' })).read('session'), SAVED);
  for (const launch of desktop.launches()) assert.equal(launch.args.at(-1), '--password-store=kwallet6');
  assert.equal(desktop.launches().length, 2);
});

test('a Host that cannot reach the wallet says what is missing', posix, async t => {
  const place = profile(t, { session: sealed(SAVED) });
  const before = place.files();
  const desktop = createFakeLinuxDesktop(t);
  const open = (env: NodeJS.ProcessEnv, desktopBinary: string | null) =>
    createPreparedLinuxCredentialStore({ ...place, env, readKey: readLinuxKeyringSecret,
      desktop: desktopBinary === null ? null : linuxDesktopProcess(desktopBinary) });
  toolPath(t, 'exit 1');
  await assert.rejects(open(KDE, null), unavailable('needs-desktop'));
  await assert.rejects(open({}, null), unavailable('no-session'));
  await assert.rejects(open({}, desktop.binary), unavailable('no-session'));
  toolPath(t);
  await assert.rejects(open(KDE, null), unavailable('needs-desktop'));
  await assert.rejects(open(GNOME, null), unavailable('needs-secret-tool'));
  await assert.rejects(open({}, null), unavailable('no-session'));
  await assert.rejects(open({}, desktop.binary), unavailable('no-session'));
  assert.equal(desktop.launches().length, 0);
  assert.deepEqual(place.files(), before);
});

test('the Host command reads a KDE sign-in through the desktop app it came with', posix, t => {
  const desktop = createFakeLinuxDesktop(t);
  const place = profile(t, { [AUTH_SESSION_KEY]: sealed(serializeAuthSessionRecord('global', 'test-only-refresh')) });
  const before = place.files();
  const asInstalledOnLinux = `import { registerHooks } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'linux' });
    registerHooks({ resolve(specifier, context, next) {
      return context.parentURL?.endsWith('/linux-desktop-process.ts') && specifier === '../runtime-layout.mjs'
        ? { url: 'data:text/javascript,' + encodeURIComponent('export const bundledLinuxDesktop = () => process.env.CINDY_TEST_BUNDLED_DESKTOP'), shortCircuit: true }
        : next(specifier, context);
    } });`;
  const status = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    '--import', 'data:text/javascript,' + encodeURIComponent(asInstalledOnLinux), 'src/main.ts', 'status', '--json'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 120_000,
    env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), HOME: place.userDataDir, ...KDE, CINDY_HOST_REGION: 'global',
      CINDY_HOST_DATA_DIR: place.userDataDir, CINDY_HOST_APP_DATA_DIR: place.userDataDir, CINDY_TEST_BUNDLED_DESKTOP: desktop.binary },
  }));
  assert.equal(status.authenticated, true);
  assert.equal(status.realm, 'global');
  assert.ok(desktop.launches().length > 0);
  assert.deepEqual(place.files(), before);
});
