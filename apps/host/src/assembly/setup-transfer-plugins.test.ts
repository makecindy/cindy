import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { customMarketPluginId, customMarketReleaseId } from '../../../desktop/src/shared/pluginMarket.js';
import { hostSetupTransferPlugins } from './setup-transfer-plugins.js';

function hostPorts(root: string) {
  const owner: HostIpcOwnerStamp = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
  const runtime = {
    current: () => true,
    root: (kind: string) => join(root, kind),
    manager: { listReadOnly: () => [] as readonly InstalledGhost[] },
    setEnabled: async () => {},
    authorization: { assess: () => { throw new Error('No assessment is read'); } },
  };
  const lease = { assertCurrent() {} };
  return hostSetupTransferPlugins({
    plugins: runtime as never,
    admission: lease as never,
    layout: { configDir: root, version: '0.0.0', packaged: false } as never,
    account: { realm: 'global', authenticated: false } as never,
    accountUser: { orgSlug: null } as never,
    serverApi: {} as never,
    hostLog: { warn() {} } as never,
    taskWriteAdmission: { readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0, assertWritable() {} },
    setupPluginLifecycle: () => ({
      addSource: async () => ({}),
      installMarket: async () => ({ ghost: {} as InstalledGhost }),
    }) as never,
  }, () => {});
}

function writeMarket(root: string, name: string, manifest: Record<string, unknown>) {
  const marketDir = join(root, name);
  const pluginDir = join(marketDir, 'plugins', String(manifest.id));
  mkdirSync(join(marketDir, '.agents', 'plugins'), { recursive: true });
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(marketDir, '.agents', 'plugins', 'marketplace.json'), JSON.stringify({
    name, plugins: [{ name: manifest.id, source: `./plugins/${manifest.id}` }],
  }));
  writeFileSync(join(pluginDir, 'ghost.json'), JSON.stringify(manifest));
  writeFileSync(join(pluginDir, 'main.js'), '');
  return marketDir;
}

function writeSources(root: string, sources: Array<{ name: string; path: string }>) {
  const pluginMarketDir = join(root, 'plugin-market');
  mkdirSync(pluginMarketDir, { recursive: true });
  writeFileSync(join(pluginMarketDir, 'sources.v1.json'), JSON.stringify({
    schemaVersion: 1,
    sources: sources.map(source => ({ name: source.name, addedAt: '2026-01-01T00:00:00.000Z',
      lastSyncedAt: null, lastRevision: null, source: { type: 'local', path: source.path } })),
  }));
}

test('setup transfer plugin ports resolve a custom market plugin from an added source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cindy-setup-transfer-plugins-'));
  try {
    const marketDir = writeMarket(root, 'team-market', {
      schemaVersion: 2, id: 'alpha', name: 'Alpha', version: '1.0.0', entry: 'main.js', slots: ['notify'],
    });
    writeSources(root, [{ name: 'team-market', path: marketDir }]);
    const ports = hostPorts(root);
    assert.ok(ports);
    const pluginId = customMarketPluginId('team-market', 'alpha');
    assert.deepEqual(await ports.visible([pluginId]), [pluginId]);
    const detail = await ports.detail(pluginId);
    assert.equal(detail.releaseId, customMarketReleaseId('team-market', 'alpha', '1.0.0'));
    assert.equal(detail.manifest.id, 'alpha');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('setup transfer plugin ports accept a v2 custom market plugin that declares the agent slot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cindy-setup-transfer-plugins-'));
  try {
    const marketDir = writeMarket(root, 'team-market', {
      schemaVersion: 2, id: 'agent-v2', name: 'Agent V2', version: '1.0.0', entry: 'main.js', slots: ['agent'],
    });
    writeSources(root, [{ name: 'team-market', path: marketDir }]);
    const ports = hostPorts(root);
    assert.ok(ports);
    const pluginId = customMarketPluginId('team-market', 'agent-v2');
    assert.deepEqual(await ports.visible([pluginId]), [pluginId]);
    const detail = await ports.detail(pluginId);
    assert.equal(detail.releaseId, customMarketReleaseId('team-market', 'agent-v2', '1.0.0'));
    assert.equal(detail.manifest.id, 'agent-v2');
    assert.deepEqual(detail.manifest.agent, {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
