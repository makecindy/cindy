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
      earlierDays: TokenUsageDay[];
      recentDays: TokenUsageDay[];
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

    const read = async (days: 1 | 'all', live: boolean) => {
      const result = await usage.getHistory({ days, modelDays: 1, device: 'all', forceRefresh: true }) as UsageHistoryPayload | null;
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

    const applyProgress = (next: Progress, live: boolean) => {
      setProgress(next);
      if (next.reached <= seenMilestone.current) return;
      seenMilestone.current = next.reached;
      const reached = next.reached;
      if (!reached) return;
      const record = () => {
        if (!isCurrent()) return;
        let recorded = 0;
        try {
          recorded = readReachedMilestone(localStorage.getItem(storageKey)) ?? 0;
          if (reached > recorded) localStorage.setItem(storageKey, String(reached));
        } catch {
          log.warn('Could not save fireworks state on this device');
        }
        if (live && reached > recorded) announce(reached);
      };
      if (navigator.locks) {
        void navigator.locks.request(storageKey, record).catch(record);
      } else {
        record();
      }
    };

    const refresh = async (live: boolean) => {
      if (!isCurrent()) return;
      inFlight = true;
      try {
        const previous = baseline;
        const recent = previous ? await read(1, live) : null;
        if (!isCurrent() || (previous && !recent)) return;
        const checkedAt = performance.now();
        if (previous && recent && recent.todayKey === previous.todayKey && recent.peerVersion === previous.peerVersion
          && checkedAt - previous.checkedAt < HISTORY_REFRESH_MS) {
          previous.recentDays = recent.days;
          applyProgress(tokenMilestoneProgress([...previous.earlierDays, ...recent.days]), live || pendingLive);
        } else {
          const history = await read('all', live || pendingLive);
          if (!isCurrent() || !history) return;
          const next = tokenMilestoneProgress(history.days);
          const liveUnlock = (live || pendingLive) && previous !== null && history.todayKey >= previous.todayKey
            && history.peerVersion === previous.peerVersion
            && next.reached > tokenMilestoneProgress([
              ...history.days.filter((day) => day.day < previous.todayKey),
              ...previous.recentDays,
            ]).reached;
          baseline = {
            todayKey: history.todayKey,
            peerVersion: history.peerVersion,
            earlierDays: history.days.filter((day) => day.day < history.todayKey),
            recentDays: history.days.filter((day) => day.day >= history.todayKey),
            checkedAt,
          };
          applyProgress(next, liveUnlock);
        }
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
