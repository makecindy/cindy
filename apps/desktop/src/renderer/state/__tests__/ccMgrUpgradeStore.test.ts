import { describe, expect, it, vi, beforeEach } from 'vitest';

let upgradeListener: ((payload: {
  hostId: string;
  available: { currentVersion: string; availableVersion: string } | null;
  agent: 'cc' | 'pi';
}) => void) | null = null;

vi.stubGlobal('window', {
  electronAPI: {
    remoteSsh: {
      ccMgrListPendingUpgrades: vi.fn(async () => ({ pending: [] })),
      onCcMgrUpgradeAvailable: vi.fn((cb: typeof upgradeListener) => {
        upgradeListener = cb;
        return () => { upgradeListener = null; };
      }),
      ccMgrForceUpgrade: vi.fn(async () => ({ ok: true as const, daemonReady: true })),
      ccMgrDismissPendingUpgrade: vi.fn(async () => ({ ok: true as const })),
    },
  },
});

import {
  installCcMgrUpgradeListener,
  getCcMgrUpgradeSnapshot,
} from '../ccMgrUpgradeStore.js';

beforeEach(() => {
  vi.clearAllMocks();
  upgradeListener = null;
});

describe('ccMgrUpgradeStore agent-scoped clear (round 22-G4 HIGH)', () => {
  it('set pi pending then clear pi → pi snapshot null, cc unaffected', async () => {
    const dispose = installCcMgrUpgradeListener();
    expect(upgradeListener).not.toBeNull();

    upgradeListener!({
      hostId: 'h1',
      available: { currentVersion: '0.1.1', availableVersion: '0.1.2' },
      agent: 'pi',
    });
    expect(getCcMgrUpgradeSnapshot('h1', 'pi')).toEqual({
      currentVersion: '0.1.1',
      availableVersion: '0.1.2',
      agent: 'pi',
    });
    expect(getCcMgrUpgradeSnapshot('h1', 'cc')).toBeNull();

    upgradeListener!({ hostId: 'h1', available: null, agent: 'pi' });
    expect(getCcMgrUpgradeSnapshot('h1', 'pi')).toBeNull();

    upgradeListener!({
      hostId: 'h1',
      available: { currentVersion: '1.0.0', availableVersion: '1.0.1' },
      agent: 'cc',
    });
    upgradeListener!({ hostId: 'h1', available: null, agent: 'pi' });
    expect(getCcMgrUpgradeSnapshot('h1', 'cc')).toEqual({
      currentVersion: '1.0.0',
      availableVersion: '1.0.1',
      agent: 'cc',
    });
    upgradeListener!({ hostId: 'h1', available: null, agent: 'cc' });
    expect(getCcMgrUpgradeSnapshot('h1', 'cc')).toBeNull();
    dispose();
  });
});

type UpgradeSnapshot = Awaited<ReturnType<typeof window.electronAPI.remoteSsh.ccMgrListPendingUpgrades>>;

function pendingSnapshot() {
  let resolveSnapshot!: (value: UpgradeSnapshot) => void;
  const snapshot = new Promise<UpgradeSnapshot>((resolve) => { resolveSnapshot = resolve; });
  return { snapshot, resolveSnapshot };
}

describe('ccMgrUpgradeStore ready snapshot lifecycle', () => {
  it('loads immediately after registration and preserves newer pushes', async () => {
    const { snapshot, resolveSnapshot } = pendingSnapshot();
    vi.mocked(window.electronAPI.remoteSsh.ccMgrListPendingUpgrades).mockReturnValueOnce(snapshot);
    const dispose = installCcMgrUpgradeListener();
    try {
      expect(window.electronAPI.remoteSsh.ccMgrListPendingUpgrades).toHaveBeenCalledTimes(1);
      upgradeListener!({ hostId: 'snapshot-cleared', agent: 'cc', available: null });
      resolveSnapshot({
        pending: ['snapshot-cleared', 'snapshot-kept'].map(hostId => ({
          hostId, agent: 'cc' as const, currentVersion: '1', availableVersion: '2',
        })),
      });
      await snapshot;
      expect(getCcMgrUpgradeSnapshot('snapshot-cleared')).toBeNull();
      expect(getCcMgrUpgradeSnapshot('snapshot-kept')?.availableVersion).toBe('2');
    } finally {
      dispose();
    }
  });

  it('ignores a pending response after teardown', async () => {
    const { snapshot, resolveSnapshot } = pendingSnapshot();
    vi.mocked(window.electronAPI.remoteSsh.ccMgrListPendingUpgrades).mockReturnValueOnce(snapshot);
    const dispose = installCcMgrUpgradeListener();
    dispose();
    resolveSnapshot({
      pending: [{ hostId: 'snapshot-disposed', agent: 'cc', currentVersion: '1', availableVersion: '2' }],
    });
    await snapshot;
    expect(getCcMgrUpgradeSnapshot('snapshot-disposed')).toBeNull();
  });
});
