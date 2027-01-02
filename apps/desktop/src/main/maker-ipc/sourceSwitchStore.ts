import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

const MAX_ENTRIES = 2000;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_ID = /^[A-Za-z0-9_-]{1,80}$/;
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,80}$/;

export interface SourceSwitchFile {
  switches: Record<string, { providerId: string; atMs: number }>;
}

export function normalizeSourceSwitchFile(raw: unknown): SourceSwitchFile {
  const switches = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { switches?: unknown }).switches : undefined;
  if (!switches || typeof switches !== 'object' || Array.isArray(switches)) return { switches: {} };
  const oldest = Date.now() - MAX_AGE_MS;
  const kept = Object.entries(switches as Record<string, unknown>)
    .flatMap(([sessionId, entry]) => {
      const value = entry as { providerId?: unknown; atMs?: unknown };
      const atMs = typeof value?.atMs === 'number' && Number.isFinite(value.atMs) ? value.atMs : 0;
      return SESSION_ID.test(sessionId) && typeof value?.providerId === 'string'
        && PROVIDER_ID.test(value.providerId) && atMs >= oldest
        ? [[sessionId, { providerId: value.providerId, atMs }] as const] : [];
    })
    .sort((left, right) => right[1].atMs - left[1].atMs)
    .slice(0, MAX_ENTRIES);
  return { switches: Object.fromEntries(kept) };
}

let fileStore: ReturnType<typeof createOverrideSettingsFile<SourceSwitchFile>> | undefined;
function file(): ReturnType<typeof createOverrideSettingsFile<SourceSwitchFile>> {
  fileStore ??= createOverrideSettingsFile<SourceSwitchFile>({
    filePath: () => ownerScopedUserDataPath('codex-source-switch.json'),
    scopeKey: activeOwnerScopeKey,
    defaults: { switches: {} },
    normalize: normalizeSourceSwitchFile,
    log: desktopMakerLogger,
    label: 'codex-source-switch',
    maxBytes: 1024 * 1024,
    preserveUnreadableFile: false,
    logLoadedValue: false,
  });
  return fileStore;
}

export async function recordSourceSwitch(sessionId: string, providerId: string | null): Promise<void> {
  if (!SESSION_ID.test(sessionId) || !providerId || !PROVIDER_ID.test(providerId)) return;
  const atMs = Date.now();
  await file().updateAtomic(({ value }) => ({
    switches: { ...value.switches, [sessionId]: { providerId, atMs } },
  }));
}

export async function recordSourceSwitchBestEffort(sessionId: string, providerId: string | null): Promise<void> {
  try {
    await recordSourceSwitch(sessionId, providerId);
  } catch (error) {
    desktopMakerLogger.warn('codex source switch record failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function matchesSourceSwitch(sessionId: string, providerId: string | null): boolean {
  if (!SESSION_ID.test(sessionId) || !providerId) return false;
  const store = file();
  store.invalidateIfChanged();
  const recorded = store.read().switches[sessionId];
  return recorded?.providerId === providerId && Date.now() - recorded.atMs < MAX_AGE_MS;
}

export async function consumeSourceSwitch(sessionId: string): Promise<void> {
  if (!SESSION_ID.test(sessionId)) return;
  await file().updateAtomic(({ value }) => {
    if (!(sessionId in value.switches)) return null;
    const switches = { ...value.switches };
    delete switches[sessionId];
    return { switches };
  });
}
