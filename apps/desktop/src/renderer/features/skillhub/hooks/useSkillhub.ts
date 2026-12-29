import { useEffect, useMemo, useState } from 'react';
import { skillhubCatalogKey } from '../../../../shared/skillhubCatalog';
import { syncUninstallCleanupNotices, resetUninstallCleanupNotices } from '../lib/uninstallCleanupNotifications';
import { invalidateSkillSyncRequests, registerSyncStoreSetters } from './useSkillSync';
import { useSkillhubTarget } from '../SkillhubTargetContext';

interface SkillhubProject {
  projectRoot: string;
  hash: string;
  displayName: string;
}

export interface SkillhubState {
  skills: SkillhubSkill[];
  sources: SkillhubSourceReport[];
  loading: boolean;
  error: string | null;
  projects: SkillhubProject[];
  bootstrapped: boolean;
  learnSkillEnabled: boolean;
  syncResults: Map<string, SkillhubSyncResult>;
  syncError: string | null;
  availableUninstalledCount: number;
}

interface LocalSkillhubState extends SkillhubState {
  marketSyncSkills: SkillhubSkill[];
}

let state: LocalSkillhubState = {
  skills: [],
  marketSyncSkills: [],
  sources: [],
  loading: false,
  error: null,
  projects: [],
  bootstrapped: false,
  learnSkillEnabled: true,
  syncResults: new Map(),
  syncError: null,
  availableUninstalledCount: 0,
};

const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

function setState(patch: Partial<LocalSkillhubState>): void {
  state = { ...state, ...patch };
  notify();
}

let scanRequestId = 0;
let latestScan: { id: number; promise: Promise<SkillhubSkill[]> } | null = null;

export function refresh(): Promise<SkillhubSkill[]> {
  return scanSkills(false);
}

function rescan(): Promise<SkillhubSkill[]> {
  if (state.loading && latestScan) return latestScan.promise;
  return scanSkills(true);
}

function scanSkills(manual: boolean): Promise<SkillhubSkill[]> {
  const myId = ++scanRequestId;
  const promise = (async (): Promise<SkillhubSkill[]> => {
    setState({ loading: true, error: null });
    try {
      const result = await window.electronAPI.skillhub.scan({
        projects: state.projects.map((p) => ({ projectRoot: p.projectRoot, hash: p.hash })),
      });
      if (myId !== scanRequestId) {
        return latestScan?.id === scanRequestId ? latestScan.promise : state.skills;
      }
      const learnSkillEnabled = typeof result.learnSkillEnabled === 'boolean'
        ? result.learnSkillEnabled
        : state.learnSkillEnabled;
      const skills = result.skills ?? [];
      const sources = result.sources ?? [];
      const unscopedFailure = manual && skills.length === 0 && sources.every(
        ({ path, projectRoot, status }) => !path && !projectRoot && status.state === 'error',
      ) ? sources[0]?.status : undefined;
      if (result.success && unscopedFailure?.state !== 'error') {
        syncUninstallCleanupNotices(result.pendingCleanups ?? [], refresh);
        setState({
          skills,
          ...(!manual ? { marketSyncSkills: skills } : {}),
          sources,
          loading: false,
          bootstrapped: true,
          learnSkillEnabled,
        });
        return skills;
      }
      setState({
        error: unscopedFailure?.state === 'error' ? unscopedFailure.message : result.error ?? 'scan failed with no error message',
        loading: false,
        bootstrapped: true,
        learnSkillEnabled,
      });
      return state.skills;
    } catch (err) {
      if (myId !== scanRequestId) {
        return latestScan?.id === scanRequestId ? latestScan.promise : state.skills;
      }
      setState({
        error: err instanceof Error ? err.message : String(err),
        loading: false,
        bootstrapped: true,
      });
      return state.skills;
    }
  })();
  latestScan = { id: myId, promise };
  return promise;
}

let batchDepth = 0;

export async function refreshOnceAfter<T>(change: () => Promise<T>): Promise<T> {
  batchDepth += 1;
  try {
    return await change();
  } finally {
    batchDepth -= 1;
    if (batchDepth === 0) await refresh();
  }
}

export function syncProjects(projects: SkillhubProject[]): void {
  const prev = state.projects;
  if (prev.length === projects.length) {
    let identical = true;
    for (let i = 0; i < prev.length; i++) {
      if (prev[i].projectRoot !== projects[i].projectRoot || prev[i].hash !== projects[i].hash) {
        identical = false;
        break;
      }
    }
    if (identical) return;
  }
  state = { ...state, projects };
  notify();
  void refresh();
}

let bootstrapped = false;
let activeDataOwnerId: string | null | undefined;
export function bootstrapSkillhub(): void {
  if (bootstrapped) return;
  bootstrapped = true;
  void refresh();
}

export function setSyncResults(
  results: SkillhubSyncResult[],
  availableUninstalledCount?: number,
): void {
  const map = new Map<string, SkillhubSyncResult>();
  for (const r of results) map.set(skillhubCatalogKey(r.name, r.catalogScope), r);
  setState({
    syncResults: map,
    syncError: null,
    ...(typeof availableUninstalledCount === 'number' ? { availableUninstalledCount } : {}),
  });
}

export function mergeSyncResults(results: SkillhubSyncResult[]): void {
  const map = new Map(state.syncResults);
  for (const r of results) map.set(skillhubCatalogKey(r.name, r.catalogScope), r);
  setState({ syncResults: map });
}

export function setSyncError(err: string | null): void {
  setState({ syncError: err });
}

export function reset(): void {
  resetUninstallCleanupNotices();
  scanRequestId += 1;
  latestScan = null;
  invalidateSkillSyncRequests();
  bootstrapped = false;
  state = {
    skills: [],
    marketSyncSkills: [],
    sources: [],
    loading: false,
    error: null,
    projects: [],
    bootstrapped: false,
    learnSkillEnabled: true,
    syncResults: new Map(),
    syncError: null,
    availableUninstalledCount: 0,
  };
  notify();
}

export function setSkillhubDataOwner(dataOwnerId: string | null): void {
  if (activeDataOwnerId === dataOwnerId) return;
  activeDataOwnerId = dataOwnerId;
  reset();
}

let authListenerUnsubscribe: (() => void) | null = null;
let localStateListenerUnsubscribe: (() => void) | null = null;

function ensureAuthListener(): void {
  if (!localStateListenerUnsubscribe && window.electronAPI.skillhub.onLocalStateChanged) {
    localStateListenerUnsubscribe = window.electronAPI.skillhub.onLocalStateChanged(() => {
      if (batchDepth === 0) void refresh();
    });
  }
  if (authListenerUnsubscribe) return;
  authListenerUnsubscribe = window.electronAPI.onAuthStateChange((authState) => {
    setSkillhubDataOwner(authState.dataOwnerId);
  });
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    resetUninstallCleanupNotices();
    authListenerUnsubscribe?.();
    localStateListenerUnsubscribe?.();
    authListenerUnsubscribe = null;
    localStateListenerUnsubscribe = null;
    scanRequestId += 1;
    latestScan = null;
    listeners.clear();
  });
}

registerSyncStoreSetters({ setSyncResults, mergeSyncResults, setSyncError });

interface UseSkillhubReturn extends LocalSkillhubState {
  rescan: () => Promise<SkillhubSkill[]>;
  refresh: () => Promise<SkillhubSkill[]>;
}

export function useSkillhub(): UseSkillhubReturn {
  const target = useSkillhubTarget();
  const [snapshot, setSnapshot] = useState(state);

  useEffect(() => {
    if (target) return;
    ensureAuthListener();
    const sync = () => setSnapshot(state);
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
    };
  }, [target === null]);

  return {
    ...(target?.state ?? snapshot),
    marketSyncSkills: target?.state.skills ?? snapshot.marketSyncSkills,
    rescan: target ? target.rescan : rescan,
    refresh: target?.refresh ?? refresh,
  };
}

export type { SkillhubProject };

const LAST_ENTRY_KEY = 'skillhub.lastEntryId.v1';

export function getLastEntryId(): string | null {
  try {
    return localStorage.getItem(LAST_ENTRY_KEY);
  } catch {
    return null;
  }
}

export function setLastEntryId(id: string): void {
  try {
    localStorage.setItem(LAST_ENTRY_KEY, id);
  } catch {
  }
}

export function clearLastEntryId(): void {
  try {
    localStorage.removeItem(LAST_ENTRY_KEY);
  } catch {
  }
}


const HISTORY_KEY = 'skillhub.navHistory.v1';

export function clearHistory(): void {
  try {
    sessionStorage.removeItem(HISTORY_KEY);
  } catch {
  }
}

export function useSkillhubBadgeCount(): number {
  const { availableUninstalledCount } = useSkillhub();
  return availableUninstalledCount;
}

export function useInstallsByName(
  skillName: string | null,
): {
  installs: Array<{ skill: SkillhubSkill; entry: StoredInstall }>;
  loading: boolean;
} {
  const { skills, loading } = useSkillhub();
  const installs = useMemo(() => {
    if (!skillName) return [];
    return skills
      .filter(
        (s): s is SkillhubSkill & { registryEntry: StoredInstall } =>
          s.kind === 'skill' && s.name === skillName && s.registryEntry !== null,
      )
      .map((s) => ({ skill: s, entry: s.registryEntry }));
  }, [skills, skillName]);
  return { installs, loading };
}
