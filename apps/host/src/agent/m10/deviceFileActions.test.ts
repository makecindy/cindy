import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { bindDeviceFileActions } from './deviceFileActions.js';
import type { DeviceFileAuthority } from '../../assembly/device-file-actions-stage5.js';
import { selectLocalFile } from '../../../../desktop/src/main/cindy-files/localFileActionsCore.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';

type Ports = Parameters<typeof bindDeviceFileActions>[1];
const adb = process.platform === 'win32' ? 'adb.exe' : 'adb';

function fixture(t: test.TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'file-leaf-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = path.join(root, 'android-automation-settings.json');
  const command = path.join(root, adb);
  const authority: DeviceFileAuthority = {
    document: {}, device: 'local', profile: root, owner: 'a', ownerGeneration: 2,
    profileHoldGeneration: 1, lease: { profile: root, assertCurrent() {} },
  };
  let reply = () => false;
  const caller = {
    senderId: 4, document: authority.document,
    registerReplyCheck(fn: () => boolean) { reply = fn; },
  };
  const events = {
    probe(_command: string, _args: string[]) {}, current() {},
    serial: 'serial', transport: '7', downloads: 0, broadcasts: 0, installs: 0,
  };
  const ports: Ports = {
    current(id) { events.current(); return id === caller.senderId ? authority : null; },
    android: {
      getAppPath: () => root, getPath: () => root, resourcesPath: () => undefined,
      async outboundFetch(url, _init, check) {
        check?.();
        assert.equal(new URL(url).hostname, 'dl.google.com');
        events.downloads++;
        const zip = new JSZip();
        zip.file('platform-tools/' + adb, 'test-tool');
        return new Response(await zip.generateAsync({ type: 'arraybuffer' }));
      },
      async probe(file, args) {
        events.probe(file, args);
        const valid = file.startsWith(root + path.sep) && fs.existsSync(file) && fs.readFileSync(file, 'utf8') === 'test-tool';
        const stdout = args[0] === 'version' ? 'Android Debug Bridge version 1.0.41'
          : 'List of devices attached\n' + events.serial + ' device model:local transport_id:' + events.transport + '\n';
        return { stdout, stderr: '', stdoutBuffer: Buffer.from(stdout), exitCode: valid ? 0 : 1 };
      },
    },
    installThemePackage: null,
    async broadcastThemes(check) { check(); events.broadcasts++; },
  };
  const actions = bindDeviceFileActions(caller, ports);
  return { root, settings, command, authority, caller, events, ports, actions, reply: () => reply() };
}

type Fixture = ReturnType<typeof fixture>;
async function handoff(f: Fixture, theme = false) {
  const zip = new JSZip();
  if (theme) {
    zip.file('cindy.json', JSON.stringify({ type: 'theme', formatVersion: 1, themes: ['theme.json'] }));
    zip.file('theme.json', '{}');
  } else zip.file('ghost.json', '{}');
  const filePath = path.join(f.root, 'selected.cindy');
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
  const selection = selectLocalFile(filePath)!;
  const claim = { id: 'pending', target: f.caller, owner: f.authority.owner, ownerGeneration: f.authority.ownerGeneration, selection, filePath };
  assert.throws(() => f.actions.acceptSelection({ ...claim, ownerGeneration: 1 }));
  assert.throws(() => f.actions.acceptSelection({ ...claim, target: { ...f.caller, senderId: 5 } }));
  f.actions.acceptSelection(claim);
  return { pendingInstallId: 'pending' };
}

test('only the original document can redeem a selected archive once', async t => {
  const f = fixture(t);
  const input = await handoff(f);
  await assert.rejects(f.actions.open({ ...f.caller, senderId: 5 }, input));
  await assert.rejects(f.actions.open({ ...f.caller, document: {} }, input));
  assert.deepEqual(await f.actions.open(f.caller, input), { type: 'plugin' });
  await assert.rejects(f.actions.open(f.caller, input), /selection unavailable/);
});

test('a theme needs a real installer and an active lease through its publication', async t => {
  for (const mode of ['missing', 'revoked', 'committed']) {
    const f = fixture(t);
    const input = await handoff(f, true);
    const target = path.join(f.root, 'theme.json');
    if (mode !== 'missing') f.ports.installThemePackage = async (theme, check) => {
      const bytes = await theme.zip.file('theme.json')!.async('nodebuffer');
      if (mode === 'revoked') f.authority.profileHoldGeneration++;
      check();
      fs.writeFileSync(target, bytes, { flag: 'wx' });
      f.events.installs++;
      f.authority.profileHoldGeneration++;
      return ['Light'];
    };
    const result = f.actions.open(f.caller, input);
    if (mode === 'revoked') await assert.rejects(result);
    if (mode === 'missing') assert.deepEqual(await result, { type: 'failed' });
    if (mode === 'committed') {
      assert.deepEqual(await result, { type: 'theme', names: ['Light'] });
      assert.ok(f.reply());
    }
    assert.equal(fs.existsSync(target), mode === 'committed');
    assert.equal(f.events.installs, mode === 'committed' ? 1 : 0);
    assert.equal(f.events.broadcasts, 0);
  }
});

test('two simultaneous preparations share a physical lock and publish one validated tool', async t => {
  const f = fixture(t);
  const results = await Promise.all([f.actions.prepareAdb(f.caller), f.actions.prepareAdb(f.caller)]);
  assert.ok(results[0]!.ready);
  assert.equal(results[0]!.path, results[1]!.path);
  assert.equal(fs.readFileSync(results[0]!.path!, 'utf8'), 'test-tool');
  assert.equal(f.events.downloads, 1);
});

test('retiring the owner during final adb validation leaves no installation', async t => {
  const f = fixture(t);
  f.events.probe = file => { if (file.includes('.adb-install-')) f.authority.ownerGeneration++; };
  await assert.rejects(f.actions.prepareAdb(f.caller));
  assert.equal(f.events.downloads, 1);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'android-platform-tools')), []);
  assert.equal(f.reply(), false);
});

test('status uses the real device parser and rejects navigation before delivery', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.command, 'test-tool', { mode: 0o755 });
  const result = await f.actions.setAdbPath(f.caller, { adbPathOverride: f.command });
  assert.deepEqual(result.customizedKeys, ['adbPathOverride']);
  const fresh = await f.actions.status(f.caller);
  assert.equal(fresh.devices[0]!.device_serial, 'serial');
  f.events.probe = (_file, args) => { if (args[0] === 'devices') f.authority.document = {}; };
  await assert.rejects(f.actions.status(f.caller));
  assert.equal(f.reply(), false);
});

test('a symlinked adb is discovered and pinned to its resolved executable', {
  skip: process.platform === 'win32' ? 'File symlinks need elevated privileges on Windows' : false,
}, async t => {
  const f = fixture(t);
  const real = path.join(f.root, 'tools', adb);
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, 'test-tool', { mode: 0o755 });
  fs.symlinkSync(real, f.command);
  await f.actions.setAdbPath(f.caller, { adbPathOverride: f.command });
  assert.equal((await f.actions.status(f.caller)).devices[0]!.device_serial, 'serial');
  assert.equal((await f.actions.setDefaultDevice(f.caller, { defaultDeviceSerial: 'serial' })).value.defaultDeviceSerial, 'serial');
  await f.actions.status(f.caller);
  const other = path.join(f.root, 'tools', 'other-' + adb);
  fs.writeFileSync(other, 'test-tool', { mode: 0o755 });
  fs.unlinkSync(f.command);
  fs.symlinkSync(other, f.command);
  await assert.rejects(f.actions.setDefaultDevice(f.caller, { defaultDeviceSerial: null }), /executable changed/);
  assert.equal(JSON.parse(fs.readFileSync(f.settings, 'utf8')).defaultDeviceSerial, 'serial');
});

test('device preference requires the original discovery and rejects a successor transport', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.command, 'test-tool', { mode: 0o755 });
  await f.actions.setAdbPath(f.caller, { adbPathOverride: f.command });
  const choose = () => f.actions.setDefaultDevice(f.caller, { defaultDeviceSerial: 'serial' });
  await assert.rejects(choose(), /Refresh/);
  await f.actions.status(f.caller);
  f.events.transport = '8';
  await assert.rejects(choose(), /device changed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.settings, 'utf8')), { adbPathOverride: f.command });
  await f.actions.status(f.caller);
  f.events.current = () => {
    if (JSON.parse(fs.readFileSync(f.settings, 'utf8')).defaultDeviceSerial) f.authority.profileHoldGeneration = 2;
  };
  assert.equal((await choose()).value.defaultDeviceSerial, 'serial');
  assert.equal(f.authority.profileHoldGeneration, 2);
  assert.ok(f.reply());
});

test('queued adb preference rejects replaced settings, executable or revoked lease', async t => {
  for (const mode of ['settings', 'command', 'owner']) {
    const f = fixture(t);
    fs.writeFileSync(f.command, 'test-tool', { mode: 0o755 });
    const before = '{"defaultDeviceSerial":"kept"}';
    fs.writeFileSync(f.settings, before);
    let rejected: Promise<void> | undefined;
    await withCrossProcessLock(f.settings + '.lock', { label: 'test' }, async lock => {
      assert.ok(lock.held);
      rejected = assert.rejects(f.actions.setAdbPath(f.caller, { adbPathOverride: f.command }));
      if (mode === 'owner') f.authority.owner = 'successor';
      else {
        const file = mode === 'settings' ? f.settings : f.command;
        fs.renameSync(file, file + '-old');
        fs.writeFileSync(file, mode === 'settings' ? before : 'other', { mode: 0o755 });
      }
    });
    await rejected;
    assert.equal(fs.readFileSync(f.settings, 'utf8'), before);
  }
});

test('the tools publication is the commit point even if hold changes during unlock', async t => {
  const f = fixture(t);
  let installed: string | undefined;
  f.events.probe = command => {
    if (command.includes('.adb-install-')) {
      const platform = process.platform === 'win32' ? 'win32-x64' : process.platform + '-' + process.arch;
      installed = path.join(f.root, 'android-platform-tools', platform, 'platform-tools', adb);
    }
  };
  f.events.current = () => {
    if (installed && fs.existsSync(installed)) f.authority.profileHoldGeneration = 2;
  };
  const result = await f.actions.prepareAdb(f.caller);
  assert.equal(result.path, installed);
  assert.equal(result.ready, true);
  assert.equal(f.authority.profileHoldGeneration, 2);
  assert.equal(f.reply(), true);
  f.authority.owner = 'another';
  assert.equal(f.reply(), false);
});

test('a redirected tools directory cannot publish outside the profile', async t => {
  const f = fixture(t);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'other-profile-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.symlinkSync(other, path.join(f.root, 'android-platform-tools'), 'junction');
  await assert.rejects(f.actions.prepareAdb(f.caller), /directory changed/);
  assert.equal(f.events.downloads, 0);
  assert.deepEqual(fs.readdirSync(other), []);
});

test('a stale window cannot clear a newer default or silently switch to the only online device', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.command, 'test-tool', { mode: 0o755 });
  fs.writeFileSync(f.settings, JSON.stringify({ adbPathOverride: f.command, defaultDeviceSerial: 'prior' }));
  const second = { ...f.caller, senderId: 5, document: {} };
  const otherWindow = bindDeviceFileActions(second, {
    ...f.ports,
    current: id => id === second.senderId ? { ...f.authority, document: second.document } : null,
  });
  assert.equal((await f.actions.status(f.caller)).configured_default_device_serial, 'prior');
  await otherWindow.status(second);
  await otherWindow.setDefaultDevice(second, { defaultDeviceSerial: 'serial' });
  const saved = fs.readFileSync(f.settings, 'utf8');
  assert.equal(JSON.parse(saved).defaultDeviceSerial, 'serial');
  f.events.serial = 'other';
  const before = await otherWindow.status(second);
  assert.deepEqual([before.default_device_serial, before.issue], ['serial', 'NO_DEVICE']);
  await assert.rejects(f.actions.setDefaultDevice(f.caller, { defaultDeviceSerial: 'serial' }), /Refresh/);
  const clear = () => f.actions.setDefaultDevice(f.caller, { defaultDeviceSerial: null });
  const [attempt] = await Promise.allSettled([clear()]);
  const after = await f.actions.status(f.caller);
  assert.deepEqual([attempt.status, after.default_device_serial, after.issue], ['rejected', 'serial', 'NO_DEVICE']);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), saved);
  assert.equal((await clear()).value.defaultDeviceSerial, null);
  const automatic = await f.actions.status(f.caller);
  assert.deepEqual([automatic.default_device_serial, automatic.issue], ['other', null]);
});
