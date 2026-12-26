import { useEffect, useRef } from 'react';

import {
  clearUpdateBannerReveal,
  deferUpdateBannerBecauseBusy,
  getUpdateBannerDismissState,
  isUpdateBannerPinnedFor,
  markUpdateBannerAutoShown,
  revealRequestedUpdateBanner,
  useUpdateBannerDismiss,
} from '@/hooks/useUpdateBannerDismiss';

export const UPDATE_BANNER_BUSY_POLL_MS = 15_000;

function isActiveUpdateStatus(status: string): boolean {
  return status === 'ready' || status === 'superseding';
}

function isRevealableUpdateStatus(status: string): boolean {
  return status === 'downloading' || isActiveUpdateStatus(status);
}

async function probeBusy(): Promise<boolean> {
  try {
    return await window.electronAPI.anyActivityBlockingRelaunch({ silent: true });
  } catch {
    return true;
  }
}

export function useDeferUpdateBannerWhileBusy(
  status: string,
  version: string | undefined,
  hydrated = true,
): boolean {
  const dismissApi = useUpdateBannerDismiss();
  const apiRef = useRef(dismissApi);
  apiRef.current = dismissApi;

  const versionOrNull = version ?? null;
  const hideUntilDecided =
    isActiveUpdateStatus(status)
    && !dismissApi.dismissed
    && !dismissApi.isDecidedFor(versionOrNull);

  useEffect(() => {
    if (!hydrated) return;
    if (status === 'idle' || status === 'error') {
      clearUpdateBannerReveal();
    }
  }, [hydrated, status]);

  useEffect(() => {
    if (!isRevealableUpdateStatus(status)) return;

    if (getUpdateBannerDismissState().revealRequested) {
      revealRequestedUpdateBanner(status, versionOrNull, status === 'ready');
      return;
    }
    if (!isActiveUpdateStatus(status)) return;

    const read = () => apiRef.current;

    if (read().isNewUpdateAfterDismiss(status, versionOrNull)) {
      if (read().reason === 'busy') {
        read().deferBecauseBusy(status, versionOrNull);
      } else {
        read().restore({ pin: false });
        read().clearAutoDecision();
      }
    }

    const snap = getUpdateBannerDismissState();
    if (snap.reason === 'user' || isUpdateBannerPinnedFor(versionOrNull)) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedulePoll = () => {
      timer = setTimeout(() => {
        void run();
      }, UPDATE_BANNER_BUSY_POLL_MS);
    };

    const run = async () => {
      const busy = await probeBusy();
      if (cancelled) return;

      const latest = getUpdateBannerDismissState();
      if (latest.reason === 'user' || isUpdateBannerPinnedFor(versionOrNull)) return;

      if (busy) {
        deferUpdateBannerBecauseBusy(status, versionOrNull);
        schedulePoll();
        return;
      }

      markUpdateBannerAutoShown(versionOrNull);
      schedulePoll();
    };

    void run();

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [status, versionOrNull, dismissApi.dismissed, dismissApi.reason, dismissApi.pinnedByUser, dismissApi.revealRequested, dismissApi.revealSeq]);

  return hideUntilDecided;
}
