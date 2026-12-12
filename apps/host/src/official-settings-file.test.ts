import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { createPersistedInboxBinding } from '../../desktop/src/main/hook-control/persistedInboxBinding.ts';
import { createHookBindingStore } from '../../desktop/src/main/hook-control/bindings.ts';
import { createSlackHookStore } from '../../desktop/src/main/hook-control/store.ts';
import { dataOwnerStorageKey } from '../../desktop/src/main/dataOwnerPath.ts';
import {
  HOST_PREVIEW_OFFICIAL_SETTINGS_FILE,
  OFFICIAL_SETTINGS_FILE,
  adoptHostPreviewOfficialSettings,
  prepareOfficialSettingsFile,
} from './official-settings-file.ts';
import { createHostOfficialTelegramConnection } from './official-telegram-connection.ts';

const fingerprint = dataOwnerStorageKey('owner-fixture');
const quiet = { info() {}, warn() {} };
const PROVIDERS = ['slack', 'telegram', 'x', 'feishu', 'discord'] as const;

function ownerRoot(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cindy-official-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function storeAt(file: string) {
  return createSlackHookStore({ filePath: file, defaultUrl: () => '', getAccountFingerprint: () => fingerprint, log: quiet });
}

function enabledFlags(file: string) {
  const config = storeAt(file).get();
  return [config.enabled, config.telegramEnabled, config.xEnabled, config.feishuEnabled, config.discordEnabled];
}

function writeSettings(file: string, enabled: Partial<Record<(typeof PROVIDERS)[number], boolean>>) {
  const store = storeAt(file);
  for (const provider of PROVIDERS) if (enabled[provider] !== undefined) store.setProviderEnabled(provider, enabled[provider]!);
  return fs.readFileSync(file, 'utf8');
}

function snapshot(dir: string): string {
  return fs.readdirSync(dir).sort().map(name => {
    const stat = fs.lstatSync(path.join(dir, name), { bigint: true });
    return `${name}:${stat.ino}:${stat.size}`;
  }).join('|');
}

const live = { assertCurrent() {} };

function revocable() {
  let current = true;
  return {
    revoke: () => { current = false; },
    assertCurrent: () => { if (!current) throw Object.assign(new Error('Writer admission lost'), { code: 'WRITER_ADMISSION_LOST' }); },
  };
}

function officialConnection(t: test.TestContext, root: string, admission: { assertCurrent(): void } | undefined, settingsFile?: string) {
  const connection = createHostOfficialTelegramConnection({
    ownerRoot: root,
    ...(settingsFile && { settingsFile }),
    ...(admission && { admission }),
    accountFingerprint: fingerprint,
    isCurrent: () => true,
    assertWritable() {},
    getTelegramUrl: () => '',
    getFeishuUrl: () => '',
    getDiscordUrl: () => '',
    getAuthToken: async () => null,
    refreshAuthToken: async () => false,
    deviceInfo: () => ({ deviceId: 'fixture-cloud-host', deviceName: 'Fixture device' }),
    agents: ['codex'],
  } as Parameters<typeof createHostOfficialTelegramConnection>[0]);
  t.after(() => connection.close());
  return connection;
}

const ALL_ENABLED = { slack: true, telegram: true, x: true, feishu: true, discord: true };
const LEGACY_SETTINGS = `${JSON.stringify({ enabled: true, bindingsCache: [], workspaces: {} })}\n`;

test('an admitted connection can verify bindings while paused or held, without allowing writes', async t => {
  const root = ownerRoot(t);
  const project = path.join(root, 'repo');
  const file = path.join(root, OFFICIAL_SETTINGS_FILE);
  const fp = 'official-account-fixture';
  let current = false;
  let admitted = true;
  let held = false;
  const settings = { version: 2, accounts: { [fp]: { telegram: { enabled: true } } }, workspaces: { repo: project } };
  fs.writeFileSync(file, JSON.stringify(settings));
  const bindings = createHookBindingStore({ filePath: path.join(root, 'hook-bindings.json'), log: quiet });
  bindings.set('slack:' + fp + ':telegram', 'thread', 'id');
  bindings.set('slack:no-account:telegram', 'thread', 'unverified');
  bindings.set('slack:' + fingerprint + ':telegram', 'thread', 'foreign');
  const connection = createHostOfficialTelegramConnection({
    ownerRoot: root, settingsFile: file, accountFingerprint: fp,
    isCurrent: () => current,
    admission: { assertCurrent() { if (!admitted) throw new Error('lost admission'); } },
    assertWritable() { if (held) throw new Error('profile held'); },
    getTelegramUrl: () => '', getAuthToken: async () => null,
    refreshAuthToken: async () => false,
    deviceInfo: () => ({ deviceId: 'fixture-cloud-host', deviceName: 'Fixture device' }),
    agents: ['codex'],
  } as Parameters<typeof createHostOfficialTelegramConnection>[0]);
  t.after(() => connection.close());
  const bound = createPersistedInboxBinding(connection.inboxScope, () => [], quiet);
  const check = (id = 'id') => bound(id, { workingDir: project });
  assert.equal(check(), false);
  current = true;
  assert.equal(check(), false);
  connection.start();
  assert.equal(check(), false);
  await connection.preparation();
  assert.equal(check(), true);
  assert.equal(check('foreign'), false);
  assert.equal(check('unverified'), false);
  const before = fs.readFileSync(file, 'utf8');
  held = true;
  assert.equal(check(), true);
  await assert.rejects(connection.control('official-offline'), /profile held/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  await connection.pause();
  assert.equal(check(), true);
  assert.equal(check('foreign'), false);
  assert.equal(check('unverified'), false);
  current = false;
  assert.equal(check(), false);
  current = true;
  admitted = false;
  assert.equal(check(), false);
  admitted = true;
  assert.equal(check(), true);
  held = false;
  assert.equal(check(), true);
  connection.close();
  assert.equal(check(), false);
});

test('an official connection touches an explicit legacy settings file only after start admits it', async t => {
  const root = ownerRoot(t);
  const file = path.join(root, OFFICIAL_SETTINGS_FILE);
  fs.writeFileSync(file, LEGACY_SETTINGS);
  let admissionChecks = 0;
  const connection = officialConnection(t, root, { assertCurrent() { admissionChecks += 1; } }, file);
  assert.equal(fs.readFileSync(file, 'utf8'), LEGACY_SETTINGS);
  assert.equal(admissionChecks, 0);
  assert.equal(connection.status().status, 'disabled');
  connection.start();
  await connection.preparation?.();
  assert.ok(admissionChecks > 0);
  assert.equal(connection.officialSettings().store.get().enabled, true);
});

test('an explicit settings file without a writer admission is never opened or marked ready', async t => {
  const root = ownerRoot(t);
  const file = path.join(root, OFFICIAL_SETTINGS_FILE);
  fs.writeFileSync(file, LEGACY_SETTINGS);
  const connection = officialConnection(t, root, undefined, file);
  connection.start();
  await connection.preparation?.();
  assert.throws(() => connection.officialSettings(), { code: 'PRECONDITION_FAILED' });
  connection.close();
  assert.equal(fs.readFileSync(file, 'utf8'), LEGACY_SETTINGS);
});

for (const explicit of [false, true]) {
  test(`an upgraded Host with a writer admission keeps every channel old Desktop enabled${explicit ? ' (explicit settings file)' : ''}`, async t => {
    const root = ownerRoot(t);
    const canonical = path.join(root, OFFICIAL_SETTINGS_FILE);
    writeSettings(canonical, ALL_ENABLED);
    const connection = officialConnection(t, root, live, explicit ? canonical : undefined);
    connection.start();
    await connection.preparation?.();
    const config = connection.officialSettings().store.get();
    assert.deepEqual([config.enabled, config.telegramEnabled, config.xEnabled, config.feishuEnabled, config.discordEnabled],
      [true, true, true, true, true]);
    connection.close();
    assert.deepEqual(enabledFlags(canonical), [true, true, true, true, true]);
  });
}

for (const explicit of [false, true]) {
  test(`a Host whose writer admission is lost as it starts leaves the shared settings untouched${explicit ? ' (explicit settings file)' : ''}`, async t => {
    const root = ownerRoot(t);
    const canonical = path.join(root, OFFICIAL_SETTINGS_FILE);
    writeSettings(canonical, ALL_ENABLED);
    if (!explicit) writeSettings(path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), { telegram: false });
    const before = fs.readdirSync(root).sort().map(name => `${name}:${fs.readFileSync(path.join(root, name), 'utf8')}`);
    const admission = revocable();
    const connection = officialConnection(t, root, admission, explicit ? canonical : undefined);
    if (explicit) admission.revoke();
    connection.start();
    admission.revoke();
    await connection.preparation?.();
    connection.close();
    assert.deepEqual(fs.readdirSync(root).sort().map(name => `${name}:${fs.readFileSync(path.join(root, name), 'utf8')}`), before);
    assert.deepEqual(enabledFlags(canonical), [true, true, true, true, true]);
  });
}

const dirLink = process.platform === 'win32' ? 'junction' : 'dir';
const fileLinks = { skip: process.platform === 'win32' && 'file symbolic links need elevated rights on Windows' };

test('a Host never follows a shared settings file that is a symbolic link', fileLinks, async t => {
  const root = ownerRoot(t);
  const outside = path.join(ownerRoot(t), 'outside.json');
  writeSettings(outside, ALL_ENABLED);
  fs.symlinkSync(outside, path.join(root, OFFICIAL_SETTINGS_FILE));
  assert.equal(await prepareOfficialSettingsFile(root, live, quiet), null);
  const connection = officialConnection(t, root, live);
  connection.start();
  await connection.preparation?.();
  assert.throws(() => connection.officialSettings(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(enabledFlags(outside), [true, true, true, true, true]);
});

test('an owner directory reached through a symbolic link is refused before any file moves', async t => {
  const real = ownerRoot(t);
  const preview = writeSettings(path.join(real, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), { telegram: true });
  const linked = path.join(ownerRoot(t), 'owner');
  fs.symlinkSync(real, linked, dirLink);
  const before = snapshot(real);
  assert.equal(await adoptHostPreviewOfficialSettings(linked, live), 'refused');
  assert.equal(await prepareOfficialSettingsFile(linked, live, quiet), null);
  assert.equal(snapshot(real), before);
  assert.equal(fs.readFileSync(path.join(real, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), 'utf8'), preview);
});

function ownerBehindLinkedAncestor(t: test.TestContext) {
  const base = ownerRoot(t);
  fs.mkdirSync(path.join(base, 'real', 'owner'), { recursive: true });
  fs.symlinkSync(path.join(base, 'real'), path.join(base, 'linked'), dirLink);
  return { real: path.join(base, 'real', 'owner'), linked: path.join(base, 'linked', 'owner') };
}

test('an owner directory below a linked ancestor is refused before any file moves', async t => {
  const { real, linked } = ownerBehindLinkedAncestor(t);
  writeSettings(path.join(real, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), { telegram: true });
  writeSettings(path.join(real, OFFICIAL_SETTINGS_FILE), ALL_ENABLED);
  const before = snapshot(real);
  assert.equal(await adoptHostPreviewOfficialSettings(linked, live), 'refused');
  assert.equal(await prepareOfficialSettingsFile(linked, live, quiet), null);
  assert.equal(snapshot(real), before);
});

test('an explicit settings file below a linked ancestor never becomes ready', async t => {
  const { real, linked } = ownerBehindLinkedAncestor(t);
  writeSettings(path.join(real, OFFICIAL_SETTINGS_FILE), ALL_ENABLED);
  const before = snapshot(real);
  const connection = officialConnection(t, linked, live, path.join(linked, OFFICIAL_SETTINGS_FILE));
  connection.start();
  await connection.preparation?.();
  assert.throws(() => connection.officialSettings(), { code: 'PRECONDITION_FAILED' });
  connection.close();
  assert.equal(snapshot(real), before);
});

test('an ancestor swapped for a link after the owner directory is pinned stops the adoption', async t => {
  const base = ownerRoot(t);
  const owner = path.join(base, 'a', 'owner');
  fs.mkdirSync(owner, { recursive: true });
  const preview = writeSettings(path.join(owner, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), { telegram: true });
  const original = fs.promises.lstat as (...args: unknown[]) => Promise<unknown>;
  let swapped = false;
  const lstat = mock.method(fs.promises, 'lstat', async (...args: unknown[]) => {
    const stat = await original.apply(fs.promises, args);
    if (!swapped && args[0] === path.join(owner, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE)) {
      swapped = true;
      fs.renameSync(path.join(base, 'a'), path.join(base, 'a-moved'));
      fs.symlinkSync(path.join(base, 'a-moved'), path.join(base, 'a'), dirLink);
    }
    return stat;
  });
  try {
    assert.equal(await adoptHostPreviewOfficialSettings(owner, live), 'refused');
  } finally {
    lstat.mock.restore();
  }
  assert.equal(swapped, true);
  const moved = path.join(base, 'a-moved', 'owner');
  assert.deepEqual(fs.readdirSync(moved), [HOST_PREVIEW_OFFICIAL_SETTINGS_FILE]);
  assert.equal(fs.readFileSync(path.join(moved, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), 'utf8'), preview);
});

test('a preview beside a shared settings link is left in place', fileLinks, async t => {
  const root = ownerRoot(t);
  const outside = path.join(ownerRoot(t), 'outside.json');
  fs.writeFileSync(outside, '{}');
  fs.symlinkSync(outside, path.join(root, OFFICIAL_SETTINGS_FILE));
  writeSettings(path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), { telegram: true });
  const before = snapshot(root);
  assert.equal(await adoptHostPreviewOfficialSettings(root, live), 'refused');
  assert.equal(snapshot(root), before);
  assert.equal(fs.readFileSync(outside, 'utf8'), '{}');
});

test('a Host started after the handover reads the settings old Desktop enabled', async t => {
  const root = ownerRoot(t);
  writeSettings(path.join(root, OFFICIAL_SETTINGS_FILE), { slack: true, telegram: true, x: true, feishu: true, discord: true });
  const file = await prepareOfficialSettingsFile(root, live, quiet);
  assert.equal(file, path.join(root, OFFICIAL_SETTINGS_FILE));
  assert.deepEqual(enabledFlags(file), [true, true, true, true, true]);
});

test('without a writer admission the Host keeps its own preview file and touches nothing', async t => {
  const root = ownerRoot(t);
  writeSettings(path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), { telegram: true });
  const before = snapshot(root);
  assert.equal(await prepareOfficialSettingsFile(root, null, quiet), path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE));
  assert.equal(snapshot(root), before);
});

test('a Host-only profile moves its preview settings into the shared file with every provider intact', async t => {
  const root = ownerRoot(t);
  const preview = path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE);
  const content = writeSettings(preview, { slack: false, telegram: true, x: false, feishu: true, discord: true });
  assert.equal(await adoptHostPreviewOfficialSettings(root, live), 'adopted');
  assert.equal(fs.existsSync(preview), false);
  const canonical = path.join(root, OFFICIAL_SETTINGS_FILE);
  assert.equal(fs.readFileSync(canonical, 'utf8'), content);
  assert.deepEqual(enabledFlags(canonical), [false, true, false, true, true]);
  assert.equal(await adoptHostPreviewOfficialSettings(root, live), 'none');
});

test('when both files exist the Desktop copy wins and the preview is kept as a backup', async t => {
  const root = ownerRoot(t);
  const desktop = writeSettings(path.join(root, OFFICIAL_SETTINGS_FILE), { telegram: true, discord: true });
  const preview = writeSettings(path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), { telegram: false, feishu: true });
  assert.equal(await adoptHostPreviewOfficialSettings(root, live, () => 1700000000000), 'superseded');
  assert.equal(fs.readFileSync(path.join(root, OFFICIAL_SETTINGS_FILE), 'utf8'), desktop);
  assert.equal(fs.readFileSync(path.join(root, `${HOST_PREVIEW_OFFICIAL_SETTINGS_FILE}.superseded-1700000000000`), 'utf8'), preview);
  assert.equal(fs.existsSync(path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE)), false);
});

test('a preview that is not a regular file is never followed or moved', fileLinks, async t => {
  const root = ownerRoot(t);
  const outside = path.join(ownerRoot(t), 'elsewhere.json');
  fs.writeFileSync(outside, '{}');
  fs.symlinkSync(outside, path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE));
  assert.equal(await adoptHostPreviewOfficialSettings(root, live), 'refused');
  assert.equal(fs.existsSync(path.join(root, OFFICIAL_SETTINGS_FILE)), false);
  assert.equal(fs.lstatSync(path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE)).isSymbolicLink(), true);
});

const FS_STEPS = ['lstat', 'link', 'rename', 'unlink'] as const;

async function adoptLosingAdmissionAfterStep(root: string, revokeAfter: number) {
  let steps = 0;
  let revoked = false;
  let atRevocation: string | null = null;
  const mocks = FS_STEPS.map(name => {
    const original = fs.promises[name] as (...args: unknown[]) => Promise<unknown>;
    return mock.method(fs.promises, name, async (...args: unknown[]) => {
      try {
        return await original.apply(fs.promises, args);
      } finally {
        steps += 1;
        if (steps === revokeAfter) { revoked = true; atRevocation = snapshot(root); }
      }
    });
  });
  try {
    const admission = { assertCurrent() { if (revoked) throw new Error('WRITER_ADMISSION_LOST'); } };
    const outcome = await adoptHostPreviewOfficialSettings(root, admission).then(String, (error: Error) => error.message);
    return { outcome, atRevocation: atRevocation as string | null };
  } finally {
    for (const m of mocks) m.mock.restore();
  }
}

for (const scenario of ['preview-only', 'both'] as const) {
  test(`a writer admission lost after any file step stops the ${scenario} adoption and a restart finishes it`, async t => {
    for (let revokeAfter = 1; ; revokeAfter += 1) {
      const root = ownerRoot(t);
      const desktop = scenario === 'both' ? writeSettings(path.join(root, OFFICIAL_SETTINGS_FILE), { slack: true }) : null;
      const preview = writeSettings(path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE), { telegram: true, feishu: true });
      const { outcome, atRevocation } = await adoptLosingAdmissionAfterStep(root, revokeAfter);
      if (atRevocation === null) break;
      assert.equal(snapshot(root), atRevocation, `no file changed after the admission was lost (step ${revokeAfter}, ${outcome})`);
      await adoptHostPreviewOfficialSettings(root, live);
      assert.equal(fs.existsSync(path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE)), false);
      assert.equal(fs.readFileSync(path.join(root, OFFICIAL_SETTINGS_FILE), 'utf8'), desktop ?? preview);
      const backups = fs.readdirSync(root).filter(name => name.includes('.superseded-'));
      assert.deepEqual(backups.map(name => fs.readFileSync(path.join(root, name), 'utf8')), desktop ? [preview] : []);
    }
  });
}

test('a crash after linking the preview but before removing it converges on restart', async t => {
  const root = ownerRoot(t);
  const preview = path.join(root, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE);
  const content = writeSettings(preview, { discord: true });
  fs.linkSync(preview, path.join(root, OFFICIAL_SETTINGS_FILE));
  assert.equal(await adoptHostPreviewOfficialSettings(root, live), 'adopted');
  assert.deepEqual(fs.readdirSync(root), [OFFICIAL_SETTINGS_FILE]);
  assert.equal(fs.readFileSync(path.join(root, OFFICIAL_SETTINGS_FILE), 'utf8'), content);
});
