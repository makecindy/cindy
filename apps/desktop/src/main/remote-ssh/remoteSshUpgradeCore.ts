interface PendingCcMgrUpgrade {
  hostId: string;
  currentVersion: string;
  availableVersion: string;
  agent: 'cc' | 'pi';
}

type PendingAgent = 'cc' | 'pi';

export function createSshUpgradeRegistry(broadcastCcMgrUpgradeAvailable: (event: {
  hostId: string;
  agent: PendingAgent;
  available: Pick<PendingCcMgrUpgrade, 'currentVersion' | 'availableVersion'> | null;
}) => void) {
  const pendingUpgrade = new Map<string, Partial<Record<PendingAgent, PendingCcMgrUpgrade>>>();

  function listPendingCcMgrUpgrades(): PendingCcMgrUpgrade[] {
    return Array.from(pendingUpgrade.values()).flatMap((m) => Object.values(m));
  }

  function getPendingCcMgrUpgrade(hostId: string, agent: PendingAgent): PendingCcMgrUpgrade | null {
    return pendingUpgrade.get(hostId)?.[agent] ?? null;
  }

  function dismissPendingCcMgrUpgrade(hostId: string, agent: PendingAgent = 'cc'): void {
    const entry = pendingUpgrade.get(hostId);
    if (entry && entry[agent]) {
      delete entry[agent];
      if (Object.keys(entry).length === 0) pendingUpgrade.delete(hostId);
      broadcastCcMgrUpgradeAvailable({ hostId, available: null, agent });
    }
  }

  function setPending(p: PendingCcMgrUpgrade): void {
    const entry = pendingUpgrade.get(p.hostId) ?? {};
    const prev = entry[p.agent];
    if (prev && prev.currentVersion === p.currentVersion && prev.availableVersion === p.availableVersion) {
      return;
    }
    entry[p.agent] = p;
    pendingUpgrade.set(p.hostId, entry);
    broadcastCcMgrUpgradeAvailable({
      hostId: p.hostId,
      available: {
        currentVersion: p.currentVersion,
        availableVersion: p.availableVersion,
      },
      agent: p.agent,
    });
  }

  function clearAll() {
    for (const [id, entry] of pendingUpgrade) {
      for (const agent of Object.keys(entry) as PendingAgent[]) {
        broadcastCcMgrUpgradeAvailable({ hostId: id, available: null, agent });
      }
    }
    pendingUpgrade.clear();
  }

  return { listPendingCcMgrUpgrades, getPendingCcMgrUpgrade, dismissPendingCcMgrUpgrade, setPending, clearAll };
}

export function createSshUpgradeSessions() {
  const active = new Map<string, number>();
  return {
    has(sessionId?: string | null) { return !!sessionId && active.has(sessionId); },
    async run<T>(sessionId: string | undefined, upgrade: () => Promise<T>) {
      if (!sessionId) return upgrade();
      active.set(sessionId, (active.get(sessionId) ?? 0) + 1);
      try {
        return await upgrade();
      } finally {
        const remaining = active.get(sessionId)! - 1;
        if (remaining) active.set(sessionId, remaining);
        else active.delete(sessionId);
      }
    },
  };
}
