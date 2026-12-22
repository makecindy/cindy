import { describe, expect, it, vi, beforeEach } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '../../contexts/dataOwnerGeneration';
import { createSshUpgradeRegistry } from '../../../main/remote-ssh/remoteSshUpgradeCore';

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
  dismissCcMgrUpgrade,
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

describe('attached host owner switch and snapshot timing', () => {
  it('waits for an active owner before loading the attached Host snapshot', async () => {
    const previousOwner = getDataOwnerGeneration();
    const originalWindow = window;
    const listPending = vi.fn(async () => ({ pending: [] }));
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        hostClientMode: true,
        remoteSsh: { ...originalWindow.electronAPI.remoteSsh, ccMgrListPendingUpgrades: listPending },
      },
    });
    setDataOwnerGeneration(null);
    const dispose = installCcMgrUpgradeListener();
    try {
      expect(listPending).not.toHaveBeenCalled();
      setDataOwnerGeneration('fixture-owner-a');
      expect(listPending).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      vi.stubGlobal('window', originalWindow);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('clears stale notice on A->B switch when B has empty registry so X button cannot stick', async () => {
    const previousOwner = getDataOwnerGeneration();
    const originalWindow = window;
    const registryB = createSshUpgradeRegistry((payload) => upgradeListener?.(payload));
    const listPending = vi.fn(async () => ({ pending: registryB.listPendingCcMgrUpgrades() }));
    const dismissPending = vi.fn(async (hostId: string, agent: 'cc' | 'pi' = 'cc') => {
      registryB.dismissPendingCcMgrUpgrade(hostId, agent);
      return { ok: true as const };
    });
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        hostClientMode: true,
        remoteSsh: {
          ...originalWindow.electronAPI.remoteSsh,
          ccMgrListPendingUpgrades: listPending,
          ccMgrDismissPendingUpgrade: dismissPending,
        },
      },
    });
    setDataOwnerGeneration('fixture-owner-a');
    const dispose = installCcMgrUpgradeListener();
    try {
      upgradeListener!({ hostId: 'shared-alias', agent: 'pi', available: { currentVersion: '1', availableVersion: '2' } });
      expect(getCcMgrUpgradeSnapshot('shared-alias', 'pi')?.availableVersion).toBe('2');

      setDataOwnerGeneration(null);
      setDataOwnerGeneration('fixture-owner-b');
      await Promise.resolve();
      await dismissCcMgrUpgrade('shared-alias', 'pi');

      expect(getCcMgrUpgradeSnapshot('shared-alias', 'pi')).toBeNull();
    } finally {
      upgradeListener?.({ hostId: 'shared-alias', agent: 'pi', available: null });
      dispose();
      vi.stubGlobal('window', originalWindow);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('ignores an outgoing Host push while the renderer has revoked its owner', async () => {
    const previousOwner = getDataOwnerGeneration();
    const originalWindow = window;
    const snapshotB = pendingSnapshot();
    const listPending = vi.fn()
      .mockResolvedValueOnce({ pending: [] })
      .mockReturnValueOnce(snapshotB.snapshot);
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        hostClientMode: true,
        remoteSsh: { ...originalWindow.electronAPI.remoteSsh, ccMgrListPendingUpgrades: listPending },
      },
    });
    setDataOwnerGeneration('fixture-owner-a');
    const dispose = installCcMgrUpgradeListener();
    const hostId = 'switch-in-flight-alias';
    try {
      setDataOwnerGeneration(null);
      upgradeListener!({ hostId, agent: 'pi', available: { currentVersion: '1', availableVersion: '2' } });
      expect(getCcMgrUpgradeSnapshot(hostId, 'pi')).toBeNull();

      setDataOwnerGeneration('fixture-owner-b');
      snapshotB.resolveSnapshot({ pending: [{ hostId, agent: 'pi', currentVersion: '3', availableVersion: '4' }] });
      await snapshotB.snapshot;
      expect(getCcMgrUpgradeSnapshot(hostId, 'pi')?.availableVersion).toBe('4');
    } finally {
      upgradeListener?.({ hostId, agent: 'pi', available: null });
      dispose();
      vi.stubGlobal('window', originalWindow);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('uses the Host registry after cancelling a switch back to the same owner stamp', async () => {
    const previousOwner = getDataOwnerGeneration();
    const originalWindow = window;
    const registry = createSshUpgradeRegistry(payload => upgradeListener?.(payload));
    const listPending = vi.fn(async () => ({ pending: registry.listPendingCcMgrUpgrades() }));
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        hostClientMode: true,
        remoteSsh: { ...originalWindow.electronAPI.remoteSsh, ccMgrListPendingUpgrades: listPending },
      },
    });
    setDataOwnerGeneration('fixture-owner-a');
    const activeOwner = getDataOwnerGeneration();
    const dispose = installCcMgrUpgradeListener();
    try {
      registry.setPending({ hostId: 'rollback-pending', agent: 'pi', currentVersion: '1', availableVersion: '2' });
      registry.setPending({ hostId: 'rollback-dismissed', agent: 'pi', currentVersion: '1', availableVersion: '2' });
      expect(getCcMgrUpgradeSnapshot('rollback-pending', 'pi')?.availableVersion).toBe('2');
      expect(getCcMgrUpgradeSnapshot('rollback-dismissed', 'pi')?.availableVersion).toBe('2');

      setDataOwnerGeneration(null);
      registry.dismissPendingCcMgrUpgrade('rollback-dismissed', 'pi');
      expect(getCcMgrUpgradeSnapshot('rollback-pending', 'pi')).toBeNull();
      expect(listPending).toHaveBeenCalledTimes(1);

      setDataOwnerGeneration(activeOwner.dataOwnerId, activeOwner.generation);
      expect(listPending).toHaveBeenCalledTimes(2);
      await Promise.resolve();
      expect(getCcMgrUpgradeSnapshot('rollback-pending', 'pi')?.availableVersion).toBe('2');
      expect(getCcMgrUpgradeSnapshot('rollback-dismissed', 'pi')).toBeNull();
    } finally {
      registry.clearAll();
      dispose();
      vi.stubGlobal('window', originalWindow);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('drops an in-flight A pending snapshot after switching to B', async () => {
    const previousOwner = getDataOwnerGeneration();
    const originalWindow = window;
    const snapshotA = pendingSnapshot();
    const listPending = vi.fn()
      .mockReturnValueOnce(snapshotA.snapshot)
      .mockResolvedValueOnce({ pending: [] });
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        hostClientMode: true,
        remoteSsh: {
          ...originalWindow.electronAPI.remoteSsh,
          ccMgrListPendingUpgrades: listPending,
        },
      },
    });
    setDataOwnerGeneration('fixture-owner-a');
    const dispose = installCcMgrUpgradeListener();
    try {
      setDataOwnerGeneration(null);
      setDataOwnerGeneration('fixture-owner-b');
      snapshotA.resolveSnapshot({
        pending: [{ hostId: 'shared-alias', agent: 'pi', currentVersion: '1', availableVersion: '2' }],
      });
      await snapshotA.snapshot;
      await Promise.resolve();

      expect(getCcMgrUpgradeSnapshot('shared-alias', 'pi')).toBeNull();
    } finally {
      upgradeListener?.({ hostId: 'shared-alias', agent: 'pi', available: null });
      dispose();
      vi.stubGlobal('window', originalWindow);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('clears A notice when an old host rejects B pending snapshot', async () => {
    const previousOwner = getDataOwnerGeneration();
    const originalWindow = window;
    const listPending = vi.fn()
      .mockResolvedValueOnce({ pending: [] })
      .mockRejectedValueOnce(new Error('CHANNEL_NOT_ALLOWED'));
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        hostClientMode: true,
        remoteSsh: { ...originalWindow.electronAPI.remoteSsh, ccMgrListPendingUpgrades: listPending },
      },
    });
    setDataOwnerGeneration('fixture-owner-a');
    const dispose = installCcMgrUpgradeListener();
    try {
      upgradeListener!({ hostId: 'shared-alias', agent: 'pi', available: { currentVersion: '1', availableVersion: '2' } });
      setDataOwnerGeneration('fixture-owner-b');
      await Promise.resolve();
      await Promise.resolve();
      expect(getCcMgrUpgradeSnapshot('shared-alias', 'pi')).toBeNull();

      upgradeListener!({ hostId: 'shared-alias', agent: 'pi', available: { currentVersion: '3', availableVersion: '4' } });
      expect(getCcMgrUpgradeSnapshot('shared-alias', 'pi')?.availableVersion).toBe('4');
      expect(listPending).toHaveBeenCalledTimes(2);
    } finally {
      upgradeListener?.({ hostId: 'shared-alias', agent: 'pi', available: null });
      dispose();
      vi.stubGlobal('window', originalWindow);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('loads B valid snapshot and preserves mid-snapshot pushes on B', async () => {
    const previousOwner = getDataOwnerGeneration();
    const originalWindow = window;
    const snapshotB = pendingSnapshot();
    const listPending = vi.fn()
      .mockResolvedValueOnce({ pending: [] })
      .mockReturnValueOnce(snapshotB.snapshot);
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        hostClientMode: true,
        remoteSsh: { ...originalWindow.electronAPI.remoteSsh, ccMgrListPendingUpgrades: listPending },
      },
    });
    setDataOwnerGeneration('fixture-owner-a');
    const dispose = installCcMgrUpgradeListener();
    try {
      upgradeListener!({ hostId: 'stale-a', agent: 'pi', available: { currentVersion: '1', availableVersion: '2' } });
      setDataOwnerGeneration('fixture-owner-b');
      expect(getCcMgrUpgradeSnapshot('stale-a', 'pi')).toBeNull();
      upgradeListener!({ hostId: 'pushed-b', agent: 'pi', available: null });
      snapshotB.resolveSnapshot({
        pending: [
          { hostId: 'pushed-b', agent: 'pi', currentVersion: '1', availableVersion: '2' },
          { hostId: 'valid-b', agent: 'cc', currentVersion: '3', availableVersion: '4' },
        ],
      });
      await snapshotB.snapshot;
      expect(getCcMgrUpgradeSnapshot('stale-a', 'pi')).toBeNull();
      expect(getCcMgrUpgradeSnapshot('pushed-b', 'pi')).toBeNull();
      expect(getCcMgrUpgradeSnapshot('valid-b', 'cc')).toEqual({
        currentVersion: '3',
        availableVersion: '4',
        agent: 'cc',
      });
    } finally {
      upgradeListener?.({ hostId: 'valid-b', agent: 'cc', available: null });
      dispose();
      vi.stubGlobal('window', originalWindow);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('drops old snapshots across A -> B -> A with the same identity and a new generation', async () => {
    const previousOwner = getDataOwnerGeneration();
    const originalWindow = window;
    const snapshotA1 = pendingSnapshot();
    const snapshotB = pendingSnapshot();
    const snapshotA2 = pendingSnapshot();
    const listPending = vi.fn()
      .mockReturnValueOnce(snapshotA1.snapshot)
      .mockReturnValueOnce(snapshotB.snapshot)
      .mockReturnValueOnce(snapshotA2.snapshot);
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        hostClientMode: true,
        remoteSsh: { ...originalWindow.electronAPI.remoteSsh, ccMgrListPendingUpgrades: listPending },
      },
    });
    setDataOwnerGeneration('fixture-owner-a');
    const dispose = installCcMgrUpgradeListener();
    try {
      setDataOwnerGeneration('fixture-owner-b');
      setDataOwnerGeneration('fixture-owner-a');
      snapshotA1.resolveSnapshot({
        pending: [{ hostId: 'from-a1', agent: 'pi', currentVersion: '1', availableVersion: '2' }],
      });
      snapshotB.resolveSnapshot({
        pending: [{ hostId: 'from-b', agent: 'pi', currentVersion: '1', availableVersion: '3' }],
      });
      await Promise.all([snapshotA1.snapshot, snapshotB.snapshot]);
      expect(getCcMgrUpgradeSnapshot('from-a1', 'pi')).toBeNull();
      expect(getCcMgrUpgradeSnapshot('from-b', 'pi')).toBeNull();
      snapshotA2.resolveSnapshot({
        pending: [{ hostId: 'from-a2', agent: 'pi', currentVersion: '2', availableVersion: '3' }],
      });
      await snapshotA2.snapshot;
      expect(getCcMgrUpgradeSnapshot('from-a2', 'pi')?.availableVersion).toBe('3');
    } finally {
      upgradeListener?.({ hostId: 'from-a2', agent: 'pi', available: null });
      dispose();
      vi.stubGlobal('window', originalWindow);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('unsubscribes owner listener on dispose and preserves state in embedded mode', async () => {
    const previousOwner = getDataOwnerGeneration();
    const originalWindow = window;
    const listPending = vi.fn(async () => ({ pending: [] }));
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        hostClientMode: true,
        remoteSsh: { ...originalWindow.electronAPI.remoteSsh, ccMgrListPendingUpgrades: listPending },
      },
    });
    setDataOwnerGeneration('fixture-owner-a');
    const disposeAttached = installCcMgrUpgradeListener();
    try {
      const receivePush = upgradeListener!;
      receivePush({ hostId: 'after-dispose', agent: 'pi', available: { currentVersion: '1', availableVersion: '2' } });
      disposeAttached();
      expect(upgradeListener).toBeNull();
      receivePush({ hostId: 'after-dispose', agent: 'pi', available: null });
      const callsBefore = listPending.mock.calls.length;
      setDataOwnerGeneration('fixture-owner-b');
      expect(listPending).toHaveBeenCalledTimes(callsBefore);
      expect(getCcMgrUpgradeSnapshot('after-dispose', 'pi')?.availableVersion).toBe('2');
    } finally {
      disposeAttached();
      vi.stubGlobal('window', originalWindow);
    }

    listPending.mockClear();
    vi.stubGlobal('window', {
      electronAPI: {
        ...originalWindow.electronAPI,
        remoteSsh: { ...originalWindow.electronAPI.remoteSsh, ccMgrListPendingUpgrades: listPending },
      },
    });
    const disposeEmbedded = installCcMgrUpgradeListener();
    try {
      setDataOwnerGeneration(null);
      upgradeListener!({ hostId: 'embedded-shared', agent: 'pi', available: { currentVersion: '1', availableVersion: '2' } });
      expect(getCcMgrUpgradeSnapshot('embedded-shared', 'pi')?.availableVersion).toBe('2');
      setDataOwnerGeneration('fixture-owner-c');
      await Promise.resolve();
      expect(listPending).toHaveBeenCalledTimes(1);
      expect(getCcMgrUpgradeSnapshot('embedded-shared', 'pi')?.availableVersion).toBe('2');
      upgradeListener!({ hostId: 'after-dispose', agent: 'pi', available: null });
      upgradeListener!({ hostId: 'embedded-shared', agent: 'pi', available: null });
    } finally {
      disposeEmbedded();
      vi.stubGlobal('window', originalWindow);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });
});
