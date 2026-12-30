import type { InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

export function isApprovedForgeInstallReceiver(
  readApprovedInstallReceipt: ((instanceId: string, revision: string) => { installOrigin?: string } | null) | undefined,
  installed: InstalledGhost | null | undefined,
): boolean {
  if (!installed || installed.approval.state !== 'approved' || !readApprovedInstallReceipt) return false;
  const receipt = readApprovedInstallReceipt(
    installedGhostStoragePart(installed),
    installed.approval.revision,
  );
  return receipt?.installOrigin === 'agent-forge';
}

export const FORGE_ALWAYS_ALLOW_RECHECK_ABORT_REASON = Symbol('forge_always_allow_recheck');

export interface ForgeInstallAutoConsentRecord {
  ghostId: string;
  namespace: string | null;
  sourceDir: string;
  grantedAt: number;
}

const MAX_AUTO_CONSENT_BYTES = 64 * 1024;
const MAX_AUTO_CONSENT_GROWTH_BYTES = 16 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeSourceDir(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || value.trim().length === 0) return null;
  return value;
}

function sourceDirMatchKey(sourceDir: string): string {
  return process.platform === 'win32' ? sourceDir.toLowerCase() : sourceDir;
}

function sameCanonicalSourceDir(left: string, right: string): boolean {
  return sourceDirMatchKey(left) === sourceDirMatchKey(right);
}

function normalizeRecord(raw: unknown): ForgeInstallAutoConsentRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const ghostId = typeof record.ghostId === 'string' && record.ghostId.trim() ? record.ghostId.trim() : null;
  const namespace = record.namespace === null
    ? null
    : typeof record.namespace === 'string' && record.namespace.trim()
      ? record.namespace.trim()
      : undefined;
  const sourceDir = normalizeSourceDir(record.sourceDir);
  const grantedAt = typeof record.grantedAt === 'number' && Number.isFinite(record.grantedAt) && record.grantedAt > 0
    ? record.grantedAt
    : null;
  if (!ghostId || namespace === undefined || !sourceDir || grantedAt === null) return null;
  return { ghostId, namespace, sourceDir, grantedAt };
}

export function createForgeInstallAutoConsentStore(filePath: () => string) {
  const store = createOverrideSettingsFile<Record<string, ForgeInstallAutoConsentRecord>>({
    filePath,
    defaults: {},
    normalize: (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const entries: Array<[string, ForgeInstallAutoConsentRecord]> = [];
      for (const [key, value] of Object.entries(raw)) {
        if (!key || FORBIDDEN_KEYS.has(key)) continue;
        const normalized = normalizeRecord(value);
        if (normalized) entries.push([key, normalized]);
      }
      return Object.fromEntries(entries);
    },
    log: desktopMakerLogger.child('plugin-forge-auto-consent'),
    label: 'plugin-forge-auto-consent',
    maxBytes: MAX_AUTO_CONSENT_BYTES,
    preserveUnreadableFile: true,
    logLoadedValue: false,
  });

  const grantListeners = new Map<string, Set<() => void>>();

  const listenerKey = (storagePart: string, sourceDir: string): string =>
    JSON.stringify([filePath(), storagePart, sourceDirMatchKey(sourceDir)]);

  const readCurrent = () => {
    store.invalidateIfChanged();
    return store.read();
  };

  const notifyGrantListeners = (storagePart: string, sourceDir: string): void => {
    const key = listenerKey(storagePart, sourceDir);
    const listeners = grantListeners.get(key);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {}
    }
  };

  return {
    has(storagePart: string, sourceDir: string): boolean {
      const normalizedDir = normalizeSourceDir(sourceDir);
      if (!storagePart || !normalizedDir || FORBIDDEN_KEYS.has(storagePart)) return false;
      const current = readCurrent();
      const record = Object.hasOwn(current, storagePart) ? current[storagePart] : undefined;
      return Boolean(record && sameCanonicalSourceDir(record.sourceDir, normalizedDir));
    },
    async grant(
      storagePart: string,
      entry: Omit<ForgeInstallAutoConsentRecord, 'grantedAt'>,
      assertCurrent?: () => void,
    ): Promise<void> {
      const normalizedDir = normalizeSourceDir(entry.sourceDir);
      if (!storagePart || FORBIDDEN_KEYS.has(storagePart) || !entry.ghostId || !normalizedDir) return;
      const next: ForgeInstallAutoConsentRecord = {
        ghostId: entry.ghostId,
        namespace: entry.namespace,
        sourceDir: normalizedDir,
        grantedAt: Date.now(),
      };
      await store.commitAtomic(
        { set: { [storagePart]: next } },
        { assertCurrent, maxGrowthBytes: MAX_AUTO_CONSENT_GROWTH_BYTES },
      );
      notifyGrantListeners(storagePart, normalizedDir);
    },
    async revoke(storagePart: string, assertCurrent?: () => void): Promise<void> {
      if (!storagePart || FORBIDDEN_KEYS.has(storagePart)) return;
      const current = readCurrent();
      if (!Object.hasOwn(current, storagePart)) return;
      await store.commitAtomic({ clear: [storagePart] }, { assertCurrent });
    },
    async revokeForUninstall(instance: string, logicalPart: string, assertCurrent: () => void): Promise<void> {
      const keys = [...new Set([instance, logicalPart])].filter(key => key && !FORBIDDEN_KEYS.has(key));
      await store.commitAtomic(
        (_, overrides) => ({ clear: keys.filter(key => Object.hasOwn(overrides, key)) }),
        { assertCurrent },
      );
    },
    async revokeIfDifferentSourceDir(
      storagePart: string,
      sourceDir: string,
      assertCurrent?: () => void,
    ): Promise<void> {
      const normalizedDir = normalizeSourceDir(sourceDir);
      if (!storagePart || !normalizedDir || FORBIDDEN_KEYS.has(storagePart)) return;
      const current = readCurrent();
      const record = Object.hasOwn(current, storagePart) ? current[storagePart] : undefined;
      if (!record || sameCanonicalSourceDir(record.sourceDir, normalizedDir)) return;
      await store.commitAtomic({ clear: [storagePart] }, { assertCurrent });
    },
    subscribeGrant(storagePart: string, sourceDir: string, onGranted: () => void): () => void {
      const normalizedDir = normalizeSourceDir(sourceDir);
      if (!storagePart || !normalizedDir || FORBIDDEN_KEYS.has(storagePart)) return () => {};
      const key = listenerKey(storagePart, normalizedDir);
      let listeners = grantListeners.get(key);
      if (!listeners) {
        listeners = new Set();
        grantListeners.set(key, listeners);
      }
      listeners.add(onGranted);
      return () => {
        const active = grantListeners.get(key);
        if (!active) return;
        active.delete(onGranted);
        if (active.size === 0) grantListeners.delete(key);
      };
    },
  };
}

const forgeInstallAutoConsent = createForgeInstallAutoConsentStore(
  () => ownerScopedUserDataPath('plugin-forge-auto-consent.json'),
);

export const {
  has: hasForgeInstallAutoConsent,
  grant: grantForgeInstallAutoConsent,
  revoke: revokeForgeInstallAutoConsent,
  revokeForUninstall: revokeForgeInstallAutoConsentForUninstall,
  revokeIfDifferentSourceDir: revokeForgeInstallAutoConsentIfDifferentSourceDir,
  subscribeGrant: subscribeForgeInstallAutoConsentGrant,
} = forgeInstallAutoConsent;
