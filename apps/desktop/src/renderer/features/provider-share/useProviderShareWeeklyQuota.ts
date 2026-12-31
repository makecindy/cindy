import { createContext, useContext, useEffect, useState } from 'react';
import type { ProviderShareReceived } from '@cindy/device-link';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { parsePluginQuotaWindowLabel } from '@cindy/maker-shared/plugin-engine-quota';
import { isGeminiModel } from '@cindy/model-providers/model-identity';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { watchScreenLock } from '@/hooks/screenLock';
import { isShortQuotaWindow } from '@cindy/maker-shared/quota-pool-math';
import {
  combineWeeklyWithShortWindow,
  weeklyQuota,
  type ProviderWeeklyQuota,
} from '@/components/new-chat/useProviderWeeklyQuota';
import { providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';
import type { ProviderShareInsights } from '../../../shared/providerShareInsights';
import { useProviderShareReceived } from './providerShareStore';

export const ProviderShareQuotaViewingContext = createContext(true);

function shareIdentity(share: ProviderShareReceived | undefined): string {
  return share
    ? JSON.stringify([
        share.shareId,
        share.memberId,
        share.status,
        share.hostCapable,
        share.providerId,
        share.providerLabel,
      ])
    : '';
}

type ShareQuotaWindows = {
  weekly: ProviderWeeklyQuota;
  short: { usedPercent: number; resetsAt: number | null } | null;
};

function shareWindowPoolKey(window: { label: string | null; models?: string[] }): string | null {
  const group = parsePluginQuotaWindowLabel(window.label ?? '').groupName?.trim().toLowerCase();
  if (group) return `group:${group}`;
  if (window.models && window.models.length > 0) {
    const ids = [...new Set(window.models.map((id) => id.trim().toLowerCase()).filter(Boolean))].sort();
    if (ids.length > 0) return `models:${ids.join('\u0000')}`;
  }
  return null;
}

function isGeminiShareWindow(window: { label: string | null; models?: string[] }): boolean {
  const group = parsePluginQuotaWindowLabel(window.label ?? '').groupName ?? '';
  if (/\bgemini\b/i.test(group)) return true;
  return Boolean(
    window.models?.some((id) => isGeminiModel({ id: id.slice(id.lastIndexOf('/') + 1) })),
  );
}

function sameShareWindowPool(
  weeklyWindow: { label: string | null; models?: string[] },
  candidate: { label: string | null; models?: string[] },
): boolean {
  const weekKey = shareWindowPoolKey(weeklyWindow);
  const candidateKey = shareWindowPoolKey(candidate);
  if (weekKey === null || candidateKey === null) return weekKey === candidateKey;
  if (weekKey === candidateKey) return true;
  if (weeklyWindow.models?.length && candidate.models?.length) {
    const allowed = new Set(weeklyWindow.models);
    return candidate.models.some((id) => allowed.has(id));
  }
  return false;
}

function readQuotaWindows(view: ProviderShareInsights, isAntigravity: boolean): ShareQuotaWindows | null {
  if (
    !view.capabilities.quota ||
    view.status.quota !== 'ready' ||
    view.quota?.group !== false ||
    view.quota.accounts.length !== 1
  )
    return null;
  const account = view.quota.accounts[0];
  if (account.state !== 'ready' || account.balance) return null;
  const nowMs = Date.now();
  const liveWindows = account.windows.filter(
    (item) => item.resetsAt === null || item.resetsAt > nowMs,
  );
  const liveWeeks = liveWindows.filter((item) => item.kind === 'week');
  const window = isAntigravity
    ? liveWeeks.find(isGeminiShareWindow)
      ?? (liveWeeks.some((item) => shareWindowPoolKey(item) !== null) ? undefined : liveWeeks[0])
    : liveWeeks[0];
  if (!window) return null;
  const weekly = weeklyQuota(
    100 - window.remainingPercent,
    window.resetsAt === null ? null : window.resetsAt / 1000,
    nowMs,
  );
  if (!weekly) return null;
  const shortWindow = liveWindows.find(
    (item) =>
      isShortQuotaWindow({ kind: item.kind, windowMinutes: item.windowMinutes ?? 0 })
      && sameShareWindowPool(window, item),
  );
  return {
    weekly,
    short: shortWindow ? {
      usedPercent: 100 - shortWindow.remainingPercent,
      resetsAt: shortWindow.resetsAt === null ? null : shortWindow.resetsAt / 1000,
    } : null,
  };
}

const RECHECK_MS = 5_000;
type Entry = {
  owner: ReturnType<typeof getDataOwnerGeneration>;
  identity: string;
  hostOnline: boolean;
  readNotBefore: number;
  quota: ShareQuotaWindows | null;
  lastRead: number;
  revision: number;
  pending: Promise<void> | null;
  listeners: Set<() => void>;
  expiry: ReturnType<typeof setTimeout> | null;
};
const entries = new Map<string, Entry>();
let cacheOwner = getDataOwnerGeneration();

function clear(entry: Entry): void {
  entry.revision++;
  entry.quota = null;
  entry.pending = null;
  for (const notify of entry.listeners) notify();
}

function entryFor(shareId: string, identity: string, hostOnline: boolean): Entry {
  if (!isDataOwnerGenerationCurrent(cacheOwner)) {
    for (const entry of entries.values()) if (entry.expiry) clearTimeout(entry.expiry);
    entries.clear();
    cacheOwner = getDataOwnerGeneration();
  }
  const key = JSON.stringify([cacheOwner.dataOwnerId, shareId]);
  let entry = entries.get(key);
  if (!entry || entry.identity !== identity) {
    if (entry?.expiry) clearTimeout(entry.expiry);
    entry = {
      owner: cacheOwner, identity, hostOnline, readNotBefore: 0, quota: null, lastRead: -Infinity, revision: 0,
      pending: null, listeners: new Set(), expiry: null,
    };
    entries.set(key, entry);
  } else if (entry.hostOnline !== hostOnline) {
    entry.hostOnline = hostOnline;
    entry.readNotBefore = hostOnline && !entry.quota && !entry.pending
      ? Math.max(Date.now(), entry.lastRead + RECHECK_MS) + 500 + Math.floor(Math.random() * 1_500)
      : 0;
  }
  return entry;
}

export function useProviderShareQuotaViewing(viewing: boolean): void {
  useEffect(() => {
    const clearUnused = () => {
      for (const entry of entries.values()) if (!entry.listeners.size) clear(entry);
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') clearUnused();
    };
    if (!viewing) clearUnused();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      queueMicrotask(clearUnused);
    };
  }, [viewing]);
}

export function useProviderShareWeeklyQuota(deviceId: string): ProviderWeeklyQuota | null {
  useOptionalAuthUser();
  const viewing = useContext(ProviderShareQuotaViewingContext);
  const { received } = useProviderShareReceived();
  const shareId = providerShareIdOfAgentDeviceId(deviceId);
  const share = received.find((item) => item.shareId === shareId);
  const isAntigravity = Boolean(share && isAntigravityProviderId(share.providerId, share.providerLabel));
  const identity = shareIdentity(share);
  const available = share?.status === 'active' && share.hostCapable;
  const entry = shareId ? entryFor(shareId, identity, share?.hostOnline === true) : null;
  const [, rerender] = useState(0);

  useEffect(() => {
    if (!entry || !shareId) return;
    if (!viewing || !available) {
      clear(entry);
      return;
    }
    let alive = true;
    let valid = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const notify = () => rerender((value) => value + 1);
    entry.listeners.add(notify);
    if (entry.expiry) clearTimeout(entry.expiry);
    entry.expiry = null;
    const current = () => alive && valid && isDataOwnerGenerationCurrent(entry.owner);
    let readOwed = false;
    const lock = watchScreenLock(() => {
      if (readOwed) load();
    });
    const loadWhenDue = () => {
      if (lock.locked()) readOwed = true;
      else load();
    };
    const load = () => {
      if (timer) clearTimeout(timer);
      readOwed = false;
      if (!current()) return;
      if (document.visibilityState === 'hidden') { clear(entry); return; }
      const remaining = Math.max(entry.readNotBefore, entry.lastRead + RECHECK_MS) - Date.now();
      if (remaining > 0) {
        timer = setTimeout(loadWhenDue, remaining);
        return;
      }
      if (!entry.pending) {
        entry.lastRead = Date.now();
        const revision = entry.revision;
        const accept = () => entry.revision === revision &&
          isDataOwnerGenerationCurrent(entry.owner) && entry.listeners.size > 0 &&
          document.visibilityState !== 'hidden';
        const request = window.electronAPI.providerShare.command({
          action: 'insights', shareId, includeUsage: false,
        }).then((view) => {
          if (accept()) entry.quota = readQuotaWindows(view, isAntigravity);
        }).catch(() => {
          if (accept()) entry.quota = null;
        }).finally(() => {
          if (entry.pending === request) {
            entry.pending = null;
            entry.lastRead = Date.now();
            for (const listener of entry.listeners) listener();
          }
        });
        entry.pending = request;
      }
      void entry.pending.finally(() => {
        if (current()) {
          if (timer) clearTimeout(timer);
          timer = setTimeout(loadWhenDue, Math.max(0, RECHECK_MS - (Date.now() - entry.lastRead)));
        }
      });
    };
    const off = window.electronAPI.providerShare.onReceivedChanged((shares) => {
      const next = shareIdentity(shares.find((item) => item.shareId === shareId));
      if (next !== identity) {
        valid = false;
        if (timer) clearTimeout(timer);
        clear(entry);
      } else if (!valid) {
        valid = true;
        load();
      }
    });
    const visibility = () => {
      if (timer) clearTimeout(timer);
      clear(entry);
      if (document.visibilityState !== 'hidden') load();
    };
    document.addEventListener('visibilitychange', visibility);
    load();
    return () => {
      alive = false;
      off();
      lock.stop();
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      entry.listeners.delete(notify);
      if (!entry.listeners.size) {
        entry.expiry = setTimeout(() => {
          clear(entry);
          const key = JSON.stringify([entry.owner.dataOwnerId, shareId]);
          if (entries.get(key) === entry) entries.delete(key);
        }, RECHECK_MS);
      }
    };
  }, [available, entry, identity, isAntigravity, shareId, viewing]);

  if (!viewing || !available || !entry?.quota || !isDataOwnerGenerationCurrent(entry.owner) ||
      document.visibilityState === 'hidden') return null;
  const { weekly, short } = entry.quota;
  const nowMs = Date.now();
  return combineWeeklyWithShortWindow(
    weeklyQuota(weekly.usedPercent, weekly.resetsAt, nowMs),
    short?.usedPercent,
    short?.resetsAt ?? null,
    nowMs,
  );
}
