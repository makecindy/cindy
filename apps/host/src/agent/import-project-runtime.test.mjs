import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configurePluginHarnessRegistry, reconcilePluginHarnesses } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import { registerPluginEnginesIpc } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.ts';
import { pickPluginEngineRoute } from '../../../desktop/src/main/session-import/executor.ts';
import { importExecution } from '../../../desktop/src/main/session-import/sessionImportOwnership.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { validateGhostManifest } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostImportRuntime } from './import-project-runtime.ts';
import { applyHostNewMakerDraftPref } from './remote-draft-preferences.ts';

test('import waits for the source plugin before falling back to a different local draft', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-import-route-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'import-test' });
  const accounts = { methods: [{ id: 'oauth', label: 'OAuth', kind: 'browser' }] };
  const parsed = validateGhostManifest({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'import-acp', name: 'Import ACP', version: '1.0.0', entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['acp.js'] },
    harnesses: ['deepseek', 'draft'].map(id => ({ id, name: id, protocol: 'acp', entry: 'acp.js', accounts })),
  });
  assert.equal(parsed.ok, true);
  const ghost = {
    manifest: parsed.manifest, dir: profile, enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' },
    approvedHarnesses: ['deepseek', 'draft'], approvedNode: true,
  };
  const prefix = `acp-plugin:${installedGhostStoragePart(ghost)}:`;
  configurePluginHarnessRegistry({
    listGhosts: () => [ghost], isAvailable: () => true, uiLocale: () => 'en',
    readAvailability: () => ({ harnesses: [
      { id: 'deepseek', available: true, modes: ['auto'], accounts },
      { id: 'draft', available: true, modes: ['auto'], accounts, models: [{ id: 'fixed', name: 'Fixed', efforts: ['low'] }] },
    ] }),
    spawn: async () => { throw Error('Unexpected plugin launch'); },
  });
  reconcilePluginHarnesses([ghost]);
  let refreshed = false;
  const dispose = registerPluginEnginesIpc({
    handle() {}, assertTrusted() {}, broadcast() {},
    currentOwnerStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
    isCurrentOwner: () => true,
    settings: {
      read: key => key.endsWith(':deepseek') ? { disabledModels: ['disabled'] } : {},
      update: async () => {}, onChange: () => () => {},
    },
    accountProviders: {
      refreshReports: async () => {},
      list: () => [], sources: () => null, onChange: () => () => {},
      models(id, pending) {
        if (id !== prefix + 'deepseek') return [];
        if (refreshed) return [{ id: 'extra', displayName: 'Extra' }];
        pending?.push(Promise.resolve().then(() => { refreshed = true; }));
        return [];
      },
    },
  });
  t.after(() => { dispose(); reconcilePluginHarnesses([]); });
  await applyHostNewMakerDraftPref({ agent: 'acp', providerId: prefix + 'draft', modelId: 'fixed', active: true });
  const runtime = createHostImportRuntime(profile, () => {}, {});
  const resolve = preferred => importExecution.run({ preSend() {} },
    () => runtime.resolveRoute(undefined, preferred, pickPluginEngineRoute));
  assert.equal((await resolve(undefined)).providerId, prefix + 'draft');
  assert.equal(refreshed, false);
  const route = await resolve(engine => engine.harnessId === 'deepseek');
  assert.equal(route.providerId, prefix + 'deepseek');
  assert.equal(route.model, 'extra');
});
