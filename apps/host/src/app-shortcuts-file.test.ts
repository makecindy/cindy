import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { AppShortcutStore } from '../../desktop/src/main/app-shortcuts/AppShortcutStore.ts';
import type { AppShortcutCombo } from '../../desktop/src/shared/appShortcuts.ts';
import { applyAppShortcutChange } from './app-shortcuts-change.ts';
import { readProfileSettings } from './profile-settings.mjs';

const PLATFORM = 'darwin';
const combo = (code: string, alt = false): AppShortcutCombo => ({ code, meta: true, ctrl: false, alt, shift: false });
const desktopCombo = combo('KeyJ');
const hostCombo = combo('KeyK', true);
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

function profile(t: TestContext) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-shortcuts-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, 'app-shortcuts.v1.json');
  const input = { dataDir, ownerId: null, platform: PLATFORM };
  return {
    file,
    input,
    saved: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    host: (change: unknown) => applyAppShortcutChange(input, change, PLATFORM),
    desktop: () => new AppShortcutStore({ getFilePath: () => file, platform: PLATFORM }),
  };
}

test('the Host and the web client read a shortcut the Desktop saved', (t) => {
  const { input, desktop } = profile(t);
  assert.equal(desktop().setOverride('toggle-sidebar', desktopCombo), null);
  assert.deepEqual(plain(readProfileSettings(input).appShortcuts.overrides['toggle-sidebar']), desktopCombo);
});

test('a web change through the Host keeps the Desktop shortcut and is visible to Desktop', async (t) => {
  const { saved, host, desktop } = profile(t);
  assert.equal(desktop().setOverride('toggle-sidebar', desktopCombo), null);
  await host({ op: 'set', id: 'rename-task', combo: hostCombo });

  const restarted = plain(desktop().getOverrides());
  assert.deepEqual(restarted['toggle-sidebar'], desktopCombo, 'the Host save must not erase the Desktop shortcut');
  assert.deepEqual(restarted['rename-task'], hostCombo, 'Desktop must see the shortcut saved through the Host');
  assert.deepEqual(saved(), { version: 1, overrides: { 'toggle-sidebar': desktopCombo, 'rename-task': hostCombo } });
});

test('a bare map an earlier Host wrote stays readable on both sides and becomes the Desktop format on the next save', async (t) => {
  const bare = { 'rename-task': hostCombo, 'save-file': null };
  const next = { ...bare, 'toggle-sidebar': desktopCombo };
  for (const save of ['host', 'desktop', 'migration'] as const) {
    const { file, input, saved, host, desktop } = profile(t);
    fs.writeFileSync(file, JSON.stringify(bare));
    assert.deepEqual(plain(readProfileSettings(input).appShortcuts.overrides), bare);
    const window = desktop();
    assert.deepEqual(plain(window.getOverrides()), bare, 'Desktop must read the bare map');

    if (save === 'host') await host({ op: 'set', id: 'toggle-sidebar', combo: desktopCombo });
    else if (save === 'desktop') await window.editLocked(() => window.setOverride('toggle-sidebar', desktopCombo));
    else await desktop().portableSettings().applyPatch(() => ({ 'toggle-sidebar': desktopCombo }));
    assert.deepEqual([saved().version, saved().overrides], [1, next], `${save} save`);
    assert.deepEqual(plain(readProfileSettings(input).appShortcuts.overrides), next);
  }
});

test('Host clear and reset write an empty versioned map after the last legacy override', async (t) => {
  for (const change of [{ op: 'clear', id: 'toggle-sidebar' }, { op: 'reset' }]) {
    const { file, input, saved, host, desktop } = profile(t);
    fs.writeFileSync(file, JSON.stringify({ 'toggle-sidebar': null }));
    assert.deepEqual(plain(await host(change)), { platform: PLATFORM, overrides: {} });
    assert.deepEqual(saved(), { version: 1, overrides: {} });
    assert.deepEqual(plain(readProfileSettings(input).appShortcuts.overrides), {});
    assert.deepEqual(desktop().getOverrides(), {});
  }
});

test('a Desktop window save waits for a locked writer, then rereads and applies on top of its result', async (t) => {
  const { saved, desktop } = profile(t);
  const window = desktop();
  assert.deepEqual(window.getOverrides(), {});
  let windowSave: Promise<unknown> | undefined;
  await desktop().portableSettings().applyPatch(() => {
    windowSave = window.editLocked(() => window.setOverride('toggle-sidebar', desktopCombo));
    return { 'rename-task': hostCombo };
  });
  assert.equal(await windowSave, null);
  assert.deepEqual(saved().overrides, { 'rename-task': hostCombo, 'toggle-sidebar': desktopCombo });
});

test('a Host change waits for a Desktop writer holding the lock, then applies on top of its result', async (t) => {
  const { saved, host, desktop } = profile(t);
  let hostSave: Promise<unknown> | undefined;
  await desktop().portableSettings().applyPatch(() => {
    hostSave = host({ op: 'set', id: 'rename-task', combo: hostCombo });
    return { 'toggle-sidebar': desktopCombo };
  });
  await hostSave;
  assert.deepEqual(saved().overrides, { 'toggle-sidebar': desktopCombo, 'rename-task': hostCombo });
});

test('the Host refuses a whole shortcut map and leaves the file untouched', async (t) => {
  const { saved, host, desktop } = profile(t);
  assert.equal(desktop().setOverride('toggle-sidebar', desktopCombo), null);
  const before = saved();
  for (const message of [{ 'rename-task': hostCombo }, {}, null]) {
    await assert.rejects(host(message), /one change at a time/);
  }
  await assert.rejects(host({ op: 'set', id: 'rename-task', combo: { code: '' } }), /invalid-combo/);
  assert.deepEqual(saved(), before);
});

test('Desktop get rereads after another process replaces the file and uses its cache otherwise', async (t) => {
  const { host, desktop } = profile(t);
  const window = desktop();
  assert.equal(window.setOverride('toggle-sidebar', desktopCombo), null);
  const reads = t.mock.method(fs, 'readFileSync');
  assert.deepEqual(plain(window.getOverrides()), { 'toggle-sidebar': desktopCombo });
  assert.equal(reads.mock.callCount(), 0, 'an unchanged file is served from the cache');

  await host({ op: 'set', id: 'rename-task', combo: hostCombo });
  assert.deepEqual(plain(window.getOverrides()), { 'toggle-sidebar': desktopCombo, 'rename-task': hostCombo });
  await host({ op: 'reset' });
  assert.deepEqual(window.getOverrides(), {});
});
