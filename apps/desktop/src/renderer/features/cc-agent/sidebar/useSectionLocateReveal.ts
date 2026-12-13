import { useEffect, useState } from 'react';
import {
  consumePendingProjectFocus,
  getPendingProjectFocus,
  usePendingProjectFocus,
} from '@/state/pendingProjectFocus';

export interface SectionLocateRevealArgs {
  hasTarget: boolean;
  shouldExpand: boolean;
  onExpand: () => void;
}

export function useSectionLocateReveal({ hasTarget, shouldExpand, onExpand }: SectionLocateRevealArgs): void {
  const pendingFocus = usePendingProjectFocus();
  const [recordedNonce, setRecordedNonce] = useState<number | null>(null);
  if (pendingFocus && pendingFocus.nonce !== recordedNonce && hasTarget) {
    setRecordedNonce(pendingFocus.nonce);
    if (shouldExpand) onExpand();
  }
  useEffect(() => {
    if (!pendingFocus || recordedNonce !== pendingFocus.nonce) return;
    if (getPendingProjectFocus()?.nonce === pendingFocus.nonce) {
      consumePendingProjectFocus();
    }
  }, [pendingFocus, recordedNonce]);
}
