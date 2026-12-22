const INSTALL_VINTAGE_KEY = 'cc-agent.sidebar.installVintage.v1';

const LEGACY_USAGE_KEYS = [
  'cc-agent.lastChatView.v1',
  'cc-agent.lastDocView.v1',
  'cc-agent.sidebar.collapsedProjects',
  'cc-agent.sidebar.collapsedAutomationGroups',
  'cc-agent.sidebar.pinnedSessionOrder',
  'cc-agent.sidebar.filter.projects',
  'cc-agent.sidebar.filter.manualProjectOrder',
  'sidebar.cardMode',
] as const;

const OWNER_CLAIM_KEY = 'cc-agent.sidebar.identityOwnerClaim.v1';

function claimEnvelopeCapturedLegacyData(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const record = parsed as {
      version?: unknown;
      ownerId?: unknown;
      legacy?: { values?: unknown };
    };
    if (record.version !== 1 || typeof record.ownerId !== 'string' || record.ownerId.length === 0) {
      return false;
    }
    if (!Object.hasOwn(record, 'legacy')) return true;
    const values = record.legacy?.values;
    if (values == null || typeof values !== 'object') return false;
    return Object.values(values).some((value) => value != null);
  } catch {
    return false;
  }
}

export type SidebarInstallVintage = 'legacy' | 'fresh';

let memoized: SidebarInstallVintage | null = null;
let inferredFreshThisRun = false;

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function hasLegacyUsageTrace(storage: Storage): boolean {
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key == null) continue;
    if (LEGACY_USAGE_KEYS.some((base) => key === base || key.startsWith(`${base}.owner.`))) {
      return true;
    }
  }
  try {
    const claim = storage.getItem(OWNER_CLAIM_KEY);
    if (claim != null && claimEnvelopeCapturedLegacyData(claim)) return true;
  } catch {
  }
  return false;
}

export function getSidebarInstallVintage(): SidebarInstallVintage {
  if (memoized !== null) return memoized;
  const storage = safeStorage();
  if (!storage) return (memoized = 'fresh');

  try {
    const stored = storage.getItem(INSTALL_VINTAGE_KEY);
    if (stored === 'legacy' || stored === 'fresh') return (memoized = stored);
  } catch {
    return (memoized = 'fresh');
  }

  const vintage: SidebarInstallVintage = hasLegacyUsageTrace(storage) ? 'legacy' : 'fresh';
  inferredFreshThisRun = vintage === 'fresh';
  try {
    storage.setItem(INSTALL_VINTAGE_KEY, vintage);
  } catch {
  }
  return (memoized = vintage);
}

export function isFirstRunOfFreshInstall(): boolean {
  getSidebarInstallVintage();
  return inferredFreshThisRun;
}

export const __testing = {
  INSTALL_VINTAGE_KEY,
  LEGACY_USAGE_KEYS,
  OWNER_CLAIM_KEY,
  resetMemo(): void {
    memoized = null;
    inferredFreshThisRun = false;
  },
};
