import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '../contexts/dataOwnerGeneration';

interface PendingUpgrade {
  currentVersion: string;
  availableVersion: string;
  agent: 'cc' | 'pi';
}

const state = new Map<string, PendingUpgrade>();
const listeners = new Set<() => void>();

function hostAgentKey(hostId: string, agent: string): string {
  return `${hostId}:${agent}`;
}

const inflightUpgradeSessions = new Set<string>();
export function isSessionUpgrading(sessionId: string): boolean {
  return inflightUpgradeSessions.has(sessionId);
}
function setInflightUpgrade(sessionId: string | undefined, inflight: boolean): void {
  if (!sessionId) return;
  if (inflight) inflightUpgradeSessions.add(sessionId);
  else inflightUpgradeSessions.delete(sessionId);
}

function notify(): void {
  listeners.forEach((l) => l());
}

function setState(hostId: string, next: PendingUpgrade | null, agent?: 'cc' | 'pi'): void {
  const key = hostAgentKey(hostId, agent ?? next?.agent ?? 'cc');
  if (next === null) {
    if (!state.delete(key)) return;
  } else {
    const prev = state.get(key);
    if (prev && prev.currentVersion === next.currentVersion && prev.availableVersion === next.availableVersion && prev.agent === next.agent) {
      return;
    }
    state.set(key, next);
  }
  notify();
}

function clearState(): void {
  if (state.size === 0) return;
  state.clear();
  notify();
}

export function subscribeCcMgrUpgradeStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCcMgrUpgradeSnapshot(hostId: string, agent: 'cc' | 'pi' = 'cc'): PendingUpgrade | null {
  return state.get(hostAgentKey(hostId, agent)) ?? null;
}

export function installCcMgrUpgradeListener(): () => void {
  let disposed = false;
  const ownerScoped = window.electronAPI?.hostClientMode === true;
  let epoch = 0;
  let changedDuringSnapshot = new Set<string>();
  let snapshotPending = false;
  const isCurrent = (capturedEpoch: number, owner: ReturnType<typeof getDataOwnerGeneration>) =>
    !disposed && capturedEpoch === epoch && (!ownerScoped || isDataOwnerGenerationCurrent(owner));
  const loadSnapshot = () => {
    const capturedEpoch = ++epoch;
    const owner = getDataOwnerGeneration();
    const changed = new Set<string>();
    changedDuringSnapshot = changed;
    snapshotPending = true;
    void window.electronAPI.remoteSsh.ccMgrListPendingUpgrades()
      .then(({ pending }) => {
        if (!isCurrent(capturedEpoch, owner)) return;
        for (const p of pending) {
          if (changed.has(hostAgentKey(p.hostId, p.agent))) continue;
          setState(p.hostId, { currentVersion: p.currentVersion, availableVersion: p.availableVersion, agent: p.agent });
        }
      })
      .catch(() => {})
      .finally(() => {
        if (capturedEpoch !== epoch) return;
        snapshotPending = false;
        changed.clear();
      });
  };
  const unsubscribe = window.electronAPI.remoteSsh.onCcMgrUpgradeAvailable((payload) => {
    if (disposed || (ownerScoped && !getDataOwnerGeneration().dataOwnerId)) return;
    if (snapshotPending) changedDuringSnapshot.add(hostAgentKey(payload.hostId, payload.agent));
    setState(
      payload.hostId,
      payload.available === null ? null : { ...payload.available, agent: payload.agent },
      payload.agent,
    );
  });
  const unsubscribeOwner = ownerScoped
    ? subscribeDataOwnerGeneration(() => {
        if (disposed) return;
        clearState();
        if (getDataOwnerGeneration().dataOwnerId) loadSnapshot();
        else {
          epoch += 1;
          snapshotPending = false;
          changedDuringSnapshot.clear();
        }
      })
    : undefined;

  if (!ownerScoped || getDataOwnerGeneration().dataOwnerId) loadSnapshot();

  return () => {
    disposed = true;
    epoch += 1;
    unsubscribeOwner?.();
    unsubscribe();
  };
}

export async function forceUpgradeCcMgr(hostId: string, sessionId?: string, agent: 'cc' | 'pi' = 'cc'): Promise<{ daemonReady: boolean }> {
  setInflightUpgrade(sessionId, true);
  try {
    const r = await window.electronAPI.remoteSsh.ccMgrForceUpgrade(hostId, sessionId, agent);
    return { daemonReady: r.daemonReady };
  } finally {
    setInflightUpgrade(sessionId, false);
  }
}

export async function dismissCcMgrUpgrade(hostId: string, agent: 'cc' | 'pi' = 'cc'): Promise<void> {
  await window.electronAPI.remoteSsh.ccMgrDismissPendingUpgrade(hostId, agent);
}
