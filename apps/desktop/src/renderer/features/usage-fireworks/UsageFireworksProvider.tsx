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
import { highestReachedMilestone, readReachedMilestone, type TokenMilestone } from './usageFireworkMilestones';

const REFRESH_DELAY_MS = 2_000;
const MAX_RETRIES = 2;
const log = createLogger('usageFireworks');

interface UsageFireworksState {
  celebration: TokenMilestone | null;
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
  const { t } = useTranslation();
  const shown = useWindowShown();
  const reducedMotion = useReducedMotion();
  const storageKey = 'usageFireworks.v1.' + encodeURIComponent(ownerId);
  const [initialMilestone] = useState(() => {
    try {
      return readReachedMilestone(localStorage.getItem(storageKey));
    } catch {
      return null;
    }
  });
  const seenMilestone = useRef(initialMilestone);
  const [celebration, setCelebration] = useState<TokenMilestone | null>(null);
  const toastId = useRef<string | null>(null);
  const announce = useStableCallback((milestone: TokenMilestone) => {
    if (reducedMotion) {
      if (toastId.current) toast.dismiss(toastId.current);
      toastId.current = toast.info(t('usageFireworks.surprise'));
    } else {
      setCelebration(milestone);
    }
  });
  const finishCelebration = useCallback((milestone: TokenMilestone) => {
    setCelebration((active) => active === milestone ? null : active);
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
    const usage = window.electronAPI.maker.usage;
    let closed = false;
    let inFlight = false;
    let queued = false;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isCurrent = () => !closed && isWindowShown() && isDataOwnerGenerationCurrent(owner);

    const schedule = () => {
      if (timer !== undefined || !isCurrent()) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, REFRESH_DELAY_MS);
    };

    const refresh = async () => {
      if (!isCurrent()) return;
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      try {
        const history = await usage.getHistory({ days: 'all', modelDays: 1, forceRefresh: true }) as UsageHistoryPayload | null;
        if (!isCurrent()) return;
        if (!history || history.stale || !Array.isArray(history.days)) {
          if (retries++ < MAX_RETRIES) schedule();
          return;
        }
        retries = 0;
        const previous = seenMilestone.current;
        const reached = highestReachedMilestone(history.days);
        if (previous !== null && reached <= previous) return;
        seenMilestone.current = reached;
        try {
          localStorage.setItem(storageKey, String(reached));
        } catch {
          log.warn('Could not save fireworks state on this device');
        }
        if (previous !== null && reached !== 0) announce(reached);
      } catch {
        if (retries++ < MAX_RETRIES) schedule();
      } finally {
        inFlight = false;
        if (queued) {
          queued = false;
          schedule();
        }
      }
    };

    const onUsageChange = (_value: unknown, stamp?: unknown) => {
      if (isDataOwnerPushCurrent(stamp)) schedule();
    };
    const offSpend = usage.onTodaySpendChanged(onUsageChange);
    const offTokens = usage.onTodayTokensChanged(onUsageChange);
    void refresh();
    return () => {
      closed = true;
      clearTimeout(timer);
      offSpend();
      offTokens();
    };
  }, [shown, ownerId, generation, storageKey, announce]);

  return (
    <UsageFireworksContext.Provider value={{
      celebration: shown && !reducedMotion ? celebration : null,
      finishCelebration,
    }}>
      {children}
    </UsageFireworksContext.Provider>
  );
}
