import { describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import type { GhostManager } from '../GhostManager.js';

const ghost = { instanceKey: '_root__helper', namespace: null, dir: '/plugins/_root/helper', enabled: true,
  manifest: { schemaVersion: 3, id: 'helper', name: 'Helper', version: '1.0.0', kind: 'chip', entry: 'main.js' },
  approval: { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' } } as InstalledGhost;

vi.mock('../ghostPackageInstallCore.js', () => ({
  installApprovedGhostPackage: async (_manager: unknown, _file: string, _options: unknown,
    ports: { committed(ghost: InstalledGhost, before: InstalledGhost | undefined): void | Promise<void> }) => {
    await ports.committed(ghost, undefined);
    return ghost;
  },
}));

const { createDesktopGhostPackageInstaller } = await import('../ghostPackageInstall.desktop.js');

describe('desktop plugin package installer', () => {
  it('runs the caller hook after the commit and before a resident plugin starts', async () => {
    const events: string[] = [];
    const install = createDesktopGhostPackageInstaller({
      reject: rejection => { throw new Error(rejection.reason); },
      rememberAddition: () => { events.push('addition remembered'); },
      startIfResident: () => { events.push('resident started'); },
      bindUsage: async () => { events.push('usage bound'); },
      warn: () => {},
    });
    const installed = await install({} as GhostManager, '/tmp/helper.cindy', {
      ghostId: 'helper', expectedPackageSha256: 'a'.repeat(64), namespace: null,
      consent: { decision: { kind: 'approved' } as never, manifest: ghost.manifest },
      beforeStart: started => { events.push(`before start ${started.instanceKey}`); },
    });
    expect(installed).toBe(ghost);
    expect(events).toEqual(['addition remembered', 'before start _root__helper', 'resident started', 'usage bound']);
  });
});
