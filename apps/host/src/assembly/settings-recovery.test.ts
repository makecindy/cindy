import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOverrideSettingsFile } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { startHostSettingsRecovery } from './settings-recovery.js';

const ownerStamp = { dataOwnerId: 'owner', ownerGeneration: 1 };

test('the Host tells connected windows to read their settings again once a file can be read', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-settings-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sidebar.json');
  fs.writeFileSync(file, JSON.stringify({ pinned: ['a'] }));
  const events: unknown[] = [];
  let providers = 0;
  const sidebar = { pinnedOrder: ['a'], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stop = startHostSettingsRecovery({
    publish: event => { events.push(event); }, ownerStamp: () => ownerStamp, readSidebar: () => sidebar,
    memoryChanged: () => assert.fail('memory did not recover'), providersChanged: () => { providers += 1; },
    warn: message => assert.fail(message),
  });
  t.after(stop);
  const store = createOverrideSettingsFile<{ pinned: string[] }>({
    filePath: () => file, defaults: { pinned: [] }, normalize: raw => raw as { pinned: string[] },
    log: { info() {}, warn() {} }, label: 'sidebar',
  });
  const read = fs.readFileSync;
  const failing = t.mock.method(fs, 'readFileSync', ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (target === file) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return (read as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof fs.readFileSync);
  assert.deepEqual(store.read(), { pinned: [] });
  t.mock.timers.tick(1_000);
  failing.mock.restore();
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  t.mock.timers.tick(100);

  assert.deepEqual(store.read(), { pinned: ['a'] });
  assert.equal(providers, 1);
  assert.deepEqual(events, [
    { type: 'settings_changed', domain: 'sidebar', value: sidebar },
    { type: 'plugin_push', channel: 'app-settings:changed', payload: { section: 'recovered-settings', ownerStamp }, ownerStamp },
  ]);
});
