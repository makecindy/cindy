import { runDesktopProviderWork } from './writeBarrierCore.js';
import { isDesktopProviderGroupHostOwned } from './hostOwnedGroup.desktop.js';
import { hostOwnedGroupWrite } from './hostOwnedGroupCore.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

interface SessionPrefsFile {
  autoRebalance: Record<string, number>;
  disabledRebalance: Record<string, number>;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const MAX_PROVIDER_GROUP_SESSION_PREFS = 4000;

function prune(sessions: Record<string, number>): Record<string, number> {
  const entries = Object.entries(sessions);
  if (entries.length <= MAX_PROVIDER_GROUP_SESSION_PREFS) return sessions;
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, MAX_PROVIDER_GROUP_SESSION_PREFS));
}

function normalizeSessions(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [sessionId, at] of Object.entries(value)) {
      if (SESSION_ID_PATTERN.test(sessionId) && typeof at === 'number' && Number.isFinite(at) && at > 0) out[sessionId] = at;
    }
  }
  return prune(out);
}

function normalize(raw: unknown): SessionPrefsFile {
  const value = raw as Partial<SessionPrefsFile> | null;
  return {
    autoRebalance: normalizeSessions(value?.autoRebalance),
    disabledRebalance: normalizeSessions(value?.disabledRebalance),
  };
}

const store = createOverrideSettingsFile<SessionPrefsFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-session-prefs.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { autoRebalance: {}, disabledRebalance: {} },
  normalize,
  log: desktopMakerLogger.child('provider-group-session-prefs'),
  label: 'provider-group-session-prefs',
  maxBytes: 512 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
});

const updateAtomically = hostOwnedGroupWrite(
  isDesktopProviderGroupHostOwned,
  (...args: Parameters<typeof store.updateAtomic>) => runDesktopProviderWork(() => store.updateAtomic(...args)),
);


export function readProviderGroupAutoRebalance(sessionId: string): boolean {
  if (!SESSION_ID_PATTERN.test(sessionId)) return false;
  store.invalidateIfChanged();
  return store.read().autoRebalance[sessionId] !== undefined;
}

export async function writeProviderGroupAutoRebalance(sessionId: string, now: number = Date.now()): Promise<void> {
  if (!SESSION_ID_PATTERN.test(sessionId)) return;
  await updateAtomically(({ value }) => ({ ...value, autoRebalance: prune({ ...value.autoRebalance, [sessionId]: now }) }));
}

export function readProviderGroupRebalanceDisabled(sessionId: string): boolean {
  if (!SESSION_ID_PATTERN.test(sessionId)) return false;
  store.invalidateIfChanged();
  return store.read().disabledRebalance[sessionId] !== undefined;
}

export async function writeProviderGroupRebalanceEnabled(sessionId: string, enabled: boolean, now = Date.now()): Promise<void> {
  if (!SESSION_ID_PATTERN.test(sessionId)) return;
  await updateAtomically(({ value }) => {
    const disabledRebalance = { ...value.disabledRebalance };
    if (enabled) delete disabledRebalance[sessionId];
    else disabledRebalance[sessionId] = now;
    return { ...value, disabledRebalance: prune(disabledRebalance) };
  });
}
