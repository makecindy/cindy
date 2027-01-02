import { describe, expect, it, vi } from 'vitest';

import { validateGhostManifest, type InstalledGhost } from '../../../shared/ghost.js';
import type { NodeWorkerProcess } from '../../cindy-brain/nodeRuntimeBroker.js';
import { createPluginHarnessRegistry } from '../../cindy-brain/pluginHarnesses.js';

function makeGhost(): InstalledGhost {
  const parsed = validateGhostManifest({
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'ag-plugin',
    name: 'Antigravity',
    version: '1.0.0',
    entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
    harnesses: [
      { id: 'main', name: 'Antigravity', description: 'Plugin', protocol: 'acp', entry: 'engine.js' },
    ],
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return {
    manifest: parsed.manifest,
    dir: '/plugins/ag-plugin',
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    approvedHarnesses: ['main'],
  };
}

describe('plugin harness cacheOnly usage read', () => {
  it('reads persisted usage without waking the plugin worker when cacheOnly is true', async () => {
    const readUsage = vi.fn(async () => ({
      updatedAt: 2_000,
      windows: [{ label: '5h', remainingPercent: 50 }],
    }));
    const readPersisted = vi.fn(async () => ({
      savedAt: 1_000,
      value: {
        updatedAt: 1_000,
        windows: [{ label: '5h', remainingPercent: 72 }],
      },
    }));
    const registry = createPluginHarnessRegistry({
      listGhosts: () => [makeGhost()],
      isAvailable: () => true,
      uiLocale: () => 'en',
      readAvailability: () => ({
        harnesses: [{ id: 'main', available: true, reportsUsage: true }],
      }),
      spawn: vi.fn(async () => ({}) as NodeWorkerProcess),
      readUsage,
      usagePersistence: {
        read: readPersisted,
        write: vi.fn(async () => undefined),
      },
      ownerScopeKey: () => 'owner-1',
    });
    registry.reconcile();

    const cached = await registry.readUsage('ag-plugin:main', undefined, { cacheOnly: true });
    expect(cached).toMatchObject({ updatedAt: 1_000, windows: [{ label: '5h', remainingPercent: 72 }] });
    expect(readPersisted).toHaveBeenCalledTimes(1);
    expect(readUsage).not.toHaveBeenCalled();

    const emptyRegistry = createPluginHarnessRegistry({
      listGhosts: () => [makeGhost()],
      isAvailable: () => true,
      uiLocale: () => 'en',
      readAvailability: () => ({
        harnesses: [{ id: 'main', available: true, reportsUsage: true }],
      }),
      spawn: vi.fn(async () => ({}) as NodeWorkerProcess),
      readUsage,
      ownerScopeKey: () => 'owner-1',
    });
    emptyRegistry.reconcile();
    expect(await emptyRegistry.readUsage('ag-plugin:main', undefined, { cacheOnly: true })).toBeNull();
    expect(readUsage).not.toHaveBeenCalled();
  });
});
