import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useStableCallback } from '@/hooks/useStableCallback';
import { isWindowShown, useWindowShown } from '@/hooks/useWindowVisible';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { readReachedMilestone, tokenMilestoneProgress, type TokenMilestone, type TokenUsageDay } from './usageFireworkMilestones';

const REFRESH_DELAY_MS = 2_000;
const PEER_REFRESH_MS = 60_000;
const HISTORY_REFRESH_MS = 5 * PEER_REFRESH_MS;
const MAX_RETRIES = 2;
const log = createLogger('usageFireworks');

type Progress = ReturnType<typeof tokenMilestoneProgress>;

interface UsageFireworksState {
  progress: Progress | null;
  celebration: TokenMilestone | null;
  celebrationSurface: string | null;
  registerSurface: (id: string) => () => void;
  finishCelebration: (milestone: TokenMilestone) => void;
}

const UsageFireworksContext = createContext<UsageFireworksState | null>(null);

export function useUsageFireworks(): UsageFireworksState | null {
  return useContext(UsageFireworksContext);
}

export function UsageFireworksProvider({ ownerId, generation, children }: {
  ownerId: string;
  generation: number;
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const shown = useWindowShown();
  const reducedMotion = useReducedMotion();
  const storageKey = 'usageFireworks.v1.' + encodeURIComponent(ownerId);
  const [progress, setProgress] = useState<Progress | null>(null);
  const seenMilestone = useRef<TokenMilestone | 0>(0);
  const activeSurface = useRef<string | null>(null);
  const [celebration, setCelebration] = useState<{ milestone: TokenMilestone; surface: string | null } | null>(null);
  const toastId = useRef<string | null>(null);
  const registerSurface = useCallback((id: string) => {
    activeSurface.current = id;
    return () => {
      if (activeSurface.current === id) activeSurface.current = null;
      setCelebration((active) => active?.surface === id ? null : active);
    };
  }, []);
  const announce = useStableCallback((milestone: TokenMilestone) => {
    if (reducedMotion) {
      if (toastId.current) toast.dismiss(toastId.current);
      const tokens = new Intl.NumberFormat(i18n?.resolvedLanguage || i18n?.language).format(milestone);
      toastId.current = toast.info(t('usageHistory.achievements.unlocked', { tokens }), { icon: 'star', duration: 4_000 });
    } else {
      setCelebration({ milestone, surface: activeSurface.current });
    }
  });
  const finishCelebration = useCallback((milestone: TokenMilestone) => {
    setCelebration((active) => active?.milestone === milestone ? null : active);
  }, []);

  useEffect(() => () => {
    if (toastId.current) toast.dismiss(toastId.current);
  }, []);

  useEffect(() => {
    if (!shown || reducedMotion) setCelebration(null);
  }, [shown, reducedMotion]);

  useEffect(() => {
    if (!shown) return;
    const owner = getDataOwnerGeneration();
    if (owner.dataOwnerId !== ownerId || owner.generation !== generation) return;
    const usage = window.electronAPI?.maker?.usage;
    if (!usage) return;
    let closed = false;
    let inFlight = false;
    let pending = false;
    let pendingLive = false;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let baseline: {
      todayKey: string;
      peerVersion?: number;
      days: TokenUsageDay[];
      localTodayTokens: number;
      checkedAt: number;
    } | null = null;
    const isCurrent = () => !closed && isWindowShown() && isDataOwnerGenerationCurrent(owner);

    const schedule = (live: boolean) => {
      if (!isCurrent()) return;
      pending = true;
      pendingLive ||= live;
      if (timer !== undefined || inFlight) return;
      timer = setTimeout(() => {
        timer = undefined;
        const live = pendingLive;
        pending = pendingLive = false;
        void refresh(live);
      }, REFRESH_DELAY_MS);
    };

    const read = async (days: 1 | 'all', device: 'all' | 'local', live: boolean) => {
      const result = await usage.getHistory({ days, modelDays: 1, device, forceRefresh: true }) as UsageHistoryPayload | null;
      if (!isCurrent()) return null;
      if (result?.devicesSyncing) {
        schedule(live);
        return null;
      }
      if (!result || result.stale || !result.todayKey || !Array.isArray(result.days)) {
        throw new Error('Usage snapshot unavailable');
      }
      return result;
    };

    const dayTokens = (days: readonly TokenUsageDay[], day: string): number =>
      days.find((entry) => entry.day === day)?.tokens ?? 0;

    const replaceLocalToday = (
      days: readonly TokenUsageDay[],
      todayKey: string,
      previousLocalTokens: number,
      currentLocalTokens: number,
    ): TokenUsageDay[] | null => {
      const delta = currentLocalTokens - previousLocalTokens;
      if (delta < 0) return null;
      if (delta === 0) return [...days];
      const index = days.findIndex((entry) => entry.day === todayKey);
      if (index < 0) return [...days, { day: todayKey, tokens: delta }];
      return days.map((entry, entryIndex) =>
        entryIndex === index ? { ...entry, tokens: (entry.tokens ?? 0) + delta } : entry,
      );
    };

    const applyProgress = (next: Progress, liveMilestone: TokenMilestone | 0 = 0) => {
      setProgress(next);
      const previousSeen = seenMilestone.current;
      const reached = next.reached;
      const announcement = liveMilestone > previousSeen ? liveMilestone : 0;
      if (reached > seenMilestone.current) seenMilestone.current = reached;
      if (!reached && !announcement) return;
      const record = () => {
        if (!isCurrent()) return;
        let recorded = 0;
        try {
          recorded = readReachedMilestone(localStorage.getItem(storageKey)) ?? 0;
          if (reached > recorded) localStorage.setItem(storageKey, String(reached));
        } catch {
          log.warn('Could not save fireworks state on this device');
        }
        if (announcement && announcement > recorded) announce(announcement);
      };
      if (navigator.locks) {
        void navigator.locks.request(storageKey, record).catch(record);
      } else {
        record();
      }
    };

    const readBaseline = async (live: boolean) => {
      const before = await read(1, 'local', live);
      if (!isCurrent() || !before) return null;
      const history = await read('all', 'all', live);
      if (!isCurrent() || !history || history.todayKey !== before.todayKey) return null;
      const after = await read(1, 'local', live);
      if (!isCurrent() || !after || after.todayKey !== history.todayKey) return null;
      const localTodayTokens = dayTokens(after.days, after.todayKey);
      if (localTodayTokens !== dayTokens(before.days, before.todayKey)) {
        const stableHistory = await read('all', 'all', live);
        if (!isCurrent() || !stableHistory || stableHistory.todayKey !== after.todayKey) return null;
        return { history: stableHistory, localTodayTokens };
      }
      return { history, localTodayTokens };
    };

    const refresh = async (live: boolean) => {
      if (!isCurrent()) return;
      inFlight = true;
      try {
        const previous = baseline;
        const checkedAt = performance.now();
        if (!previous) {
          const snapshot = await readBaseline(false);
          if (!isCurrent() || !snapshot) return;
          baseline = {
            todayKey: snapshot.history.todayKey,
            peerVersion: snapshot.history.peerVersion,
            days: snapshot.history.days,
            localTodayTokens: snapshot.localTodayTokens,
            checkedAt,
          };
          applyProgress(tokenMilestoneProgress(snapshot.history.days));
          retries = 0;
          return;
        }

        if (checkedAt - previous.checkedAt >= HISTORY_REFRESH_MS) {
          const snapshot = await readBaseline(false);
          if (!isCurrent() || !snapshot) return;
          const previousProgress = tokenMilestoneProgress(previous.days);
          const nextProgress = tokenMilestoneProgress(snapshot.history.days);
          const localDays = replaceLocalToday(
            previous.days,
            previous.todayKey,
            previous.localTodayTokens,
            snapshot.localTodayTokens,
          );
          const localProgress = localDays ? tokenMilestoneProgress(localDays) : previousProgress;
          const liveUnlock = (live || pendingLive) && snapshot.history.peerVersion === previous.peerVersion
            && localProgress.reached > previousProgress.reached ? localProgress.reached : 0;
          baseline = {
            todayKey: snapshot.history.todayKey,
            peerVersion: snapshot.history.peerVersion,
            days: snapshot.history.days,
            localTodayTokens: snapshot.localTodayTokens,
            checkedAt,
          };
          applyProgress(nextProgress, liveUnlock);
          retries = 0;
          return;
        }

        const local = await read(1, 'local', live || pendingLive);
        if (!isCurrent() || !local) return;
        if (local.todayKey !== previous.todayKey) {
          const snapshot = await readBaseline(live || pendingLive);
          if (!isCurrent() || !snapshot) return;
          const previousProgress = tokenMilestoneProgress(previous.days);
          const nextProgress = tokenMilestoneProgress(snapshot.history.days);
          const localProgress = tokenMilestoneProgress([
            ...previous.days,
            { day: snapshot.history.todayKey, tokens: snapshot.localTodayTokens },
          ]);
          const liveUnlock = (live || pendingLive) && snapshot.history.peerVersion === previous.peerVersion
            && localProgress.reached > previousProgress.reached ? localProgress.reached : 0;
          baseline = {
            todayKey: snapshot.history.todayKey,
            peerVersion: snapshot.history.peerVersion,
            days: snapshot.history.days,
            localTodayTokens: snapshot.localTodayTokens,
            checkedAt,
          };
          applyProgress(nextProgress, liveUnlock);
          retries = 0;
          return;
        }

        const currentLocalTokens = dayTokens(local.days, local.todayKey);
        const nextDays = replaceLocalToday(
          previous.days,
          previous.todayKey,
          previous.localTodayTokens,
          currentLocalTokens,
        );
        if (!nextDays) {
          schedule(live || pendingLive);
          return;
        }
        previous.days = nextDays;
        previous.localTodayTokens = currentLocalTokens;
        const nextProgress = tokenMilestoneProgress(nextDays);
        applyProgress(nextProgress, live || pendingLive ? nextProgress.reached : 0);
        retries = 0;
      } catch {
        if (retries++ < MAX_RETRIES) schedule(live);
      } finally {
        inFlight = false;
        if (pending) schedule(pendingLive);
      }
    };

    const onUsageChange = (_value: unknown, stamp?: unknown) => {
      if (isDataOwnerPushCurrent(stamp)) schedule(true);
    };
    const offSpend = usage.onTodaySpendChanged(onUsageChange);
    const offTokens = usage.onTodayTokensChanged(onUsageChange);
    const interval = setInterval(() => schedule(false), PEER_REFRESH_MS);
    void refresh(false);
    return () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(interval);
      offSpend();
      offTokens();
    };
  }, [shown, ownerId, generation, storageKey, announce]);

  const active = shown && !reducedMotion ? celebration : null;
  return (
    <UsageFireworksContext.Provider value={{
      progress,
      celebration: active?.milestone ?? null,
      celebrationSurface: active?.surface ?? null,
      registerSurface,
      finishCelebration,
    }}>
      {children}
    </UsageFireworksContext.Provider>
  );
}
